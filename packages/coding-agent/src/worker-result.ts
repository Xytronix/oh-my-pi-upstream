import { isRecord } from "@oh-my-pi/pi-utils";
import { checkLeanProof } from "./lean-proof";
import { buildOutputValidator, formatValidationIssueHeadline } from "./tools/output-schema-validator";

export type WorkerResultMode = "status" | "lean4";
const incomplete = ["blocked", "retryable", "needs_parent"] as const;

/** A worker's assessment, not the job's transport state or permission to perform an action. */
export interface WorkerResult {
	status: "completed" | (typeof incomplete)[number];
	summary: string;
	evidence: string[];
	requestedActions: string[];
	leanProof?: { statement: string; proof: string };
}

const text = { type: "string", pattern: "\\S" };
const list = { type: "array", items: text };
const common = {
	type: "object",
	additionalProperties: false,
	required: ["status", "summary", "evidence", "requestedActions"],
	properties: {
		status: { type: "string", enum: ["completed", ...incomplete] },
		summary: text,
		evidence: list,
		requestedActions: list,
	},
};
const schemas = {
	status: { title: "WorkerResult/status", "x-omp-worker-result": "status", ...common },
	lean4: {
		"x-omp-worker-result": "lean4",
		title: "WorkerResult/lean4",
		...common,
		properties: {
			...common.properties,
			leanProof: {
				type: "object",
				additionalProperties: false,
				required: ["statement", "proof"],
				properties: { statement: text, proof: text },
			},
		},
		oneOf: [
			{ properties: { status: { const: "completed" } }, required: ["leanProof"] },
			{ properties: { status: { enum: incomplete } }, not: { required: ["leanProof"] } },
		],
	},
};

export function workerResultSchema(mode: WorkerResultMode): Record<string, unknown> {
	return schemas[mode];
}

/** Recover the contract after journal serialization, never from report text or a schema title. */
export function workerResultModeOfSchema(schema: unknown): WorkerResultMode | undefined {
	if (!isRecord(schema)) return undefined;
	const mode = schema["x-omp-worker-result"];
	if (mode !== "status" && mode !== "lean4") return undefined;
	return Bun.deepEquals(schema, schemas[mode]) ? mode : undefined;
}

const instructions =
	"Report to the parent in English unless asked otherwise. Use exactly these fields: status (completed, blocked, retryable for a transient failure, or needs_parent for a decision), summary (nonblank explanation), evidence and requestedActions (arrays of nonblank strings, [] if none). A retry or action is only a request, never permission.";

export function workerResultInstructions(mode: WorkerResultMode): string {
	return mode === "lean4"
		? `${instructions} Only for completed, also supply leanProof: {statement, proof}, a self-contained Lean 4 proposition and its proof term, without a theorem wrapper, imports, additional commands or placeholders.`
		: instructions;
}

/** Called only for an explicitly selected contract, never for ordinary prose or a caller's custom schema. */
export async function validateWorkerResult(
	value: unknown,
	mode: WorkerResultMode,
	signal?: AbortSignal,
): Promise<WorkerResult> {
	signal?.throwIfAborted();
	const { validator, error } = buildOutputValidator(workerResultSchema(mode));
	if (!validator) throw new Error(error ?? "Missing worker result schema");
	const result = validator.validate(value);
	if (!result.success) throw new Error(`Invalid worker result: ${formatValidationIssueHeadline(result.issues[0])}`);
	const report = value as WorkerResult;
	if (mode === "lean4" && report.status === "completed") await checkLeanProof(report.leanProof!, signal);
	return report;
}
