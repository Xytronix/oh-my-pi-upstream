import * as fs from "node:fs";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { stateDigest } from "../decision/cache";
import type { RuleReviewReport } from "../session/rule-review";
import {
	RuleReviewStore,
	ruleReviewDatabasePath,
	type ReviewFeedback,
	type ReviewFeedbackLabel,
	type ReviewResolution,
	type ReviewRuleStats,
} from "../session/rule-review-store";
import {
	validateReviewRubric,
	applyReviewLineRepairs,
	type ReviewRubricValidation,
} from "../session/rule-review-validation";

export type RuleReviewAction = "validate" | "list" | "stats" | "feedback" | "history";
export interface RuleReviewCommandOptions {
	fixLines?: boolean;
	limit?: number;
	id?: string;
	rule?: string;
	label?: ReviewFeedbackLabel;
	resolution?: ReviewResolution;
	note?: string;
}
export type RuleReviewCommandResult =
	| ReviewRubricValidation
	| RuleReviewReport[]
	| ReviewRuleStats[]
	| ReviewFeedback[]
	| { saved: true; reviewId: string; ruleId: string; label: ReviewFeedbackLabel };
export async function runRuleReviewCommand(
	action: RuleReviewAction,
	options: RuleReviewCommandOptions,
	environment: { cwd: string; databasePath: string } = { cwd: process.cwd(), databasePath: ruleReviewDatabasePath() },
): Promise<RuleReviewCommandResult> {
	if (options.fixLines && action !== "validate") throw new Error("--fix-lines is only valid with validate");
	const root = vcs.git(environment.cwd)?.info().repoRoot ?? environment.cwd;
	if (action === "validate") {
		const signal = AbortSignal.timeout(5000);
		const result = await validateReviewRubric(root, signal);
		return options.fixLines && result.status === "needs-update"
			? applyReviewLineRepairs(root, result, signal)
			: result;
	}
	if (!fs.existsSync(environment.databasePath)) {
		if (action === "feedback") throw new Error("No review records exist; feedback requires a recorded finding");
		return [];
	}
	const store = new RuleReviewStore(environment.databasePath, action !== "feedback");
	try {
		const workspace = stateDigest(fs.realpathSync(root));
		if (action === "list") return store.list(workspace, options.limit ?? 20);
		if (action === "stats") return store.stats(workspace);
		if (!options.id || !options.rule) throw new Error("--id and --rule are required");
		if (action === "history") return store.feedbackHistory(workspace, options.id, options.rule);
		if (!options.label) throw new Error("--label is required for feedback");
		store.feedback(workspace, options.id, options.rule, options.label, {
			resolution: options.resolution,
			note: options.note,
		});
		return { saved: true, reviewId: options.id, ruleId: options.rule, label: options.label };
	} finally {
		store.close();
	}
}
