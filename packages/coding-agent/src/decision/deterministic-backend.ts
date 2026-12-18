/**
 * The `deterministic` backend: the always-available fallback.
 *
 * It answers ONLY what code can answer — an exact normalized match against a
 * candidate, or a lexical (BM25) ranking over the candidate set — and abstains
 * `unsupported-by-backend` on everything that would require semantic judgment
 * over free text (report §5.4.1). It reports `confidenceKind: "none"`, so any
 * confidence-gated policy rule abstains by construction.
 *
 * No network, no model, no allocation at rest.
 */

import { isRecord } from "@oh-my-pi/pi-utils";
import {
	DECISION_CONTRACT_VERSION,
	MAX_CHOICE_OPTIONS,
	type ChoiceQuestion,
	type DecisionAnswer,
	type DecisionBackend,
	type DecisionBackendStatus,
	type DecisionCallContext,
	type DecisionCapabilities,
	type DecisionCandidate,
	type DecisionQuestionResult,
	type DecisionRequest,
	type DecisionResult,
	type DecisionStatePayload,
} from "./types";

const DETERMINISTIC_CAPABILITIES: DecisionCapabilities = Object.freeze({
	choice: true,
	score: false,
	noul: false,
	maxChoiceOptions: MAX_CHOICE_OPTIONS,
	maxScoreLevels: 0,
	batch: true,
	// The local backend reads the state it was handed; the cap that matters is
	// the feature's own `maxStateBytes`, checked before the backend is reached.
	maxStateBytes: Number.MAX_SAFE_INTEGER,
	confidenceKind: "none",
});

const DETERMINISTIC_STATUS: DecisionBackendStatus = Object.freeze({
	id: "deterministic",
	configured: true,
	availability: "available",
	breaker: "closed",
	callsThisSession: 0,
	spendThisSessionUsd: 0,
});

/** BM25 parameters. Standard defaults; the ranking is a baseline, not a tuned model. */
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const TOKEN_SPLIT = /[^\p{L}\p{N}]+/u;

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.split(TOKEN_SPLIT)
		.filter(token => token.length > 0);
}

/** Normalized form used for exact-match detection: case-folded, whitespace-collapsed. */
function normalize(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function candidateText(candidate: DecisionCandidate): string {
	return typeof candidate.text === "string" ? candidate.text : JSON.stringify(candidate.text);
}

export interface LexicalRanking {
	index: number;
	score: number;
}

/**
 * BM25 ranking of `documents` against `query`, highest score first.
 *
 * Exported because `rank`-style policies (retrieval, rerank, contextSelect)
 * need the same baseline the backend uses, and a second implementation would
 * silently diverge from it.
 */
export function lexicalRank(
	query: string,
	documents: readonly string[],
	options: { maxDocumentFrequency?: number } = {},
): LexicalRanking[] {
	const queryTokens = tokenize(query);
	const docTokens = documents.map(tokenize);
	const lengths = docTokens.map(tokens => tokens.length);
	const avgLength = lengths.length > 0 ? lengths.reduce((sum, len) => sum + len, 0) / lengths.length : 0;
	const documentFrequency = new Map<string, number>();
	for (const tokens of docTokens) {
		for (const token of new Set(tokens)) {
			documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
		}
	}
	const total = documents.length;
	const specificTokens =
		options.maxDocumentFrequency === undefined
			? queryTokens
			: queryTokens.filter(token => {
					const frequency = documentFrequency.get(token) ?? 0;
					return frequency > 0 && frequency <= options.maxDocumentFrequency!;
				});
	const scoringTokens = specificTokens.length > 0 ? specificTokens : queryTokens;
	const ranked = docTokens.map((tokens, index) => {
		const counts = new Map<string, number>();
		for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
		let score = 0;
		for (const token of scoringTokens) {
			const frequency = counts.get(token);
			if (!frequency) continue;
			const df = documentFrequency.get(token) ?? 0;
			const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
			const norm = frequency + BM25_K1 * (1 - BM25_B + (BM25_B * lengths[index]) / (avgLength || 1));
			score += idf * ((frequency * (BM25_K1 + 1)) / norm);
		}
		return { index, score };
	});
	ranked.sort((a, b) => b.score - a.score || a.index - b.index);
	return ranked;
}

/**
 * Pull the query text out of a state payload.
 *
 * A policy that wants the deterministic backend to answer must put the text
 * under one of these keys; anything else is treated as "no query" and abstains
 * rather than guessing.
 */
function queryFromState(payload: DecisionStatePayload): string | undefined {
	if (typeof payload === "string") return payload;
	if (!isRecord(payload)) return undefined;
	for (const key of ["query", "request", "text", "task"]) {
		const value = payload[key];
		if (typeof value === "string" && value.trim().length > 0) return value;
	}
	return undefined;
}

function answerChoice(question: ChoiceQuestion, query: string): DecisionAnswer | undefined {
	const normalizedQuery = normalize(query);
	const exact = question.candidates.find(
		candidate =>
			normalize(candidate.label) === normalizedQuery || normalize(candidateText(candidate)) === normalizedQuery,
	);
	if (exact) {
		return {
			kind: "choice",
			candidateId: exact.id,
			probabilities: { [exact.label]: 1 },
			confidence: 1,
			confidenceKind: "none",
		};
	}
	const ranked = lexicalRank(
		query,
		question.candidates.map(candidate => `${candidate.label} ${candidateText(candidate)}`),
	);
	const sum = ranked.reduce((acc, entry) => acc + entry.score, 0);
	if (sum <= 0) return undefined;
	const probabilities: Record<string, number> = {};
	for (const entry of ranked) {
		probabilities[question.candidates[entry.index].label] = entry.score / sum;
	}
	const best = question.candidates[ranked[0].index];
	return {
		kind: "choice",
		candidateId: best.id,
		probabilities,
		confidence: ranked[0].score / sum,
		confidenceKind: "none",
	};
}

export const deterministicBackend: DecisionBackend = {
	id: "deterministic",
	modelVersion: "deterministic-1",
	capabilities: DETERMINISTIC_CAPABILITIES,
	status: () => DETERMINISTIC_STATUS,
	evaluate: async (req: DecisionRequest, _ctx: DecisionCallContext): Promise<DecisionResult> => {
		const startedAtMs = Date.now();
		const query =
			Object.keys(req.assets ?? {}).length > 0 || Object.keys(req.headers ?? {}).length > 0
				? undefined
				: queryFromState(req.state.payload);
		const results: Record<string, DecisionQuestionResult> = {};
		for (const question of req.questions) {
			const answer = question.kind === "choice" && query !== undefined ? answerChoice(question, query) : undefined;
			results[question.id] = answer
				? { questionId: question.id, version: question.version, answer, abstained: false }
				: {
						questionId: question.id,
						version: question.version,
						abstained: true,
						abstainReason: "unsupported-by-backend",
					};
		}
		return {
			contractVersion: DECISION_CONTRACT_VERSION,
			results,
			timing: { startedAtMs, durationMs: Date.now() - startedAtMs, deadlineMs: 0, timedOut: false },
			provenance: {
				backend: "deterministic",
				modelVersion: "deterministic-1",
				policyVersion: req.policyVersion,
				snapshotId: req.state.snapshotId,
				workspaceId: req.state.workspaceId,
				permissionScopeId: req.state.permissionScopeId,
				cacheHit: false,
				attempts: 1,
			},
		};
	},
};
