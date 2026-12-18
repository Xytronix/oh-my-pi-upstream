import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { observeWorkerRetries } from "../../src/session/worker-retry";
import { YieldQueue } from "../../src/session/yield-queue";
import {
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../src/task/session-observer-registry";
import { EventBus } from "../../src/utils/event-bus";

function harness() {
	const bus = new EventBus();
	const notices: AgentMessage[] = [];
	const scheduled: (() => Promise<void>)[] = [];
	const queue = new YieldQueue({
		isStreaming: () => false,
		injectIdle: async messages => void notices.push(...messages),
		scheduleIdleFlush: run => scheduled.push(run),
	});
	const observer = observeWorkerRetries(bus, queue);
	const startedAtMs = Date.now();
	function report(id: string, delayMs: number, errorMessage = "429: private error details") {
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			progress: {
				id,
				status: "running",
				resolvedModelIdentity: "provider/primary",
				retryState: delayMs ? { startedAtMs, delayMs, errorMessage, attempt: 1, maxAttempts: 5 } : undefined,
			},
			execution: id.startsWith("sub_") ? { backend: "supervisor", name: "Builder", machine: "farm" } : undefined,
		});
	}
	return { bus, notices, scheduled, observer, report };
}

test("one idle wake reports live native and remote waits without replaying provider details", async () => {
	const h = harness();
	h.report("Local", 120000);
	h.report("sub_1", 300000);
	h.report("sub_1", 300000);
	await h.scheduled.shift()!();
	expect(h.notices).toHaveLength(1);
	const notice = h.notices[0]!;
	if (notice.role !== "custom" || typeof notice.content !== "string") throw new Error("Expected a retry notice");
	expect(notice.content).toContain("Local · provider/primary: rate limited");
	expect(notice.content).toContain("Builder · sub_1 · farm");
	expect(notice.content).not.toContain("private error details");
	expect(notice.content.split("\n")).toHaveLength(2);
	h.report("sub_1", 300000);
	expect(h.scheduled).toHaveLength(0);
	h.observer.dispose();
});

test("a retry that clears or is cancelled before delivery cannot wake the parent with stale work", async () => {
	const h = harness();
	h.report("Fast", 500, "connection reset");
	h.report("Expired", -1000);
	expect(h.scheduled).toHaveLength(0);
	h.report("Local", 120000);
	h.report("Local", 0);
	h.report("sub_1", 300000);
	h.bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "sub_1", status: "aborted" });
	await h.scheduled.shift()!();
	expect(h.notices).toEqual([]);
	h.report("Local", 120000);
	await h.scheduled.shift()!();
	expect(h.notices).toHaveLength(1);
	h.observer.dispose();
});

test("an approved fallback supersedes a pending wait and reports the new model once", async () => {
	const h = harness();
	h.report("Local", 300000);
	const progress = {
		id: "Local",
		status: "running",
		resolvedModelIdentity: "provider/other",
		resolvedModelIsFallback: true,
	};
	h.bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { progress });
	await h.scheduled.shift()!();
	expect(h.notices).toMatchObject([{ content: "Local: fallback reported. Current model: provider/other." }]);
	h.bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { progress });
	expect(h.scheduled).toHaveLength(0);
	h.observer.dispose();
});

test("quota recovery warns about the deadline and notifies the parent once per actual resumption", async () => {
	const h = harness();
	const startedAtMs = Date.now();
	const progress = { id: "sub_1", status: "running" };
	const execution = { backend: "supervisor", machine: "farm", status: "running" };
	const retryState = {
		startedAtMs,
		delayMs: 300000,
		deadlineMs: startedAtMs + 60000,
		attempt: 1,
		maxAttempts: 2,
		recoveryAttempt: 1,
		errorMessage: "private details",
	};
	h.bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { progress: { ...progress, retryState }, execution });
	await h.scheduled.shift()!();
	expect(h.notices[0]).toMatchObject({ content: expect.stringContaining("expires before retry") });
	for (let i = 0; i < 3; i++) {
		h.bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { progress: { ...progress, quotaRecoveries: 1 }, execution });
	}
	await h.scheduled.shift()!();
	expect(h.notices[1]).toMatchObject({ content: "sub_1 · farm: resumed after quota pause (1/2)." });
	h.bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { progress: { ...progress, quotaRecoveries: 1 }, execution });
	expect(h.scheduled).toHaveLength(0);
	h.observer.dispose();
});
