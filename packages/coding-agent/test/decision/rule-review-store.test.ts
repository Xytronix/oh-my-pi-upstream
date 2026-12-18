import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RuleReviewStore } from "../../src/session/rule-review-store";
import type { RuleReviewReport } from "../../src/session/rule-review";
const dirs: TempDir[] = [];
const stores: RuleReviewStore[] = [];
afterEach(() => {
	stores.splice(0).forEach(s => s.close());
	dirs.splice(0).forEach(d => d.removeSync());
});
function database() {
	const dir = TempDir.createSync("rule-feedback-");
	dirs.push(dir);
	const file = path.join(dir.path(), "reviews.db");
	const store = new RuleReviewStore(file);
	stores.push(store);
	return { store, file };
}
function report(
	id: string,
	verdict: "violation" | "no_violation" | "insufficient" = "violation",
	model = "jev-1.13.0",
): RuleReviewReport {
	return {
		version: 1,
		reviewId: id,
		createdAtMs: 100,
		workspaceId: "workspace-a",
		ruleIds: ["rule-a"],
		policyVersion: 2,
		status: "reviewed",
		ruleDigest: "source-hash",
		evidenceDigest: "evidence-hash",
		models: [model],
		durationMs: 10,
		verdicts: [{ ruleId: "rule-a", source: "AGENTS.md:1-1", files: ["src/code.ts"], verdict, confidence: 0.9 }],
	};
}
it("records real report identities idempotently and rejects conflicting reuse", () => {
	const { store, file } = database();
	const item = report("review-one");
	store.record(item);
	store.record(item);
	expect(store.list("workspace-a", 20)).toHaveLength(1);
	expect(store.list("workspace-b", 20)).toEqual([]);
	expect(() => store.record({ ...item, status: "skipped" })).toThrow();
	expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});
it("requires an existing finding and keeps corrected feedback history without double counting", () => {
	const { store } = database();
	store.record(report("review-one"));
	expect(() => store.feedback("workspace-a", "missing", "rule-a", "correct")).toThrow();
	expect(() => store.feedback("workspace-b", "review-one", "rule-a", "correct")).toThrow();
	store.feedback("workspace-a", "review-one", "rule-a", "incorrect");
	store.feedback("workspace-a", "review-one", "rule-a", "correct", { resolution: "fixed" });
	expect(store.feedbackHistory("workspace-a", "review-one", "rule-a")).toHaveLength(2);
	expect(store.stats("workspace-a")[0]).toMatchObject({
		reviewed: 1,
		flagged: 1,
		correct: 1,
		incorrect: 0,
		fixed: 1,
		unlabeled: 0,
	});
});
it("does not mix model versions or count skipped and insufficient reviews as clean", () => {
	const { store } = database();
	store.record(report("one", "insufficient"));
	store.record(report("two", "no_violation", "jev-1.14.0"));
	store.record({ ...report("three"), status: "skipped", reason: "deadline", verdicts: [], models: [] });
	const stats = store.stats("workspace-a");
	expect(stats).toHaveLength(3);
	expect(stats.find(row => row.models === '["jev-1.13.0"]')).toMatchObject({
		insufficient: 1,
		clean: 0,
		unlabeled: 1,
	});
	expect(stats.find(row => row.models === "[]")).toMatchObject({ skipped: 1, clean: 0, reviewed: 0 });
});
it("refuses feedback for skipped or absent rules and preserves not-actionable as a separate label", () => {
	const { store } = database();
	store.record(report("one"));
	store.record({ ...report("two"), status: "skipped", verdicts: [] });
	expect(() => store.feedback("workspace-a", "two", "rule-a", "correct")).toThrow();
	expect(() => store.feedback("workspace-a", "one", "other-rule", "correct")).toThrow();
	store.feedback("workspace-a", "one", "rule-a", "not-actionable");
	expect(store.stats("workspace-a")[0]).toMatchObject({ notActionable: 1, correct: 0, incorrect: 0 });
});
