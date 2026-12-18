import { createHash } from "node:crypto";
import { decide, resolveFeatureConfig, type DecisionEntryContext } from "./index";
import { isRerankRoleConfigured, rerankWithRole } from "./rerank-role";
import {
	DECISION_AUTHORITY,
	RERANK_POLICY_VERSION,
	DECISION_THRESHOLDS,
	RERANK_ANSWER_WEIGHT,
	RERANK_CONTRADICTION_KEEP,
	RERANK_RELEVANCE_WEIGHT,
	RERANK_STALE_WEIGHT,
} from "./policy";
import type { DecisionOutcome, DecisionPolicy, DecisionQuestion, DecisionResult } from "./types";

export const RERANK_MAX_ITEMS = 50;
/** Build the ordinary session-scoped entry used by retrieval adapters. */
export function retrievalDecisionEntry(
	settings: DecisionEntryContext["settings"],
	sessionId: string,
	overrides: Partial<DecisionEntryContext> = {},
): DecisionEntryContext {
	return {
		settings,
		sessionId,
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		...overrides,
	};
}
/** Stable provenance id for backends that do not provide one. */
export function evidenceDigestId(prefix: string, parts: readonly unknown[]): string {
	return `${prefix}:${createHash("sha256")
		.update(parts.map(part => String(part ?? "")).join("\u0000"))
		.digest("hex")}`;
}

export interface EvidenceLineRange {
	start: number;
	end: number;
	kind?: "source-lines" | "snippet" | "quoted-text";
}

export interface EvidenceItem {
	id: string;
	sourceKind: string;
	sourceId: string;
	lineRange?: EvidenceLineRange;
	timestamp?: string;
	text: string;
	/** Existing retrieval score. Used only for deterministic over-limit preselection. */
	score?: number;
}

interface RerankInput {
	items: readonly EvidenceItem[];
	query: string;
	selected: readonly EvidenceItem[];
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function selectCandidates(items: readonly EvidenceItem[]): EvidenceItem[] {
	return items
		.map((item, index) => ({ item, index }))
		.sort(
			(left, right) =>
				(right.item.score ?? 0) - (left.item.score ?? 0) ||
				left.index - right.index ||
				left.item.id.localeCompare(right.item.id),
		)
		.slice(0, RERANK_MAX_ITEMS)
		.map(entry => entry.item);
}

function question(
	kind: "is_relevant" | "contradicts_current_hypothesis" | "is_stale" | "answers_question",
	index: number,
): DecisionQuestion {
	const criteria =
		kind === "is_relevant"
			? {
					true: "The passage contains facts or reasoning needed to resolve the query.",
					false: "The passage is merely similar, navigational, or unrelated.",
				}
			: kind === "contradicts_current_hypothesis"
				? {
						true: "The passage supplies concrete counterevidence or an incompatible authoritative fact.",
						false: "The passage agrees, is neutral, or lacks counterevidence.",
					}
				: kind === "is_stale"
					? {
							true: "The passage explicitly concerns a version, branch, or time superseded by the target.",
							false: "The passage matches the target or has no basis to call it superseded.",
						}
					: {
							true: "The passage contains answer-bearing evidence.",
							false: "The passage is only a lead, index entry, or non-answer.",
						};
	const instructions =
		kind === "is_relevant"
			? "Given the query and only this passage, is the passage directly relevant to resolving the query?"
			: kind === "contradicts_current_hypothesis"
				? "Given the current query or hypothesis and only this passage, does it contain contradicting evidence?"
				: kind === "is_stale"
					? "Using only the passage's explicit timestamp or version, is it stale for the query?"
					: "Does this passage itself provide evidence that answers the query rather than only indicating where to search next?";
	return { kind: "noul", id: `${kind}::${index}`, version: 1, instructions, criteria, cacheable: true };
}

function consume(result: DecisionResult, input: RerankInput): DecisionOutcome<EvidenceItem[]> {
	const ranked: Array<{ item: EvidenceItem; original: number; contradiction: number; semantic: number }> = [];
	for (const [index, item] of input.selected.entries()) {
		const value = (kind: string): number | undefined => {
			const answer = result.results[`${kind}::${index}`]?.answer;
			return answer?.kind === "noul" ? answer.noul : undefined;
		};
		const relevant = value("is_relevant");
		const contradiction = value("contradicts_current_hypothesis");
		const stale = value("is_stale");
		const answers = value("answers_question");
		if (relevant === undefined || contradiction === undefined || stale === undefined || answers === undefined) {
			return { reason: "incomplete_answer_set" };
		}
		ranked.push({
			item,
			original: input.items.indexOf(item),
			contradiction,
			semantic: RERANK_RELEVANCE_WEIGHT * relevant + RERANK_ANSWER_WEIGHT * answers - RERANK_STALE_WEIGHT * stale,
		});
	}
	if (!ranked.some(entry => entry.semantic > 0 || entry.contradiction >= RERANK_CONTRADICTION_KEEP))
		return { reason: "abstain_no_candidate" };
	ranked.sort(
		(left, right) =>
			Number(right.contradiction >= RERANK_CONTRADICTION_KEEP) -
				Number(left.contradiction >= RERANK_CONTRADICTION_KEEP) ||
			right.semantic - left.semantic ||
			left.original - right.original ||
			left.item.id.localeCompare(right.item.id),
	);
	const selectedIds = new Set(ranked.map(entry => entry.item.id));
	const reordered = ranked.map(entry =>
		entry.contradiction >= RERANK_CONTRADICTION_KEEP && !entry.item.text.startsWith("[contradicts] ")
			? { ...entry.item, text: `[contradicts] ${entry.item.text}` }
			: entry.item,
	);
	for (const item of input.items) if (!selectedIds.has(item.id)) reordered.push(item);
	return { applied: reordered, proposed: reordered, reason: "applied" };
}

const rerankPolicy: DecisionPolicy<RerankInput, EvidenceItem[]> = {
	feature: "rerank",
	policyVersion: RERANK_POLICY_VERSION,
	authority: DECISION_AUTHORITY.rerank,
	thresholds: DECISION_THRESHOLDS.rerank,
	buildState: input => {
		const payload = {
			query: input.query,
			candidates: input.selected.map((item, originalRank) => ({ ...item, originalRank })),
		};
		return {
			snapshotId: digest(payload),
			workspaceId: "rerank",
			permissionScopeId: "rerank",
			redactedFields: [],
			bytes: Buffer.byteLength(JSON.stringify(payload)),
			tier: 3,
			payload,
		};
	},
	buildQuestions: input =>
		input.selected.flatMap((_item, index) => [
			question("is_relevant", index),
			question("contradicts_current_hypothesis", index),
			question("is_stale", index),
			question("answers_question", index),
		]),
	decide: consume,
	fallback: input => ({ applied: [...input.items], reason: "applied" }),
};
function annotateEvidence(items: readonly EvidenceItem[], suggest: boolean): EvidenceItem[] {
	return items.map(item => {
		const range = item.lineRange
			? ` range=${item.lineRange.kind ?? "source-lines"}:${item.lineRange.start}-${item.lineRange.end}`
			: "";
		const timestamp = item.timestamp ? ` timestamp=${item.timestamp}` : "";
		const suggestion = suggest ? "[suggested] " : "";
		const contradicts = item.text.startsWith("[contradicts] ");
		const text = contradicts ? item.text.slice("[contradicts] ".length) : item.text;
		return {
			...item,
			text: `${contradicts ? "[contradicts] " : ""}${suggestion}[evidence id=${item.id} source=${item.sourceKind}:${item.sourceId}${range}${timestamp}] ${text}`,
		};
	});
}

/**
 * Non-deleting semantic reorder. A configured `rerank` model role orders the passages by relevance;
 * otherwise, and whenever it cannot answer, the judge path runs. Every failure and abstention
 * returns the original objects in original order.
 */
export async function rerankEvidence(
	items: readonly EvidenceItem[],
	query: string,
	ctx: DecisionEntryContext,
): Promise<EvidenceItem[]> {
	if (items.length < 2) return [...items];
	const input: RerankInput = { items, query, selected: selectCandidates(items) };
	const mode = resolveFeatureConfig(ctx.settings, "rerank").mode;
	if ((mode === "suggest" || mode === "automatic") && isRerankRoleConfigured(ctx.settings)) {
		const ranking = await rerankWithRole({
			settings: ctx.settings,
			registry: ctx.modelRegistry,
			sessionId: ctx.sessionId,
			purpose: "rerank",
			query,
			documents: input.selected.map(item => item.text),
			signal: ctx.signal,
			sink: ctx.sink,
			costGate: ctx.costGate,
		});
		if (ranking) {
			const ordered = ranking.order.map(index => input.selected[index]);
			const selected = new Set(ordered);
			for (const item of items) if (!selected.has(item)) ordered.push(item);
			return annotateEvidence(ordered, mode === "suggest");
		}
	}
	try {
		const outcome = await decide(rerankPolicy, input, ctx);
		if (outcome.reason === "suggest_only" && outcome.proposed) return annotateEvidence(outcome.proposed, true);
		if (outcome.reason === "applied" && outcome.applied) return annotateEvidence(outcome.applied, false);
		return [...items];
	} catch {
		return [...items];
	}
}
