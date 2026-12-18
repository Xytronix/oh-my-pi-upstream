/**
 * Spotlight's ranking contract ({@link SpotlightRequest} in, {@link SpotlightReply} out) answered by the session's
 * `judge` role, for rankers that ask Spotlight directly rather than through a {@link Scorer} (contextual compaction).
 *
 * A Spotlight probe is a completion prefix the service scores items under; a judge answers questions instead. Each
 * request question id therefore maps to a `noul` question template (`{{key}}` names the item) and a rubric that
 * rides once in the state's `criteria`. Items go out keyed (`i00`, `i01`, …) in chunks that keep every request
 * within `JUDGE_CHUNK_ITEMS` questions and `JUDGE_CHUNK_CHARS` item characters; `noul` probabilities are
 * absolute, so the chunks merge into one ranking without rescaling. A failure is a {@link SpotlightError} carrying the
 * judge's cause and what it spent, so callers keep one fallback path for both rankers.
 */
import { type JsonValue, type Judge, type NoulQuestion, renderQuestion } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { type SpotlightClient, SpotlightError, type SpotlightReply, type SpotlightRequest } from "./client";
import { type JudgeBatch, JUDGE_CHUNK_ITEMS, JudgeScorer, judgeChunks } from "./judge-scorer";

/** What one Spotlight question id asks of the judge. */
export interface JudgeRankQuestion {
	/** Instructions are a template over the item's `key`; they should point at `criteria.<question id>`. */
	readonly question: NoulQuestion;
	/** The rubric, sent once per request in the state's `criteria` under the question id. */
	readonly criteria: { readonly no: string; readonly yes: string };
}

/** Question key of the `i`th item of a chunk. */
export function itemKey(i: number): string {
	return `i${String(i).padStart(2, "0")}`;
}

/** Anything that answers Spotlight's ranking contract: a {@link SpotlightClient}, a {@link JudgeRanker}, or both. */
export type SpotlightRankSource = Pick<SpotlightClient, "rank">;

/** Ranks Spotlight requests with a judge; each {@link rank} call gets its own budget and in-flight cap. */
export class JudgeRanker implements SpotlightRankSource {
	readonly #judge: Pick<Judge, "judge"> | undefined;
	readonly #budgetMs: number;
	readonly #questions: Readonly<Record<string, JudgeRankQuestion>>;

	/** `judge` undefined (no model registry) fails every ranking as `no_judge`. */
	constructor(
		judge: Pick<Judge, "judge"> | undefined,
		budgetMs: number,
		questions: Readonly<Record<string, JudgeRankQuestion>>,
	) {
		this.#judge = judge;
		this.#budgetMs = budgetMs;
		this.#questions = questions;
	}

	/** @throws {SpotlightError} when the judge cannot rank every item (code: the judge's failure cause). */
	async rank(request: SpotlightRequest, signal?: AbortSignal): Promise<SpotlightReply> {
		const ids = Object.keys(request.questions);
		const asked = ids.map(id => {
			const spec = this.#questions[id];
			if (!spec) throw new Error(`judge ranker: no judge question for Spotlight question ${id}`);
			return spec;
		});
		const criteria: Record<string, { no: string; yes: string }> = {};
		ids.forEach((id, index) => {
			criteria[id] = { ...asked[index].criteria };
		});
		const { state } = request;
		const chunks = judgeChunks(request.items, Math.max(1, Math.floor(JUDGE_CHUNK_ITEMS / ids.length)));
		const batches = chunks.map(([start, end]): JudgeBatch => {
			const items: Record<string, string> = {};
			const questions: Record<string, NoulQuestion> = {};
			for (let item = start; item < end; item++) {
				const key = itemKey(item - start);
				items[key] = request.items[item];
				ids.forEach((id, index) => {
					questions[`${id}_${key}`] = renderQuestion(asked[index].question, { key });
				});
			}
			// Sorted keys keep the state, and so the judgment cache's answers, independent of construction order.
			const batchState: Record<string, JsonValue> = {};
			if (state.commands?.length) batchState.commands = [...state.commands];
			batchState.criteria = criteria;
			if (state.intent) batchState.intent = state.intent;
			batchState.items = items;
			if (state.said) batchState.said = state.said;
			batchState.source = request.source;
			if (state.task) batchState.task = state.task;
			return { state: batchState, questions };
		});

		const scorer = new JudgeScorer(this.#judge, this.#budgetMs);
		const answered = await scorer.judgeBatches(batches, signal);
		const { usage } = scorer;
		if (!Array.isArray(answered)) {
			const reason = answered.error instanceof Error ? answered.error.message : answered.cause;
			throw new SpotlightError(`judge ranking failed (${answered.cause}): ${reason}`, 0, answered.cause, {
				calls: usage.calls,
				inputTokens: usage.tokens,
				costUsd: usage.costUsd,
				ms: usage.ms,
			});
		}
		const scores: Record<string, number[]> = {};
		for (const id of ids) scores[id] = [];
		chunks.forEach(([start, end], chunk) => {
			const values = answered[chunk];
			let at = 0;
			for (let item = start; item < end; item++) {
				for (const id of ids) scores[id].push(values[at++]);
			}
		});
		return {
			scores,
			inputTokens: usage.tokens,
			costUsd: usage.costUsd,
			ms: usage.ms,
			requestId: null,
			calls: usage.calls,
		};
	}
}

/**
 * `spotlight.ranker: auto` for a direct ranking: Spotlight first, and the judge for the whole request when Spotlight
 * cannot answer it (no credential, denied, timeout, HTTP error). The caller's own cancellation is never handed over.
 */
export class FallbackRanker implements SpotlightRankSource {
	readonly #primary: SpotlightRankSource;
	readonly #fallback: SpotlightRankSource;

	constructor(primary: SpotlightRankSource, fallback: SpotlightRankSource) {
		this.#primary = primary;
		this.#fallback = fallback;
	}

	async rank(request: SpotlightRequest, signal?: AbortSignal): Promise<SpotlightReply> {
		try {
			return await this.#primary.rank(request, signal);
		} catch (error) {
			if (!(error instanceof SpotlightError) || signal?.aborted) throw error;
			logger.debug("spotlight ranking failed; the judge ranks instead", { status: error.status, code: error.code });
			// The refused Spotlight request counts as a call too, whether the judge answers or not.
			try {
				const reply = await this.#fallback.rank(request, signal);
				return { ...reply, calls: (reply.calls ?? 1) + 1 };
			} catch (fallbackError) {
				if (!(fallbackError instanceof SpotlightError) || !fallbackError.spent) throw fallbackError;
				const spent = { ...fallbackError.spent, calls: fallbackError.spent.calls + 1 };
				throw new SpotlightError(fallbackError.message, fallbackError.status, fallbackError.code, spent);
			}
		}
	}
}
