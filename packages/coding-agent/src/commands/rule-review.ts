import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { ruleReviewHelp } from "../cli/command-help";
import { runRuleReviewCommand, type RuleReviewAction } from "../cli/rule-review-cli";
import type { ReviewFeedbackLabel, ReviewResolution } from "../session/rule-review-store";

export default class RuleReview extends Command {
	static description = ruleReviewHelp.description;
	static args = {
		action: Args.string({
			description: "Validate rule sources, list reports, inspect statistics or record feedback",
			options: ["validate", "list", "stats", "feedback", "history"],
			default: "list",
		}),
	};
	static flags = {
		json: Flags.boolean({ description: "Compact JSON output" }),
		"fix-lines": Flags.boolean({ description: "Apply only unique exact quotation relocations (validate)" }),
		limit: Flags.integer({ description: "Maximum reports to list (1–200)", default: 20 }),
		id: Flags.string({ description: "Review ID" }),
		rule: Flags.string({ description: "Rule ID" }),
		label: Flags.string({
			description: "Explicit feedback label",
			options: ["correct", "incorrect", "not-actionable"],
		}),
		resolution: Flags.string({ description: "Observed disposition", options: ["fixed", "wont-fix", "unresolved"] }),
		note: Flags.string({ description: "Optional feedback note; never sent to a model" }),
	};
	async run(): Promise<void> {
		const { args, flags } = await this.parse(RuleReview);
		const result = await runRuleReviewCommand(args.action as RuleReviewAction, {
			fixLines: flags["fix-lines"],
			limit: flags.limit,
			id: flags.id,
			rule: flags.rule,
			label: flags.label as ReviewFeedbackLabel | undefined,
			resolution: flags.resolution as ReviewResolution | undefined,
			note: flags.note,
		});
		console.log(JSON.stringify(result, null, flags.json ? undefined : 2));
		if (
			!Array.isArray(result) &&
			"status" in result &&
			(result.status === "invalid" || result.status === "needs-update")
		)
			process.exitCode = 1;
	}
}
