/**
 * Typed judgments: small, structured decisions over a JSON state.
 *
 * A {@link Judge} answers a map of named questions — {@link ChoiceQuestion}
 * (one option from a fixed set), {@link NoulQuestion} (probability that a
 * yes/no condition holds), {@link ScoreQuestion} (position on ordered levels),
 * and {@link BoxQuestion} (a target's region in a separate image or referenced native asset,
 * native judges only) — about one {@link JudgmentState}. Every question in a request sees the same
 * state and is answered independently, so callers batch independent questions
 * into one call. The shape mirrors TypeSafe's System One API so the native
 * backend ({@link NativeJudge}) forwards requests verbatim, while the text
 * bridge ({@link TextJudge}) renders the same questions into keyword prompts
 * for an ordinary chat model.
 */
import type { ImageContent, InferenceSessionContext, Usage } from "../types";

/** JSON-compatible value; readonly containers are accepted so `as const` state passes through. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** The content a request evaluates: plain text, or a named-field object / array for multi-part context. */
export type JudgmentState = string | { readonly [key: string]: JsonValue } | readonly JsonValue[];

/** Instructions and rubric entries accept structured JSON, including null. */
export type JudgmentContent = JudgmentState | null;

/** An image uploaded once and inserted wherever its asset reference occurs in content. */
export type JudgmentImageAsset =
	| { type?: "image"; format: "png" | "jpg" | "jpeg"; data_base64: string }
	| { type?: "image"; data: Blob; format?: "png" | "jpg" | "jpeg" };

/** Pick one option from a fixed set. `criteria` maps option → rubric (`null` when the name suffices). */
export interface ChoiceQuestion<L extends string = string> {
	type: "choice";
	instructions: JudgmentContent;
	criteria: Record<L, JudgmentContent>;
}

/** Probability that a yes/no condition holds. `criteria` optionally spells out what yes and no mean. */
export interface NoulQuestion {
	type: "noul";
	instructions: JudgmentContent;
	criteria?: { true?: JudgmentContent; false?: JudgmentContent };
}

/** Position on two to ten ordered level descriptions, from lowest to highest. */
export interface ScoreQuestion {
	type: "score";
	instructions: JudgmentContent;
	criteria: readonly [JudgmentContent, JudgmentContent, ...JudgmentContent[]];
}

/**
 * Locate one target in an image (TypeSafe Box, Jev 1.14+). Only native judges answer it.
 * Instructions may refer to a named image asset in the request's state or instructions.
 * For separate images, `image` names the entry whose edges the answer measures, so a
 * judge that resizes or pads it can map the answer back to the source.
 */
export interface BoxQuestion {
	type: "box";
	instructions: JudgmentContent;
	criteria?: never;
	/** Index into `JudgmentRequest.images`; omitted for a referenced native image asset. */
	image?: number;
}

export type Question = ChoiceQuestion | NoulQuestion | ScoreQuestion | BoxQuestion;

/** Questions keyed by caller-chosen ids; answers come back under the same ids. */
export type Questions = Record<string, Question>;

/**
 * An empty map keyed by question id. Its prototype is null, so an id such as `__proto__` becomes an own
 * property; a plain `{}` would take the assignment as a prototype change and drop the answer. Every
 * id-keyed map in the judgment module is built here.
 */
export function idMap<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

export interface ChoiceAnswer<L extends string = string> {
	type: "choice";
	/** Highest-probability option. */
	choice: L;
	/** Every option mapped to its probability (sums to 1). */
	probabilities: Record<L, number>;
	/** Concentration of the distribution, 0–1. */
	confidence: number;
}

export interface NoulAnswer {
	type: "noul";
	/** Probability of yes, 0–1. */
	noul: number;
}

export interface ScoreAnswer {
	type: "score";
	/** Probability-weighted level index; may land between levels. */
	score: number;
	/** Level index (as a string key) mapped to its probability. */
	probabilities: Record<string, number>;
	/** Concentration of the distribution, 0–1. */
	confidence: number;
	/** Original level descriptions keyed by their indices, when supplied by the backend. */
	legend?: Record<string, JudgmentContent>;
}

/** A rectangle's edges as 0–1 fractions of an image's width (`left` < `right`) and height (`top` < `bottom`), from its top-left corner. */
export interface BoxEdges {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

export interface BoxAnswer {
	type: "box";
	/** Smallest rectangle containing the target on the named image or asset. Absence is a separate yes/no question. */
	box: BoxEdges;
	/** How sure the model is of the box, 0–1. */
	confidence: number;
}

export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer | BoxAnswer;

/** The answer type for a question, preserving choice labels. */
export type AnswerFor<Q extends Question> =
	Q extends ChoiceQuestion<infer L>
		? ChoiceAnswer<L>
		: Q extends NoulQuestion
			? NoulAnswer
			: Q extends BoxQuestion
				? BoxAnswer
				: ScoreAnswer;

export interface JudgmentRequest<Q extends Questions = Questions> {
	state: JudgmentState;
	questions: Q;
	assets?: Record<string, JudgmentImageAsset>;
	/** Images evaluated alongside the state; never part of the JSON state itself. */
	images?: readonly ImageContent[];
}

export interface JudgmentResult<Q extends Questions = Questions> {
	/** Box-containing native batches use native; individual Choice/Score answers still carry distributions. */
	confidenceKind?: "distribution" | "categorical" | "native";
	/** Selector requested before an alias resolved to the returned model. */
	requestedModel?: string;
	/** Transport that produced the answers (a native judgment API such as `typesafe`, or the chat model's api). */
	api: string;
	provider: string;
	model: string;
	answers: { [K in keyof Q]: AnswerFor<Q[K]> };
	usage: Usage;
	billedCostUsd?: number;
	/** Gateway log identity, separate from the native response's model identity. */
	gatewayRequestId?: string;
	gatewayRequestIds?: string[];
	/**
	 * Provider and model a Bifrost gateway reports serving the judgment with in place of the one
	 * requested (a routing rule rewrote it, or a fallback to another model answered). For a split
	 * judgment, the first route any of its requests reported.
	 */
	gatewayRoute?: JudgmentGatewayRoute;
	/** Every answer came from an answer cache: no provider request was made. */
	cached?: boolean;
}

/** Provider and model a gateway reports serving a judgment with, from its response headers. */
export interface JudgmentGatewayRoute {
	provider: string;
	model: string;
}

export interface JudgeOptions {
	signal?: AbortSignal;
	/** Explicit per-call headers override model defaults case-insensitively, but never auth or content type. */
	headers?: Record<string, string>;
	sessionId?: string;
	inferenceSession?: InferenceSessionContext;
	requestPurpose?: string;
}

/** Answers typed questions about a state. Implementations are stateless and safe to share. */
export interface Judge {
	/** Whether this backend can consume separate image content blocks. */
	readonly supportsImages?: boolean;
	/** Backend description for logs, e.g. `typesafe/jev-latest`. */
	readonly label: string;
	judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>>;
}

/** Thrown when a backend returned output that does not resolve to an answer for every question. */
export class JudgmentParseError extends Error {
	readonly questionId: string;
	readonly output: string;

	constructor(questionId: string, output: string, detail: string) {
		super(`judgment "${questionId}": ${detail}: ${JSON.stringify(output)}`);
		this.name = "JudgmentParseError";
		this.questionId = questionId;
		this.output = output;
	}
}

/**
 * Usage from a backend that reports token counts and, optionally, one billed
 * USD amount. Missing or non-finite amounts contribute zero to session totals.
 * Judgment pricing is input-only, so the amount lands on `input`.
 */
export function tokenUsage(input: number | undefined, output: number | undefined, cost = 0): Usage {
	const inputTokens = typeof input === "number" && Number.isFinite(input) ? input : 0;
	const outputTokens = typeof output === "number" && Number.isFinite(output) ? output : 0;
	const billedCost = Number.isFinite(cost) ? cost : 0;
	return {
		input: inputTokens,
		output: outputTokens,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens,
		cost: { input: billedCost, output: 0, cacheRead: 0, cacheWrite: 0, total: billedCost },
	};
}
