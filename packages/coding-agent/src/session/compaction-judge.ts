/**
 * Judge plumbing shared by the opt-in compaction-side retention judges (`compaction.imageJudge`,
 * `snapcompact.frameJudge`): one noul per item under one absolute deadline, all-or-nothing, so every
 * caller keeps its deterministic rule for any failure.
 */
import type {
	ImageContent,
	InferenceSessionContext,
	Judge,
	JudgmentState,
	Message,
	NoulQuestion,
} from "@oh-my-pi/pi-ai";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type JudgeDeps, resolveJudge, sharedJudgmentCache } from "../judgment";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import type { CostGateApi } from "./cost-gate";

/** Parallel judge requests per run; the deadline, not this, bounds the wait. */
const CONCURRENCY = 8;
/** Real user requests carried as task context, newest last. */
const TASK_REQUESTS = 3;
const TASK_REQUEST_CHARS = 2_000;

/** Where a retention judge comes from; read per request so settings changes apply on the next one. */
export interface CompactionJudgeSource {
	enabled(): boolean;
	/** Absolute budget for one run, in milliseconds. */
	deadlineMs(): number;
	/** Resolved only when a run actually has items to judge. */
	judge(): Judge;
}

export interface CompactionJudgeDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionModel?: JudgeDeps["sessionModel"];
	sessionId?: string;
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	onUsage?: JudgeDeps["onUsage"];
	telemetry?: AgentTelemetryConfig;
	costGate?: CostGateApi;
}

/**
 * The live `judge` role chain under `purpose`, answering from the shared judgment cache and following the session's
 * credential redaction: its states quote the user's requests and tool output.
 */
export function resolveCompactionJudge(deps: CompactionJudgeDeps, purpose: string): Judge {
	const judge = resolveJudge({ ...deps, purpose, cache: sharedJudgmentCache() });
	const redact = isSecretsScannerEnabled(cfgSecretsEnabled.get(deps.settings));
	return {
		label: judge.label,
		judge: (request, options) => withCredentialRedaction(redact, () => judge.judge(request, options)),
	};
}

export interface CompactionJudgeItem {
	key: string;
	state: JudgmentState;
	/** Seen beside the state; the judge chain fits it to each candidate's image bounds. */
	image?: ImageContent;
}

export interface CompactionJudgeRun {
	judge: Judge;
	instructions: string;
	criteria?: NoulQuestion["criteria"];
	deadlineMs: number;
	signal?: AbortSignal;
}

/**
 * Asks `run.instructions` of every item, one request each, and resolves every key's probability, or throws: a
 * failed, malformed or late answer fails the whole run, and the first failure cancels the rest. A caller abort
 * surfaces as that abort.
 */
export async function judgeItemNouls(
	items: readonly CompactionJudgeItem[],
	run: CompactionJudgeRun,
): Promise<Map<string, number>> {
	if (!Number.isFinite(run.deadlineMs) || run.deadlineMs <= 0) {
		throw new RangeError(`retention judge deadline must be positive, got ${run.deadlineMs}`);
	}
	const failFast = new AbortController();
	const signals = [AbortSignal.timeout(run.deadlineMs), failFast.signal];
	if (run.signal) signals.push(run.signal);
	const signal = AbortSignal.any(signals);
	const question: NoulQuestion = {
		type: "noul",
		instructions: run.instructions,
		...(run.criteria ? { criteria: run.criteria } : {}),
	};
	const scores = new Map<string, number>();
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const item = items[next++];
			const result = await run.judge.judge(
				{ state: item.state, questions: { needed: question }, ...(item.image ? { images: [item.image] } : {}) },
				{ signal },
			);
			signal.throwIfAborted();
			const noul = result.answers.needed?.noul;
			if (typeof noul !== "number" || !Number.isFinite(noul) || noul < 0 || noul > 1) {
				throw new TypeError(`retention judge returned no probability for ${item.key}`);
			}
			scores.set(item.key, noul);
		}
	};
	try {
		await untilAborted(signal, () =>
			Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker)),
		);
	} finally {
		failFast.abort();
	}
	return scores;
}

/** Text a judge sees of a message's content. */
export function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	let text = "";
	for (const part of message.content) {
		if (part.type === "text") text += text ? `\n${part.text}` : part.text;
	}
	return text;
}

/** A prompt the user wrote: not an archive, a synthetic continuation, or an agent-authored message. */
export function isUserRequest(message: Message): boolean {
	return (
		message.role === "user" &&
		message.historyRewriteAt === undefined &&
		!message.synthetic &&
		message.attribution !== "agent"
	);
}

/**
 * The newest few user requests before `end`, newest last, each cut to a bounded head: the task the judge weighs
 * items against. Built from the prefix alone, so an item judged again later sees the same task.
 */
export function recentTaskRequests(messages: readonly Message[], end: number): string[] {
	const requests: string[] = [];
	for (let index = Math.min(end, messages.length) - 1; index >= 0 && requests.length < TASK_REQUESTS; index--) {
		const message = messages[index];
		if (!isUserRequest(message)) continue;
		const text = messageText(message).trim();
		if (text) requests.push(text.slice(0, TASK_REQUEST_CHARS));
	}
	return requests.reverse();
}
