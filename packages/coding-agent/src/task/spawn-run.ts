/**
 * A subagent run that holds one spawn-semaphore permit until it settles.
 *
 * The task tool starts every spawn through a `SpawnRun`: during dispatch, or
 * speculatively while the call's `tasks[]` still streams (see
 * `./speculative-launch`). The run executes detached from any owner; the
 * owner that adopts it binds its abort signal and progress/artifact sinks via
 * {@link SpawnRun.attach}, and the latest progress update replays on attach so
 * a run that advanced before adoption is not rendered as pending.
 */
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { TaskToolDetails } from "./task-details";
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
import { chainExecutionSlots, type ExecutionSlot } from "./execution-slot";
import { TOOLS_SOURCE_LABEL } from "./widget-inputs";

/** Wall-clock stamps a spawn reports to the executor: call time and permit time. */
export interface SpawnLaunchTiming {
	invokedAt: number;
	acquiredAt: number;
}

/** Permit source bounding concurrent subagents; the task tool's session semaphore. */
export interface SpawnPermit {
	acquire(signal: AbortSignal): Promise<void>;
	release(): void;
}

/** Everything the run body needs from its `SpawnRun`. */
export interface SpawnRunBody {
	signal: AbortSignal;
	timing: SpawnLaunchTiming;
	onUpdate: AgentToolUpdateCallback<TaskToolDetails>;
	onArtifactsRetained: (cleanup: () => Promise<void>) => void;
	/** The run's {@link SpawnRun.tools} tap. */
	tools: TextTap;
	/** The permit, then the adopting job's running slot, given back while the run waits out a quota reset. */
	slot: ExecutionSlot;
}

/** Launch-time identity an adopter checks: the pre-claimed agent id and whether the run is job-detached. */
export interface SpawnIdentity {
	agentId?: string;
	detached: boolean;
}

/** Owner bindings applied when a run is adopted. */
export interface SpawnRunOwner {
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<TaskToolDetails>;
	onArtifactsRetained?: (cleanup: () => Promise<void>) => void;
	/** The background job's running slot, released and reacquired with the permit. */
	jobSlot?: ExecutionSlot;
}

export class SpawnRun {
	readonly #controller = new AbortController();
	#onUpdate: AgentToolUpdateCallback<TaskToolDetails> | undefined;
	#lastUpdate: AgentToolResult<TaskToolDetails> | undefined;
	#onArtifactsRetained: ((cleanup: () => Promise<void>) => void) | undefined;
	#retainedCleanup: (() => Promise<void>) | undefined;
	#discarded = false;
	#jobSlot: ExecutionSlot | undefined;
	readonly #retire: (() => Promise<void>) | undefined;
	/**
	 * The subagent's finished tool calls with their results, as the `tools`
	 * source of its job widget; closed once the run settles.
	 */
	readonly tools = new TextTap(TOOLS_SOURCE_ID, TOOLS_SOURCE_LABEL);
	/** Resolves once the permit is held; rejects with the acquire error when aborted first. */
	readonly started: Promise<SpawnLaunchTiming>;
	/** The run's payload; rejects only when `started` does. */
	readonly result: Promise<AgentToolResult<TaskToolDetails>>;

	/**
	 * Acquire a permit, then run `body` and release the permit when it settles.
	 * `retire` kills the agent a discarded run registered, once that run settles.
	 */
	constructor(
		permit: SpawnPermit,
		body: (run: SpawnRunBody) => Promise<AgentToolResult<TaskToolDetails>>,
		readonly identity: SpawnIdentity,
		retire?: () => Promise<void>,
	) {
		this.#retire = retire;
		const invokedAt = Date.now();
		let held = true;
		let settled = false;
		const permitSlot: ExecutionSlot = {
			release: () => {
				if (!held) return;
				held = false;
				permit.release();
			},
			reacquire: async signal => {
				if (held) return;
				// FIFO behind every spawn queued meanwhile: a resumed run never exceeds the cap.
				await permit.acquire(signal);
				// A run that settled while queued must not keep the permit it was handed.
				if (settled) permit.release();
				else held = true;
			},
		};
		// The owner may adopt the run after it started: read its job slot at each call.
		const slot: ExecutionSlot = {
			release: () => chainExecutionSlots(permitSlot, this.#jobSlot).release(),
			reacquire: signal => chainExecutionSlots(permitSlot, this.#jobSlot).reacquire(signal),
		};
		this.started = permit.acquire(this.#controller.signal).then(() => ({ invokedAt, acquiredAt: Date.now() }));
		this.result = this.started.then(async timing => {
			try {
				return await body({
					signal: this.#controller.signal,
					timing,
					onUpdate: update => {
						this.#lastUpdate = update;
						return this.#onUpdate?.(update);
					},
					onArtifactsRetained: cleanup => {
						if (this.#onArtifactsRetained) this.#onArtifactsRetained(cleanup);
						else if (this.#discarded) void cleanup();
						else this.#retainedCleanup = cleanup;
					},
					tools: this.tools,
					slot,
				});
			} finally {
				settled = true;
				if (held) permit.release();
			}
		});
		// Close the tap once the run settles. The rejection handler also keeps an
		// unadopted run quiet: owners await `result` only after adoption, and a
		// discarded run is never awaited.
		const closeTools = () => this.tools.close();
		void this.result.then(closeTools, closeTools);
	}

	/** Bind the adopting owner: its abort cancels the run, and buffered progress/artifacts flush to it. */
	attach(owner: SpawnRunOwner): void {
		const signal = owner.signal;
		if (signal?.aborted) this.#controller.abort(signal.reason);
		else if (signal) {
			const onAbort = () => this.#controller.abort(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			// The owner signal can outlive the run (a session- or job-scoped signal that never
			// aborts); drop the listener once the run settles so the signal does not pin it.
			const detach = () => signal.removeEventListener("abort", onAbort);
			void this.result.then(detach, detach);
		}
		this.#onUpdate = owner.onUpdate;
		this.#onArtifactsRetained = owner.onArtifactsRetained;
		this.#jobSlot = owner.jobSlot;
		if (this.#lastUpdate) void owner.onUpdate?.(this.#lastUpdate);
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) {
			if (owner.onArtifactsRetained) owner.onArtifactsRetained(retained);
			else void retained();
		}
	}

	/**
	 * Abort an unadopted run, drop anything it retained, and retire its agent
	 * once the run settles: nothing ever consumes its result, so the agent must
	 * not stay behind as a resumable (later `parked`) agent nobody reports on.
	 */
	discard(reason: string): void {
		if (this.#discarded) return;
		this.#discarded = true;
		this.#controller.abort(new Error(reason));
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) void retained();
		const retire = this.#retire;
		if (retire) void this.result.then(retire, retire);
	}
}
