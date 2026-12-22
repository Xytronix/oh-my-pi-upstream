import { describe, expect, test } from "bun:test";
import {
	type AgentModelPatternResolutionOptions,
	type ModelSelectionTier,
	resolveEffectiveAgentModelSelection,
} from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";

describe("model selection provenance", () => {
	const settings = Settings.isolated({ modelRoles: { default: "provider/default" } });
	const cases: Array<[AgentModelPatternResolutionOptions, ModelSelectionTier, string]> = [
		[
			{ requestModel: "provider/request", settingsOverride: "provider/override" },
			"request-explicit",
			"provider/request",
		],
		[
			{
				requestModel: ["@default", "provider/other"],
				settingsOverride: "provider/override",
				activeModelPattern: "provider/live",
			},
			"request-default-inherit",
			"provider/live",
		],
		[
			{ settingsOverride: "provider/override", agentModel: "provider/definition" },
			"agent-override",
			"provider/override",
		],
		[
			{ agentModel: "provider/definition", activeModelPattern: "provider/live" },
			"agent-frontmatter",
			"provider/definition",
		],
		[{ activeModelPattern: "provider/live" }, "inherit-parent", "provider/live"],
		[{}, "role-default", "provider/default"],
	];
	for (const [options, tier, model] of cases) {
		test(tier, () => {
			const result = resolveEffectiveAgentModelSelection({ ...options, settings });
			expect(result.tier).toBe(tier);
			expect(result.patterns[0]).toBe(model);
			if (tier === "request-default-inherit") expect(result.source).toBeUndefined();
		});
	}

	for (const requestModel of [undefined, "@default", "@default:high"]) {
		test(`no tier when nothing supplies a model (request ${requestModel})`, () => {
			const result = resolveEffectiveAgentModelSelection({ requestModel, settings: Settings.isolated({}) });
			expect(result.patterns).toEqual([]);
			expect(result.tier).toBeUndefined();
		});
	}
});
