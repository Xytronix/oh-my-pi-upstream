import { describe, expect, test } from "bun:test";
import { validateWorkerResult, workerResultModeOfSchema, workerResultSchema } from "../src/worker-result";

const report = {
	status: "needs_parent" as const,
	summary: "Prüfung abgeschlossen. Bitte Umgebung auswählen.",
	evidence: ["検証済み"],
	requestedActions: ["Choose a destination"],
};
const leanProof = { statement: "True", proof: "by trivial" };

describe("explicit worker results", () => {
	test("only the intact declared contract survives a session round trip as a proof request", () => {
		const schema = JSON.parse(JSON.stringify(workerResultSchema("lean4")));
		expect(workerResultModeOfSchema(schema)).toBe("lean4");
		expect(workerResultModeOfSchema({ title: schema.title })).toBeUndefined();
		expect(workerResultModeOfSchema({ ...schema, additionalProperties: true })).toBeUndefined();
		expect(
			workerResultModeOfSchema({ ...workerResultSchema("status"), "x-omp-worker-result": "lean4" }),
		).toBeUndefined();
	});

	test.each(["completed", "blocked", "retryable", "needs_parent"])(
		"keeps %s independent of the language or advice in the report",
		async status => {
			const payload = { ...report, status, requestedActions: ["retry", "deploy"] };
			expect(await validateWorkerResult(payload, "status")).toEqual(payload);
		},
	);

	test.each([
		["ordinary prose", "completed"],
		["stringified data", JSON.stringify(report)],
		["unknown status", { ...report, status: "erledigt" }],
		["missing evidence", { status: "completed", summary: "done", requestedActions: [] }],
		["blank summary", { ...report, summary: " \n\t" }],
		["empty evidence item", { ...report, evidence: ["ok", " "] }],
		["executable action object", { ...report, requestedActions: [{ command: "deploy" }] }],
		["forged authorization", { ...report, approved: true }],
		["undeclared proof", { ...report, status: "completed", leanProof }],
	] as const)("rejects %s instead of guessing intent", async (_label, payload) => {
		await expect(validateWorkerResult(payload, "status")).rejects.toThrow("Invalid worker result");
	});

	test("a blocked proof task can report a blocker, but only completion can submit a proof", async () => {
		expect(await validateWorkerResult(report, "lean4")).toEqual(report);
		await expect(validateWorkerResult({ ...report, leanProof }, "lean4")).rejects.toThrow("Invalid worker result");
		const done = { ...report, status: "completed" };
		await expect(validateWorkerResult(done, "lean4")).rejects.toThrow("Invalid worker result");
		await expect(validateWorkerResult({ ...done, leanProof: { ...leanProof, proof: " " } }, "lean4")).rejects.toThrow(
			"Invalid worker result",
		);
	});
});
