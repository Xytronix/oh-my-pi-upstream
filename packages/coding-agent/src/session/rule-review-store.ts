import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { redactDecisionText } from "../decision/redact";
import type { RuleReviewReport } from "./rule-review";

export type ReviewFeedbackLabel = "correct" | "incorrect" | "not-actionable";
export type ReviewResolution = "fixed" | "wont-fix" | "unresolved";
export interface ReviewFeedback {
	id: number;
	reviewId: string;
	ruleId: string;
	label: ReviewFeedbackLabel;
	resolution: ReviewResolution | null;
	note: string;
	createdAtMs: number;
	source: "explicit-input";
}
export interface ReviewRuleStats {
	ruleId: string;
	ruleDigest: string;
	policyVersion: number;
	models: string;
	reviewed: number;
	flagged: number;
	clean: number;
	insufficient: number;
	skipped: number;
	noChanges: number;
	notApplicable: number;
	correct: number;
	incorrect: number;
	notActionable: number;
	unlabeled: number;
	fixed: number;
}
export function ruleReviewDatabasePath(): string {
	return path.join(getAgentDir(), "rule-reviews.db");
}
function identifier(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}
function metadata(report: RuleReviewReport): RuleReviewReport {
	if (
		!identifier(report.reviewId) ||
		!identifier(report.workspaceId) ||
		!Number.isFinite(report.createdAtMs) ||
		!Number.isSafeInteger(report.policyVersion) ||
		!["reviewed", "skipped", "no_changes"].includes(report.status) ||
		!Array.isArray(report.ruleIds) ||
		report.ruleIds.some(id => !identifier(id))
	)
		throw new Error("Invalid rule-review identity");
	return {
		version: 1,
		reviewId: report.reviewId,
		sessionId: report.sessionId,
		baseRevision: report.baseRevision,
		observedRevision: report.observedRevision,
		workspaceId: report.workspaceId,
		createdAtMs: report.createdAtMs,
		ruleIds: [...new Set(report.ruleIds)],
		policyVersion: report.policyVersion,
		status: report.status,
		reason: report.reason,
		ruleDigest: report.ruleDigest,
		evidenceDigest: report.evidenceDigest,
		durationMs: report.durationMs,
		models: [...report.models],
		verdicts: report.verdicts.map(v => ({
			ruleId: v.ruleId,
			source: v.source,
			files: [...v.files],
			verdict: v.verdict,
			confidence: v.confidence,
			reason: v.reason,
		})),
		coverage: report.coverage?.map(c => ({
			path: c.path,
			mode: c.mode,
			beforeLines: c.beforeLines,
			afterLines: c.afterLines,
			beforeRanges: c.beforeRanges,
			afterRanges: c.afterRanges,
		})),
		supportingFiles: report.supportingFiles?.map(f => ({ path: f.path, digest: f.digest })),
	};
}
export class RuleReviewStore {
	readonly #db: Database;
	constructor(file: string, readonlyMode = false) {
		if (!readonlyMode) {
			fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			try {
				const fd = fs.openSync(
					file,
					fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
					0o600,
				);
				fs.closeSync(fd);
			} catch (error) {
				if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
			}
		}
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe rule-review database");
		if (!readonlyMode) fs.chmodSync(file, 0o600);
		this.#db = new Database(file, readonlyMode ? { readonly: true } : { readwrite: true, create: false });
		this.#db.run("PRAGMA busy_timeout = 1500");
		this.#db.run("PRAGMA foreign_keys = ON");
		if (!readonlyMode)
			this.#db.exec(`
   CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, created INTEGER NOT NULL, policy INTEGER NOT NULL, rule_digest TEXT NOT NULL, models TEXT NOT NULL, report TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS findings(review_id TEXT NOT NULL REFERENCES reviews(id), rule_id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(review_id,rule_id));
   CREATE TABLE IF NOT EXISTS feedback(id INTEGER PRIMARY KEY AUTOINCREMENT, review_id TEXT NOT NULL, rule_id TEXT NOT NULL, label TEXT NOT NULL CHECK(label IN ('correct','incorrect','not-actionable')), resolution TEXT CHECK(resolution IN ('fixed','wont-fix','unresolved')), note TEXT NOT NULL, created INTEGER NOT NULL, FOREIGN KEY(review_id,rule_id) REFERENCES findings(review_id,rule_id));
   CREATE INDEX IF NOT EXISTS review_workspace ON reviews(workspace,created);
   CREATE INDEX IF NOT EXISTS feedback_finding ON feedback(review_id,rule_id,id);
  `);
	}
	close(): void {
		this.#db.close();
	}
	record(input: RuleReviewReport): void {
		const report = metadata(input);
		const json = JSON.stringify(report);
		this.#db.transaction(() => {
			const existing = this.#db.query("SELECT report FROM reviews WHERE id = ?").get(report.reviewId) as {
				report: string;
			} | null;
			if (existing) {
				if (existing.report !== json) throw new Error("Review identity already exists with different evidence");
				return;
			}
			this.#db
				.query("INSERT INTO reviews VALUES (?,?,?,?,?,?,?)")
				.run(
					report.reviewId,
					report.workspaceId,
					report.createdAtMs,
					report.policyVersion,
					report.ruleDigest ?? "",
					JSON.stringify(report.models),
					json,
				);
			for (const ruleId of report.ruleIds) {
				const verdict = report.verdicts.find(v => v.ruleId === ruleId);
				const state = report.status === "reviewed" ? (verdict?.verdict ?? "not_applicable") : report.status;
				this.#db.query("INSERT INTO findings VALUES (?,?,?)").run(report.reviewId, ruleId, state);
			}
		})();
	}
	list(workspace: string, limit = 20): RuleReviewReport[] {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Limit must be between 1 and 200");
		return (
			this.#db
				.query("SELECT report FROM reviews WHERE workspace = ? ORDER BY created DESC, id DESC LIMIT ?")
				.all(workspace, limit) as { report: string }[]
		).map(row => JSON.parse(row.report) as RuleReviewReport);
	}
	feedback(
		workspace: string,
		reviewId: string,
		ruleId: string,
		label: ReviewFeedbackLabel,
		options: { resolution?: ReviewResolution; note?: string } = {},
	): void {
		if (
			!["correct", "incorrect", "not-actionable"].includes(label) ||
			(options.resolution !== undefined && !["fixed", "wont-fix", "unresolved"].includes(options.resolution)) ||
			(options.note?.length ?? 0) > 2000
		)
			throw new Error("Invalid feedback label, resolution or note");
		const found = this.#db
			.query(
				"SELECT f.state FROM findings f JOIN reviews r ON r.id=f.review_id WHERE r.workspace=? AND f.review_id=? AND f.rule_id=?",
			)
			.get(workspace, reviewId, ruleId) as { state: string } | null;
		if (!found || !["violation", "no_violation", "insufficient"].includes(found.state))
			throw new Error("No reviewed finding with that identity in this workspace");
		this.#db
			.query("INSERT INTO feedback(review_id,rule_id,label,resolution,note,created) VALUES (?,?,?,?,?,?)")
			.run(reviewId, ruleId, label, options.resolution ?? null, redactDecisionText(options.note ?? ""), Date.now());
	}
	feedbackHistory(workspace: string, reviewId: string, ruleId: string): ReviewFeedback[] {
		const rows = this.#db
			.query(
				"SELECT f.id, f.review_id AS reviewId, f.rule_id AS ruleId, f.label, f.resolution, f.note, f.created AS createdAtMs FROM feedback f JOIN reviews r ON r.id=f.review_id WHERE r.workspace=? AND f.review_id=? AND f.rule_id=? ORDER BY f.id",
			)
			.all(workspace, reviewId, ruleId) as Omit<ReviewFeedback, "source">[];
		return rows.map(row => ({ ...row, source: "explicit-input" }));
	}
	stats(workspace: string): ReviewRuleStats[] {
		return this.#db
			.query(`SELECT v.rule_id AS ruleId,r.rule_digest AS ruleDigest,r.policy AS policyVersion,r.models,
   SUM(v.state IN ('violation','no_violation','insufficient')) AS reviewed,
   SUM(v.state='violation') AS flagged,SUM(v.state='no_violation') AS clean,SUM(v.state='insufficient') AS insufficient,
   SUM(v.state='skipped') AS skipped,SUM(v.state='no_changes') AS noChanges,SUM(v.state='not_applicable') AS notApplicable,
   SUM(COALESCE(f.label='correct',0)) AS correct,SUM(COALESCE(f.label='incorrect',0)) AS incorrect,SUM(COALESCE(f.label='not-actionable',0)) AS notActionable,
   SUM(f.id IS NULL AND v.state IN ('violation','no_violation','insufficient')) AS unlabeled,SUM(COALESCE(f.resolution='fixed',0)) AS fixed
   FROM findings v JOIN reviews r ON r.id=v.review_id
   LEFT JOIN feedback f ON f.id=(SELECT MAX(x.id) FROM feedback x WHERE x.review_id=v.review_id AND x.rule_id=v.rule_id)
   WHERE r.workspace=? GROUP BY v.rule_id,r.rule_digest,r.policy,r.models ORDER BY v.rule_id,r.policy,r.models`)
			.all(workspace) as ReviewRuleStats[];
	}
}
