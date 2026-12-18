import type { Questions } from "@oh-my-pi/pi-ai";
import { abstainAll, buildDecisionResult } from "./result";
import type {
	DecisionAbstainReason,
	DecisionBackendId,
	DecisionCallContext,
	DecisionError,
	DecisionRequest,
	DecisionResult,
} from "../decision/types";

/** The vendor and completion prompt share one wire representation, without internal candidate ids. */
export function serializeDecisionQuestions(req: DecisionRequest): Questions {
	return Object.fromEntries(
		req.questions.map(question => {
			const base = { instructions: question.instructions };
			switch (question.kind) {
				case "choice":
					return [
						question.id,
						{
							...base,
							type: "choice",
							criteria: Object.fromEntries(
								question.candidates.map(candidate => [candidate.label, candidate.text]),
							),
						},
					];
				case "score":
					return [question.id, { ...base, type: "score", criteria: question.levels }];
				case "noul":
					return [question.id, { ...base, type: "noul", criteria: question.criteria }];
				case "box":
					return [question.id, { ...base, type: "box" }];
			}
		}),
	);
}

export function createBackendResult(
	req: DecisionRequest,
	ctx: DecisionCallContext,
	backend: DecisionBackendId,
	modelVersion: string,
): DecisionResult {
	const startedAtMs = Date.now();
	return buildDecisionResult({
		request: req,
		backend,
		modelVersion,
		results: {},
		startedAtMs,
		deadlineMs: Math.max(0, ctx.deadlineAtMs - startedAtMs),
		attempts: 0,
	});
}

export function abstainBackendResult(
	result: DecisionResult,
	req: DecisionRequest,
	reason: DecisionAbstainReason,
	error?: DecisionError,
): DecisionResult {
	result.results = abstainAll(req, reason, error);
	result.error = error;
	result.timing.timedOut = reason === "deadline-exceeded";
	result.timing.durationMs = Date.now() - result.timing.startedAtMs;
	return result;
}

/** Caller cancellation wins over the clock; deadline aborts use the entry's TimeoutError. */
export function backendAbortReason(ctx: DecisionCallContext): "cancelled" | "deadline-exceeded" | undefined {
	if (ctx.signal.aborted) return ctx.signal.reason?.name === "TimeoutError" ? "deadline-exceeded" : "cancelled";
	return Date.now() >= ctx.deadlineAtMs ? "deadline-exceeded" : undefined;
}
