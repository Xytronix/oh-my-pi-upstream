import { type ChoiceQuestion, judgeQuestions, renderQuestion } from "@oh-my-pi/pi-ai";
import { stripRetentionProtocolMarkers } from "../hindsight/content";
import type { ChainJudge } from "../judgment";
import questionFile from "../prompts/judge/memory-relevance.json" with { type: "json" };
import guidance from "./relevance-guide.md" with { type: "text" };

const QUESTION = judgeQuestions(questionFile).relevance;

export interface RelevanceFilterOptions {
	/** The caller's cancellation: once it fires the judgment throws. */
	signal?: AbortSignal;
	/** Bound on the whole judgment. */
	timeoutMs: number;
}

/**
 * Asks the judge role's native candidates which `candidates` are relevant to `task` and returns those
 * answered `relevant`; `irrelevant`, `uncertain` and unanswered candidates are dropped. The judge reads
 * each candidate as given. A request that fails or outlives `timeoutMs` throws.
 */
export async function filterRelevantMemories<T extends { content: string }>(
	task: string,
	candidates: readonly T[],
	judge: Pick<ChainJudge, "withSystemOneCandidate">,
	{ signal, timeoutMs }: RelevanceFilterOptions,
): Promise<T[]> {
	signal?.throwIfAborted();
	if (!task.trim() || candidates.length === 0) return [];
	const state: Record<string, string> = { guidance, task };
	const questions: Record<string, ChoiceQuestion> = {};
	for (const [index, candidate] of candidates.entries()) {
		const key = `candidate_${index}`;
		state[key] = stripRetentionProtocolMarkers(candidate.content) || candidate.content;
		questions[key] = renderQuestion(QUESTION, { candidate: key });
	}
	const timeout = AbortSignal.timeout(timeoutMs);
	const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
	const answers = await judge.withSystemOneCandidate(
		async candidate => (await candidate.judge({ state, questions }, options)).answers,
		options,
	);
	signal?.throwIfAborted();
	return candidates.filter((_, index) => {
		const answer = answers[`candidate_${index}`];
		return answer?.type === "choice" && answer.choice === "relevant";
	});
}
