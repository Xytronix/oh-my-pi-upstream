/**
 * Live ingest for a running dashboard: background session sync, rollup
 * refresh, and a status stream the client subscribes to (`/api/events`).
 *
 * The dashboard never waits for ingest. {@link StatsLive.start} kicks a full
 * sync in the background and watches the sessions directory; changed
 * transcripts are re-synced (only those files) shortly after they are written.
 * Every batch that changes stored rows bumps {@link LiveStatus.version}
 * (throttled), so open pages refetch and fill in while parsing is still
 * running; syncs that change nothing leave the version alone.
 *
 * Syncs and rollup refreshes run in the ingest worker (see `ingest-worker.ts`),
 * so the server's thread only reads and answers requests while they run.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, getStatsDbPath, hasFsCode, isEacces, logger } from "@oh-my-pi/pi-utils";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import type { SyncProgress, SyncResult } from "./aggregator";
import type { IngestWorkerRequest, IngestWorkerResponse } from "./ingest-worker";
import { isExcludedTranscriptPath } from "./parser";
import { getRollupStatus } from "./rollup";
import type { LiveStatus, LiveSyncStatus } from "./shared-types";

function createIngestWorker(): Worker {
	const hostEntry = workerHostEntry();
	if (hostEntry) return new Worker(hostEntry, { type: "module", argv: ["__omp_worker_stats_ingest"] });
	return new Worker(new URL("./ingest-worker.ts", import.meta.url).href, { type: "module" });
}

interface IngestCall {
	resolve(response: IngestWorkerResponse): void;
	reject(error: Error): void;
	onProgress(response: IngestWorkerResponse): void;
}

/** The ingest worker, spawned on first use and kept for the life of the dashboard. */
class IngestWorker {
	#worker: Worker | null = null;
	#nextId = 0;
	#calls = new Map<number, IngestCall>();

	sync(options: {
		files?: string[];
		journaledGatewayClients?: string;
		deferPasses: boolean;
		onProgress(event: SyncProgress): void;
	}): Promise<{ result: SyncResult; externalWrites: boolean }> {
		return this.#call(
			id => ({
				kind: "sync",
				id,
				dbPath: getStatsDbPath(),
				hostEntry: workerHostEntry(),
				files: options.files,
				journaledGatewayClients: options.journaledGatewayClients,
				deferPasses: options.deferPasses,
			}),
			response => {
				if (response.ok && response.kind === "progress") options.onProgress(response.event);
			},
		).then(response => {
			if (!response.ok || response.kind !== "synced") throw new Error("stats ingest worker: unexpected reply");
			return { result: response.result, externalWrites: response.externalWrites };
		});
	}

	async refresh(onProgress: (remaining: number) => void): Promise<void> {
		await this.#call(
			id => ({ kind: "refresh", id, dbPath: getStatsDbPath() }),
			response => {
				if (response.ok && response.kind === "refresh-progress") onProgress(response.remaining);
			},
		);
	}

	stop(): void {
		this.#worker?.terminate();
		this.#worker = null;
		this.#fail(new Error("Stats ingest stopped"));
	}

	#call(
		request: (id: number) => IngestWorkerRequest,
		onProgress: (response: IngestWorkerResponse) => void,
	): Promise<IngestWorkerResponse> {
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<IngestWorkerResponse>();
		this.#calls.set(id, { resolve, reject, onProgress });
		this.#spawned().postMessage(request(id));
		return promise;
	}

	#spawned(): Worker {
		if (this.#worker) return this.#worker;
		const worker = createIngestWorker();
		// The server keeps the process alive; a parked ingest thread must not.
		worker.unref();
		worker.onmessage = (event: MessageEvent<IngestWorkerResponse>) => {
			const response = event.data;
			const id = "id" in response ? response.id : undefined;
			const call = id === undefined ? undefined : this.#calls.get(id);
			if (id === undefined || !call) return;
			if (!response.ok) {
				this.#calls.delete(id);
				call.reject(new Error(response.error));
			} else if (response.kind === "progress" || response.kind === "refresh-progress") {
				call.onProgress(response);
			} else {
				this.#calls.delete(id);
				call.resolve(response);
			}
		};
		worker.onerror = (event: ErrorEvent) => {
			// A crashed worker is replaced on the next call; its calls fail now.
			worker.terminate();
			if (this.#worker === worker) this.#worker = null;
			this.#fail(
				event.error instanceof Error ? event.error : new Error(event.message || "stats ingest worker error"),
			);
		};
		this.#worker = worker;
		return worker;
	}

	#fail(error: Error): void {
		const calls = [...this.#calls.values()];
		this.#calls.clear();
		for (const call of calls) call.reject(error);
	}
}

/** Wait this long after the last transcript write before syncing it. */
const WATCH_DEBOUNCE_MS = 800;
/** Sync pending writes at most this long after the first, even while agents keep writing (the debounce never settles). */
const WATCH_MAX_WAIT_MS = 5000;
/**
 * Spacing from the end of one full resync to the start of the next. A full sync ingests external sources and rescans
 * every stored row (minutes on a multi-GB database), so it runs rarely; the watcher syncs transcripts in between.
 */
const FULL_SYNC_INTERVAL_MS = 30 * 60 * 1000;
/** Minimum spacing of `version` bumps; each bump makes open pages refetch. */
const VERSION_THROTTLE_MS = 1000;
/**
 * The same while a full sync runs. Pages rebuild on the thread that ingests, so a catch-up over many transcripts would
 * otherwise spend most of its time serving refetches; the held-back bump lands when the sync ends.
 */
const SYNCING_VERSION_THROTTLE_MS = 15_000;
/** Delay before retrying a failed sync (typically a lock held by another omp process). */
const SYNC_RETRY_MS = 10_000;
/** Minimum spacing of progress-only status events. */
const PROGRESS_THROTTLE_MS = 150;

/** Receives each distinct status and its JSON serialization (shared by every listener). */
type Listener = (status: LiveStatus, frame: string) => void;

/** One per process; owned by the dashboard server (see `startServer`). */
export class StatsLive {
	#version = 1;
	#sync: LiveSyncStatus = { phase: "idle", current: 0, total: 0, processed: 0, lastSyncedAt: null, error: null };
	#indexingHours = 0;
	#listeners = new Set<Listener>();
	/** Last frame sent to listeners; identical statuses are not re-sent. */
	#lastFrame: string | null = null;
	readonly #ingest = new IngestWorker();

	#started = false;
	#watcher: fs.FSWatcher | null = null;
	#fullSyncTimer: NodeJS.Timeout | null = null;
	#debounceTimer: NodeJS.Timeout | null = null;
	#maxWaitTimer: NodeJS.Timeout | null = null;
	#versionTimer: NodeJS.Timeout | null = null;
	#progressTimer: NodeJS.Timeout | null = null;
	#retryTimer: NodeJS.Timeout | null = null;
	#lastVersionAt = 0;

	/** Queued work: specific files, or `"all"` for a full sync. */
	#queued: Set<string> | "all" | null = null;
	#syncing = false;
	#refreshing = false;
	#refreshAgain = false;
	#journaledGatewayClients: string | undefined;

	/** Retain caller-resolved policy for initial, watcher, retry, and periodic syncs. */
	configure(options: { journaledGatewayClients?: string }): void {
		if (options.journaledGatewayClients !== undefined) {
			this.#journaledGatewayClients = options.journaledGatewayClients;
		}
	}

	status(): LiveStatus {
		return { version: this.#version, sync: { ...this.#sync }, indexingHours: this.#indexingHours };
	}

	/** Receive every status change; returns the unsubscribe function. */
	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Begin background ingest: an immediate full sync, the transcript watcher, and periodic resyncs. Idempotent. */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#watch();
		// Each full sync schedules the next when it ends (see #runSync).
		this.requestSync();
	}

	stop(): void {
		this.#started = false;
		this.#watcher?.close();
		this.#watcher = null;
		for (const timer of [
			this.#fullSyncTimer,
			this.#debounceTimer,
			this.#maxWaitTimer,
			this.#versionTimer,
			this.#progressTimer,
			this.#retryTimer,
		]) {
			clearTimeout(timer ?? undefined);
		}
		this.#fullSyncTimer = this.#debounceTimer = this.#maxWaitTimer = null;
		this.#versionTimer = this.#progressTimer = this.#retryTimer = null;
		this.#queued = null;
		this.#journaledGatewayClients = undefined;
		this.#ingest.stop();
	}

	/**
	 * Queue a sync of `files`, or of every session when omitted. Requests made
	 * while a sync runs coalesce into one follow-up run.
	 */
	requestSync(files?: readonly string[]): void {
		if (!files) this.#queued = "all";
		else if (this.#queued !== "all") {
			this.#queued ??= new Set();
			for (const file of files) this.#queued.add(file);
		}
		void this.#drain();
	}

	async #drain(): Promise<void> {
		if (this.#syncing) return;
		this.#syncing = true;
		try {
			while (this.#queued) {
				const work = this.#queued;
				this.#queued = null;
				await this.#runSync(work === "all" ? undefined : [...work]);
			}
		} finally {
			this.#syncing = false;
		}
	}

	async #runSync(files: string[] | undefined): Promise<void> {
		// Targeted syncs of a file or two stay quiet; only full syncs show progress.
		const visible = files === undefined;
		if (visible) {
			// Any full sync (periodic or requested) resets the schedule; the next is armed when this one ends.
			clearTimeout(this.#fullSyncTimer ?? undefined);
			this.#fullSyncTimer = null;
			this.#sync = { ...this.#sync, phase: "syncing", current: 0, total: 0, processed: 0, error: null };
			this.#emit();
		}
		let committed = 0;
		try {
			const { result, externalWrites } = await this.#ingest.sync({
				files,
				journaledGatewayClients: this.#journaledGatewayClients,
				// Watcher syncs ingest transcripts only; full syncs run external sources and the whole-table passes.
				deferPasses: !visible,
				onProgress: event => {
					if (visible) {
						this.#sync = {
							...this.#sync,
							current: event.current,
							total: event.total,
							processed: event.processed,
						};
						this.#emitProgress();
					}
					// Only committed row changes make pages refetch; unchanged transcripts cost nothing.
					if (event.changes > committed) {
						committed = event.changes;
						this.#changed();
					}
				},
			});
			if (result.externalChanges) this.#changed();
			// Another process may have ingested too; its commits move SQLite's data_version.
			if (externalWrites) this.#changed();
			this.#sync = {
				...this.#sync,
				phase: "idle",
				processed: visible ? result.processed : this.#sync.processed,
				lastSyncedAt: Date.now(),
				error: null,
			};
		} catch (error) {
			logger.warn("Stats live sync failed", { error: String(error) });
			this.#sync = { ...this.#sync, phase: "error", error: error instanceof Error ? error.message : String(error) };
			// Usually lock contention with another omp process writing the same
			// database; committed batches are kept, so a retry resumes where it stopped.
			if (this.#started) {
				clearTimeout(this.#retryTimer ?? undefined);
				this.#retryTimer = setTimeout(() => {
					this.#retryTimer = null;
					this.requestSync(files);
				}, SYNC_RETRY_MS);
			}
		}
		try {
			// A full sync held its last bump back: show its data now rather than at the end of the throttle.
			if (visible && this.#versionTimer) this.#advanceVersion();
			this.#emit();
		} finally {
			// Spaced from the end, so a full sync slower than the interval never runs back to back with the next.
			// Armed even if the reporting above throws: the schedule is a chain, and a lost link ends it.
			if (visible && this.#started) this.#scheduleFullSync();
		}
	}

	#scheduleFullSync(): void {
		clearTimeout(this.#fullSyncTimer ?? undefined);
		this.#fullSyncTimer = setTimeout(() => {
			this.#fullSyncTimer = null;
			this.requestSync();
		}, FULL_SYNC_INTERVAL_MS);
		this.#fullSyncTimer.unref?.();
	}

	/** Stored data changed: refresh rollups and (throttled) bump the version. */
	#changed(): void {
		void this.#refresh();
		this.#bumpVersion();
	}

	/** Bump the data version (throttled, more so during a full sync), making open pages refetch. */
	#bumpVersion(): void {
		if (this.#versionTimer) return;
		const spacing = this.#sync.phase === "syncing" ? SYNCING_VERSION_THROTTLE_MS : VERSION_THROTTLE_MS;
		const wait = Math.max(0, this.#lastVersionAt + spacing - Date.now());
		this.#versionTimer = setTimeout(() => this.#advanceVersion(), wait);
	}

	/** Bump the data version now, cancelling a pending throttled bump. */
	#advanceVersion(): void {
		clearTimeout(this.#versionTimer ?? undefined);
		this.#versionTimer = null;
		this.#lastVersionAt = Date.now();
		this.#version++;
		this.#indexingHours = getRollupStatus().dirtyHours;
		this.#emit();
	}

	async #refresh(): Promise<void> {
		if (this.#refreshing) {
			this.#refreshAgain = true;
			return;
		}
		this.#refreshing = true;
		try {
			do {
				this.#refreshAgain = false;
				await this.#ingest.refresh(remaining => {
					this.#indexingHours = remaining;
					// Each rolled batch fills in more history for open pages; the rows
					// themselves are already being rolled, so only the version moves.
					if (remaining > 0) this.#bumpVersion();
				});
			} while (this.#refreshAgain);
		} catch (error) {
			logger.warn("Stats rollup refresh failed", { error: String(error) });
		} finally {
			this.#refreshing = false;
		}
		this.#indexingHours = getRollupStatus().dirtyHours;
		this.#emit();
	}

	#watch(): void {
		const root = getSessionsDir();
		const pending = new Set<string>();
		const flush = () => {
			clearTimeout(this.#debounceTimer ?? undefined);
			clearTimeout(this.#maxWaitTimer ?? undefined);
			this.#debounceTimer = this.#maxWaitTimer = null;
			const files = [...pending];
			pending.clear();
			this.requestSync(files);
		};
		try {
			this.#watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
				// Same exclusions as a full scan: `local/` artifacts and `node_modules`
				// are not transcript homes, and neither is a compress scratch copy.
				if (!filename?.endsWith(".jsonl") || isExcludedTranscriptPath(filename)) return;
				pending.add(path.join(root, filename));
				clearTimeout(this.#debounceTimer ?? undefined);
				this.#debounceTimer = setTimeout(flush, WATCH_DEBOUNCE_MS);
				this.#maxWaitTimer ??= setTimeout(flush, WATCH_MAX_WAIT_MS);
			});
			this.#watcher.on("error", error => {
				// An unreadable subtree (e.g. a root-only directory) fails only its own watch; the rest keeps reporting.
				if (isEacces(error) || hasFsCode(error, "EPERM")) {
					logger.debug("Stats session watcher skipped an unreadable directory", { error: String(error) });
					return;
				}
				logger.warn("Stats session watcher failed; relying on periodic sync", { error: String(error) });
				this.#watcher?.close();
				this.#watcher = null;
			});
		} catch (error) {
			// No sessions dir yet, or recursive watch unsupported: periodic full syncs cover it.
			logger.debug("Stats session watcher unavailable", { root, error: String(error) });
		}
	}

	#emitProgress(): void {
		if (this.#progressTimer) return;
		this.#progressTimer = setTimeout(() => {
			this.#progressTimer = null;
			this.#emit();
		}, PROGRESS_THROTTLE_MS);
	}

	#emit(): void {
		const status = this.status();
		const frame = JSON.stringify(status);
		if (frame === this.#lastFrame) return;
		this.#lastFrame = frame;
		for (const listener of this.#listeners) {
			try {
				listener(status, frame);
			} catch (error) {
				logger.warn("Stats live listener failed", { error: String(error) });
			}
		}
	}
}

let instance: StatsLive | null = null;

/** The process-wide live hub. */
export function statsLive(): StatsLive {
	instance ??= new StatsLive();
	return instance;
}
