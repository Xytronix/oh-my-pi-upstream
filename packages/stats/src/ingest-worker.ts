/**
 * Live ingest worker for the stats server: runs session syncs and rollup
 * refreshes on a thread of their own, over a connection of their own. Every
 * pass is synchronous SQLite work (reconciliation alone scans every stored
 * request), and on the server's thread it held each HTTP request until it
 * ended: minutes per sync on a multi-GB database. The server thread now only
 * reads, and WAL readers never wait for this writer.
 *
 * A `{ kind: "ping" }` request replies `{ ok: true, kind: "pong" }` for
 * `smokeTestIngestWorker`, which proves the worker loads in compiled binaries
 * and the npm bundle.
 */

import { getStatsDbPath } from "@oh-my-pi/pi-utils";
import { declareWorkerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { type SyncProgress, type SyncResult, syncAllSessions } from "./aggregator";
import { getDataVersion, initDb } from "./db";
import { refreshRollups } from "./rollup";

export type IngestWorkerRequest =
	| {
			kind: "sync";
			id: number;
			/** Stats database the parent reads; the worker refuses to write any other. */
			dbPath: string;
			/** The parent's self-dispatching CLI entry, so the sync's parse workers spawn the same way. */
			hostEntry: string | null;
			files?: string[];
			journaledGatewayClients?: string;
			deferPasses?: boolean;
	  }
	| { kind: "refresh"; id: number; dbPath: string }
	| { kind: "ping" };

export type IngestWorkerResponse =
	| { ok: true; kind: "pong" }
	| { ok: true; kind: "progress"; id: number; event: SyncProgress }
	| { ok: true; kind: "refresh-progress"; id: number; remaining: number }
	| {
			ok: true;
			kind: "synced";
			id: number;
			result: SyncResult;
			/** Whether another connection (another process) committed since the previous sync. */
			externalWrites: boolean;
	  }
	| { ok: true; kind: "refreshed"; id: number }
	| { ok: false; id?: number; error: string };

declare const self: Worker & {
	onmessage: ((event: MessageEvent<IngestWorkerRequest>) => void) | null;
	postMessage(message: IngestWorkerResponse): void;
};

/** `PRAGMA data_version` of this worker's connection at the last sync; it moves only on others' commits. */
let dataVersion: number | null = null;

function checkPath(dbPath: string): void {
	if (getStatsDbPath() !== dbPath) {
		throw new Error(`stats ingest worker resolved ${getStatsDbPath()}, expected ${dbPath}`);
	}
}

self.onmessage = async event => {
	const request = event.data;
	try {
		if (request.kind === "ping") {
			self.postMessage({ ok: true, kind: "pong" });
			return;
		}
		checkPath(request.dbPath);
		await initDb();
		if (request.kind === "refresh") {
			await refreshRollups({
				onProgress: remaining =>
					self.postMessage({ ok: true, kind: "refresh-progress", id: request.id, remaining }),
			});
			self.postMessage({ ok: true, kind: "refreshed", id: request.id });
			return;
		}
		if (request.hostEntry) declareWorkerHostEntry(request.hostEntry);
		const result = await syncAllSessions({
			files: request.files,
			journaledGatewayClients: request.journaledGatewayClients,
			deferPasses: request.deferPasses,
			onProgress: progress => self.postMessage({ ok: true, kind: "progress", id: request.id, event: progress }),
		});
		const current = getDataVersion();
		const externalWrites = current !== dataVersion;
		dataVersion = current;
		self.postMessage({ ok: true, kind: "synced", id: request.id, result, externalWrites });
	} catch (err) {
		self.postMessage({
			ok: false,
			id: request.kind === "ping" ? undefined : request.id,
			error: err instanceof Error ? (err.stack ?? err.message) : String(err),
		});
	}
};
