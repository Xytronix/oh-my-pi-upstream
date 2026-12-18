import { isUsageLimit } from "@oh-my-pi/pi-ai/error";
import {
	type EventBusLike,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../task/session-observer-registry";
import { escapeHarnessTags } from "./harness-tags";
import type { YieldQueue } from "./yield-queue";

export const WORKER_RETRY_KIND = "worker-retry";

interface WorkerNotice {
	id: string;
	until?: number;
	deadlineMs?: number;
	model?: string;
	text: string;
}

export interface WorkerRetryObserver {
	reset(): void;
	dispose(): void;
}

/** A live wait is not a completion. Native tasks and owned Supervisor jobs publish the same progress. */
export function observeWorkerRetries(bus: EventBusLike, queue: YieldQueue): WorkerRetryObserver {
	const active = new Map<string, WorkerNotice>();
	const resumed = new Map<string, number>();
	function forget(id: string): void {
		active.delete(id);
		resumed.delete(id);
	}
	function reset(): void {
		active.clear();
		resumed.clear();
	}
	const unregister = queue.register<WorkerNotice>(WORKER_RETRY_KIND, {
		isStale: entry => active.get(entry.id) !== entry || (entry.until !== undefined && entry.until <= Date.now()),
		build: entries => ({
			role: "custom",
			customType: WORKER_RETRY_KIND,
			content: entries.map(entry => entry.text).join("\n"),
			display: true,
			attribution: "agent",
			timestamp: Date.now(),
		}),
	});
	const stopProgress = bus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
		const { progress, execution } = data as SubagentProgressPayload;
		const { id, retryState, quotaRecoveries } = progress;
		if (progress.status !== "running" || (execution?.status && execution.status !== "running")) {
			forget(id);
			return;
		}
		const model = progress.resolvedModelIdentity ?? progress.resolvedModel;
		const previous = active.get(id);
		if (!retryState) {
			if (quotaRecoveries && quotaRecoveries > (resumed.get(id) ?? 0)) {
				resumed.set(id, quotaRecoveries);
				const label = [execution?.name, id, execution?.machine, model].filter(Boolean).join(" · ");
				const text = escapeHarnessTags(`${label}: resumed after quota pause (${quotaRecoveries}/2).`);
				const entry = { id, model, text };
				active.set(id, entry);
				queue.enqueue(WORKER_RETRY_KIND, entry);
				return;
			}
			// Supervisor's fallback bit is historical. Do not claim a successful reply.
			if (!progress.resolvedModelIsFallback || !model || model === execution?.fallbackFrom) {
				if (previous && (previous.until !== undefined || !quotaRecoveries)) active.delete(id);
			} else if (previous?.model !== model) {
				const label = [execution?.name, id, execution?.machine].filter(Boolean).join(" · ");
				const text = escapeHarnessTags(`${label}: fallback reported. Current model: ${model}.`);
				const entry = { id, model, text };
				active.set(id, entry);
				queue.enqueue(WORKER_RETRY_KIND, entry);
			}
			return;
		}
		const until = retryState.startedAtMs + retryState.delayMs;
		// A heartbeat, replay or an unchanged Supervisor poll must not wake the parent again.
		const { deadlineMs, recoveryAttempt } = retryState;
		if ((previous?.until === until && previous.deadlineMs === deadlineMs) || until <= Date.now()) return;
		const limited =
			recoveryAttempt !== undefined ||
			isUsageLimit(retryState.errorMessage) ||
			/\b429\b|rate[_ -]?limit/i.test(retryState.errorMessage);
		// Ordinary transport backoff is already visible on the worker. Escalate sustained stalls.
		if (!limited && retryState.delayMs < 60_000) return;
		const worker = [execution?.name, id, execution?.machine, model].filter(Boolean).join(" · ");
		const reason = recoveryAttempt
			? `paused for quota recovery (${recoveryAttempt}/2)`
			: limited
				? "rate limited"
				: "retrying";
		const action = execution ? "Wait, extend or cancel the job." : "Wait, change the worker model or cancel.";
		const timing =
			deadlineMs !== undefined && until >= deadlineMs
				? `The deadline ${new Date(deadlineMs).toISOString()} expires before retry at ${new Date(until).toISOString()}. ${execution ? "Extend explicitly or let it expire." : "The worker will time out."}`
				: `Next attempt ${new Date(until).toISOString()}. ${action}`;
		const text = `${escapeHarnessTags(worker)}: ${reason}. ${timing}`;
		const entry = { id, until, text, deadlineMs };
		active.set(id, entry);
		queue.enqueue(WORKER_RETRY_KIND, entry);
	});
	const stopLifecycle = bus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
		const { id, status } = data as SubagentLifecyclePayload;
		if (status !== "started") forget(id);
	});
	return {
		reset,
		dispose() {
			stopProgress();
			stopLifecycle();
			unregister();
			reset();
		},
	};
}
