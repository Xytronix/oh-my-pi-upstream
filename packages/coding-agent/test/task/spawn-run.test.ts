/**
 * An adopted SpawnRun binds its owner's abort signal. Owners pass long-lived
 * signals (session- or job-scoped, often never aborted), so a settled run must
 * not stay reachable from that signal: otherwise every subagent run, its last
 * progress update and the owner's progress closures live as long as the signal.
 */
import { expect, it } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Semaphore } from "@oh-my-pi/pi-coding-agent/task/parallel";
import { SpawnRun } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { liveAfterGc } from "../helpers/gc";

const permit = { acquire: async () => {}, release: () => {} };
const done = { content: [{ type: "text", text: "done" }] } as AgentToolResult<TaskToolDetails>;

/** Runs an adopted SpawnRun to completion; kept out of the test body so no strong local binding survives. */
async function settledRunRef(signal: AbortSignal): Promise<WeakRef<SpawnRun>> {
	const run = new SpawnRun(permit, async () => done, { detached: false });
	run.attach({ signal, onUpdate: () => {} });
	await run.result;
	return new WeakRef(run);
}

it("does not stay reachable from a long-lived owner signal once it settles", async () => {
	const owner = new AbortController();
	const refs: WeakRef<SpawnRun>[] = [];
	// A signal that retained settled runs would pin every one of them, not just a stale-slot survivor.
	for (let i = 0; i < 8; i++) refs.push(await settledRunRef(owner.signal));
	expect(await liveAfterGc(refs)).toBeLessThanOrEqual(1);
	// The owner signal is still live and unaborted; only the runs were released.
	expect(owner.signal.aborted).toBe(false);
});

it("still aborts an unsettled run when the owner signal aborts", async () => {
	const owner = new AbortController();
	const run = new SpawnRun(
		permit,
		({ signal }) => {
			const { promise, resolve } = Promise.withResolvers<AgentToolResult<TaskToolDetails>>();
			signal.addEventListener("abort", () => resolve(done), { once: true });
			return promise;
		},
		{ detached: false },
	);
	run.attach({ signal: owner.signal });
	await run.started;
	owner.abort(new Error("owner cancelled"));
	expect(await run.result).toBe(done);
});

function semaphorePermit(semaphore: Semaphore) {
	return { acquire: (signal: AbortSignal) => semaphore.acquire(signal), release: () => semaphore.release() };
}

it("lends a quota-paused run's permit to a queued spawn and re-queues the run behind it", async () => {
	const semaphore = new Semaphore(1);
	const permit = semaphorePermit(semaphore);
	const order: string[] = [];
	const requeue = Promise.withResolvers<void>();
	const finishQueued = Promise.withResolvers<void>();
	const paused = new SpawnRun(
		permit,
		async ({ slot, signal }) => {
			await slot.release();
			order.push("paused released");
			await requeue.promise;
			await slot.reacquire(signal);
			order.push("paused resumed");
			return done;
		},
		{ detached: false },
	);
	const queued = new SpawnRun(
		permit,
		async () => {
			order.push("queued started");
			await finishQueued.promise;
			order.push("queued done");
			return done;
		},
		{ detached: false },
	);
	await queued.started;
	requeue.resolve();
	// The cap holds: the paused run waits for the permit the queued spawn now holds.
	expect(order).toEqual(["paused released", "queued started"]);
	finishQueued.resolve();
	await Promise.all([paused.result, queued.result]);
	expect(order).toEqual(["paused released", "queued started", "queued done", "paused resumed"]);
	// Both runs gave their permit back exactly once.
	await semaphore.acquire(AbortSignal.timeout(100));
});

it("returns a permit handed to a run that settled while re-queued", async () => {
	const semaphore = new Semaphore(1);
	const permit = semaphorePermit(semaphore);
	const released = Promise.withResolvers<void>();
	const requeue = Promise.withResolvers<void>();
	let reacquired: Promise<void> | undefined;
	const paused = new SpawnRun(
		permit,
		async ({ slot }) => {
			await slot.release();
			released.resolve();
			await requeue.promise;
			reacquired = slot.reacquire(new AbortController().signal);
			return done;
		},
		{ detached: false },
	);
	await released.promise;
	const finishHolder = Promise.withResolvers<void>();
	const holder = new SpawnRun(
		permit,
		async () => {
			await finishHolder.promise;
			return done;
		},
		{ detached: false },
	);
	await holder.started;
	requeue.resolve();
	await paused.result;
	finishHolder.resolve();
	await holder.result;
	await reacquired;
	// The settled run released the permit it was handed instead of leaking it.
	await semaphore.acquire(AbortSignal.timeout(100));
});
