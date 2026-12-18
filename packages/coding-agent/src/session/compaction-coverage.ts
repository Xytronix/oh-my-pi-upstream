/** Bounded, opt-in coverage reminders; historical quotes never grant new authority. */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { InferenceSessionContext, NoulQuestion } from "@oh-my-pi/pi-ai";
import { escapeXmlText, logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { redactDecisionPayload } from "../decision/redact";
import { type JudgmentUsage, resolveJudge } from "../judgment";
import coverageNoteTemplate from "../prompts/system/compaction-coverage-note.md" with { type: "text" };
import coverageItemTemplate from "../prompts/system/compaction-coverage-item.md" with { type: "text" };
import coverageFooterTemplate from "../prompts/system/compaction-coverage-footer.md" with { type: "text" };
import coverageQuestionTemplate from "../prompts/system/compaction-coverage-question.md" with { type: "text" };
import coverageActiveTemplate from "../prompts/system/compaction-coverage-active.md" with { type: "text" };
import coverageConstraintTemplate from "../prompts/system/compaction-coverage-constraint.md" with { type: "text" };
import { cfgCompactionCoverageCheck } from "../config/fork-settings";

/** Bounds apply to the complete evidence; exceeding them skips rather than samples a conversation. */
export const COVERAGE_LIMITS = Object.freeze({
	requests: 96,
	summaryChars: 48_000,
	stateBytes: 200_000,
	batchSize: 24,
	timeoutMs: 8_000,
	noteChars: 6_000,
});
/** Experimental policy thresholds, not empirical calibration. */
const COVERAGE_POLICY = Object.freeze({ missing: 0.35, active: 0.8, uncertain: 0.35, constraint: 0.8 });

export interface CoverageCheckDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** User requests in the portion being summarized. */
	messages: readonly AgentMessage[];
	/** Complete current history, including retained turns that can supersede older requests. */
	currentMessages?: readonly AgentMessage[];
	/** Live source for detecting history changes during an asynchronous check. */
	getCurrentMessages?: () => readonly AgentMessage[];
	sessionId?: string;
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	signal?: AbortSignal;
	onUsage?: (usage: JudgmentUsage) => void;
}
function messageText(message: AgentMessage): string {
	if (message.role !== "user" && message.role !== "assistant") return "";
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.flatMap(part => (part.type === "text" && "text" in part ? [part.text] : [])).join("\n");
	// Unlike title preprocessing, do not discard code blocks, identifiers, or short instructions.
	return redactDecisionPayload(Bun.stripANSI(text).trim()).value;
}
export function extractUserRequests(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user" || message.attribution === "agent" || message.synthetic) return [];
		const text = messageText(message);
		return text ? [text] : [];
	});
}
interface Reminder {
	text: string;
	uncertain: boolean;
	constraint: boolean;
}
function renderReminders(reminders: Reminder[]): string | undefined {
	if (!reminders.length) return undefined;
	const header = prompt.render(coverageNoteTemplate, {}).trim();
	const footerAllowance = 180;
	let note = header;
	let omitted = 0;
	const seen = new Set<string>();
	// Enduring constraints take priority in the finite output budget, without cutting an instruction in half.
	for (const reminder of [...reminders].sort((a, b) => Number(b.constraint) - Number(a.constraint))) {
		if (seen.has(reminder.text)) continue;
		seen.add(reminder.text);
		const quoted = escapeXmlText(reminder.text)
			.split("\n")
			.map(line => `> ${line}`)
			.join("\n");
		const item = prompt.render(coverageItemTemplate, { quoted, uncertain: reminder.uncertain }).trim();
		if (note.length + item.length + 2 + footerAllowance > COVERAGE_LIMITS.noteChars) {
			omitted++;
			continue;
		}
		note += `\n\n${item}`;
	}
	if (omitted) note += `\n\n${prompt.render(coverageFooterTemplate, { omitted }).trim()}`;
	return note.length <= COVERAGE_LIMITS.noteChars ? note : undefined;
}
function probability(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}
function coverageHistory(messages: readonly AgentMessage[]): Array<{ role: "user" | "assistant"; text: string }> {
	return messages.flatMap(message => {
		if (message.role !== "user" && message.role !== "assistant") return [];
		if (message.role === "user" && (message.attribution === "agent" || message.synthetic)) return [];
		const text = messageText(message);
		return text ? [{ role: message.role, text }] : [];
	});
}

export async function coverageNote(summary: string, deps: CoverageCheckDeps): Promise<string | undefined> {
	if (!cfgCompactionCoverageCheck.get(deps.settings)) return undefined;
	deps.signal?.throwIfAborted();
	if (!summary.trim() || summary.length > COVERAGE_LIMITS.summaryChars) return undefined;
	const requests = extractUserRequests(deps.messages);
	if (!requests.length) return undefined;
	if (requests.length > COVERAGE_LIMITS.requests) {
		logger.debug("Compaction coverage skipped: request budget exceeded", { count: requests.length });
		return undefined;
	}
	const getHistory = () => coverageHistory(deps.getCurrentMessages?.() ?? deps.currentMessages ?? deps.messages);
	const history = getHistory();
	const historyIdentity = JSON.stringify(history);
	const state = { summary: redactDecisionPayload(summary).value, requests, history };
	if (Buffer.byteLength(JSON.stringify(state)) > COVERAGE_LIMITS.stateBytes) {
		logger.debug("Compaction coverage skipped: complete evidence exceeds input budget");
		return undefined;
	}
	const timeout = AbortSignal.timeout(COVERAGE_LIMITS.timeoutMs);
	const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
	try {
		const judge = resolveJudge({
			settings: deps.settings,
			registry: deps.registry,
			sessionId: deps.sessionId,
			inferenceSession: deps.inferenceSession,
			purpose: "compaction-coverage",
			onUsage: deps.onUsage,
		});
		const reminders: Reminder[] = [];
		for (let offset = 0; offset < requests.length; offset += COVERAGE_LIMITS.batchSize) {
			signal.throwIfAborted();
			const end = Math.min(requests.length, offset + COVERAGE_LIMITS.batchSize);
			const questions: Record<string, NoulQuestion> = {};
			for (let index = offset; index < end; index++) {
				questions[`covered${index}`] = {
					type: "noul",
					instructions: prompt.render(coverageQuestionTemplate, { index }),
				};
				questions[`active${index}`] = {
					type: "noul",
					instructions: prompt.render(coverageActiveTemplate, { index }),
				};
				questions[`constraint${index}`] = {
					type: "noul",
					instructions: prompt.render(coverageConstraintTemplate, { index }),
				};
			}
			const result = await untilAborted(signal, () => judge.judge({ state, questions }, { signal }));
			signal.throwIfAborted();
			for (let index = offset; index < end; index++) {
				const covered = probability(result.answers[`covered${index}`]?.noul);
				const active = probability(result.answers[`active${index}`]?.noul);
				const constraint = probability(result.answers[`constraint${index}`]?.noul);
				// Incomplete or malformed evidence must not create a partially authoritative note.
				if (covered === undefined || active === undefined || constraint === undefined) return undefined;
				if (covered >= COVERAGE_POLICY.missing || active < COVERAGE_POLICY.uncertain) continue;
				const enduring = constraint >= COVERAGE_POLICY.constraint;
				if (active < COVERAGE_POLICY.active && !enduring) continue;
				reminders.push({
					text: requests[index],
					constraint: enduring,
					uncertain: active < COVERAGE_POLICY.active || result.confidenceKind !== "distribution",
				});
			}
		}
		if (JSON.stringify(getHistory()) !== historyIdentity) {
			logger.debug("Compaction coverage discarded: conversation changed during check");
			return undefined;
		}
		return renderReminders(reminders);
	} catch (error) {
		// A budget/provider failure is best-effort. An actual caller cancellation remains cancellation.
		deps.signal?.throwIfAborted();
		logger.debug("Compaction coverage unavailable; preserving the generated summary", {
			reason: error instanceof Error ? error.name : "unknown",
		});
		return undefined;
	}
}
export async function appendCoverageNote(summary: string, deps: CoverageCheckDeps): Promise<string> {
	const note = await coverageNote(summary, deps);
	return note === undefined ? summary : insertCoverageNote(summary, note);
}
/** Preserve the file-operation tail and Anthropic's separate replay lane. */
export function insertCoverageNote(text: string, note: string): string {
	const filesTag = text.lastIndexOf("<files>");
	const head = (filesTag < 0 ? text : text.slice(0, filesTag)).trimEnd();
	const lead = head.length > 0 ? `${head}\n\n` : "";
	return filesTag < 0 ? `${lead}${note}\n` : `${lead}${note}\n\n${text.slice(filesTag)}`;
}
