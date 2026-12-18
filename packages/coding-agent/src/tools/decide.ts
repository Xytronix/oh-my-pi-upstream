import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import { runEvalDecision, type EvalDecisionResult } from "../decision/eval-bridge";
import type { DecisionBackend } from "../decision/types";
import type { ToolSession } from "./index";
import { renderError } from "./tool-errors";
import { cfgDecisionToolEnabled } from "../decision/settings";

const contentSchema = type("string | unknown[] | null").or({ "[string]": "unknown" });
const criteriaSchema = type({ true: contentSchema, false: contentSchema });
const imageAssetSchema = type({
	"type?": "'image'",
	format: "'png'|'jpg'|'jpeg'",
	data_base64: "string>0",
});
const decideSchema = type({
	question: "string>0",
	options: type("unknown[]").describe("Choice candidates or Score levels; Box requires an empty array."),
	state: "unknown",
	kind: "'choice'|'score'|'noul'|'box'",
	instructions: contentSchema,
	"criteria?": criteriaSchema,
	"levels?": contentSchema.array(),
	"assets?": type({ "[string]": imageAssetSchema }).describe(
		"Image references to base64 PNG/JPG/JPEG assets; experimental.",
	),
	"headers?": type({ "[string]": "string" }).describe(
		"Explicit native request headers, including danger-zone opt-ins.",
	),
	"deadlineMs?": "number>0",
});

export interface DecideToolDetails {
	authority: "advisory";
	applied: [];
	result?: EvalDecisionResult;
	error?: string;
}

export class DecideTool implements AgentTool<typeof decideSchema, DecideToolDetails> {
	readonly name = "decide";
	readonly label = "Decide";
	readonly description =
		"Evaluate one bounded advisory Choice, Score, Noul, or Box question. Selection never confers permission or approval and does not bypass ordinary tool approval.";
	readonly parameters = decideSchema;
	readonly strict = true;
	readonly approval = "read" as const;

	constructor(
		private readonly session: ToolSession,
		private readonly backend?: DecisionBackend,
	) {}

	async execute(
		_toolCallId: string,
		params: typeof decideSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<DecideToolDetails>> {
		try {
			const { question, options, ...config } = params;
			const result = await runEvalDecision(
				{ question, options, config },
				{ session: this.session, signal, backend: this.backend, surface: "tool" },
			);
			const lines = [
				"Authority: advisory",
				"Selection never confers permission or approval.",
				"Applied: []",
				`Reason: ${result.reason}`,
				`Scores: ${JSON.stringify(result)}`,
			];
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { authority: "advisory", applied: [], result },
				...(result.abstained ? { isError: true } : {}),
			};
		} catch (error) {
			const message = renderError(error);
			return {
				content: [
					{
						type: "text",
						text: `Authority: advisory\nSelection never confers permission or approval.\nApplied: []\nError: ${message}`,
					},
				],
				details: { authority: "advisory", applied: [], error: message },
				isError: true,
			};
		}
	}

	static createIf(session: ToolSession): DecideTool | null {
		return cfgDecisionToolEnabled.get(session.settings) === true ? new DecideTool(session) : null;
	}
}
