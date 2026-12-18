import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import {
	clampSelectableThinkingLevelForModel,
	clampThinkingLevelForModel,
	getSelectableEfforts,
	getSupportedEfforts,
	requireSelectableEffort,
	requireSupportedEffort,
	withoutUnverifiedThinking,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

function model(overrides: Partial<ModelSpec> = {}) {
	return buildModel({
		id: "opaque-chat",
		name: "Opaque chat",
		api: "openai-completions",
		provider: "manual-loopback",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		reasoningEffortSupport: "unknown",
		compat: { trustExplicitThinkingOnly: true },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 65_536,
		...overrides,
	});
}

describe("unknown effort metadata is selectable, not verified support", () => {
	for (const reasoning of [false, true]) {
		test(`offers every manual tier when reasoning=${reasoning} and tier metadata is unknown`, () => {
			const unknown = model({ reasoning });
			expect(unknown.reasoningEffortSupport).toBe("unknown");
			expect(unknown.thinking).toBeUndefined();
			expect(getSupportedEfforts(unknown)).toEqual([]);
			expect(getSelectableEfforts(unknown)).toEqual(STANDARD_EFFORTS);
			for (const effort of STANDARD_EFFORTS) {
				expect(requireSelectableEffort(unknown, effort)).toBe(effort);
				expect(clampSelectableThinkingLevelForModel(unknown, effort)).toBe(effort);
				expect(clampThinkingLevelForModel(unknown, effort)).toBeUndefined();
				expect(() => requireSupportedEffort(unknown, effort)).toThrow();
			}
			expect(unknown.thinking).toBeUndefined();
		});
	}

	for (const provider of ["meta", "muse-code"] as const) {
		test(`keeps every opt-in tier on unclassified ${provider} models without promoting automatic reasoning`, () => {
			const unknown = model({
				provider,
				api: "openai-responses",
				baseUrl: "https://api.meta.ai/v1",
				reasoningEffortSupport: undefined,
				compat: undefined,
			});
			expect(unknown.thinking).toEqual({ mode: "effort", efforts: STANDARD_EFFORTS, unverified: true });
			expect(getSelectableEfforts(unknown)).toEqual(STANDARD_EFFORTS);
			for (const effort of STANDARD_EFFORTS) {
				expect(requireSelectableEffort(unknown, effort)).toBe(effort);
				expect(clampSelectableThinkingLevelForModel(unknown, effort)).toBe(effort);
			}
			const neutral = withoutUnverifiedThinking(unknown);
			expect(neutral.reasoning).toBe(false);
			expect(neutral.thinking).toBeUndefined();
			expect(buildModel(toModelSpec(unknown)).thinking).toEqual(unknown.thinking);
			// The reference carries no capability to another host: the spec has no reasoning
			// evidence there, so that host derives its own provisional ladder.
			expect(toModelSpec(unknown).reasoning).toBeUndefined();
			expect(buildModel({ ...toModelSpec(unknown), provider: "manual-loopback" }).thinking).toMatchObject({
				unverified: true,
			});
			expect(unknown.thinking?.unverified).toBe(true);
		});
	}

	test("preserves known non-reasoning, explicit empty ladders and authored wire vetoes", () => {
		for (const negative of [
			model({ reasoningEffortSupport: "unsupported", reasoning: false }),
			model({
				reasoning: true,
				reasoningEffortSupport: "unsupported",
				publishedMetadata: { reasoning: { supportedEfforts: [] } },
			}),
			model({ reasoning: true, reasoningEffortSupport: "unsupported", compat: { supportsReasoningEffort: false } }),
		]) {
			expect(getSupportedEfforts(negative)).toEqual([]);
			expect(getSelectableEfforts(negative)).toEqual([]);
			expect(() => requireSelectableEffort(negative, Effort.Max)).toThrow();
		}
		// Even a malformed cached marker cannot override authored controls.
		const malformed = { ...model(), compatConfig: { supportsReasoningEffort: false } };
		expect(getSelectableEfforts(malformed)).toEqual([]);
	});

	test("does not invent controls for fixed-depth or route-only transports", () => {
		const fixed = getBundledModel("xai-oauth", "grok-build");
		if (!fixed) throw new Error("Expected bundled fixed-depth Grok Build");
		expect(getSelectableEfforts(fixed)).toEqual([]);
		for (const api of ["cursor-agent", "devin-agent", "gitlab-duo-agent", "apple-foundation-models"]) {
			expect(getSelectableEfforts(model({ api, reasoning: true }))).toEqual([]);
		}
	});

	test("unknown non-chat, native judge and image rows never gain chat effort controls", () => {
		for (const [kind, api] of [
			["judge", "typesafe"],
			["image", "openai-images"],
			["tiny", "local-inference"],
		] as const) {
			expect(getSelectableEfforts(model({ kind, api, reasoning: true }))).toEqual([]);
		}
	});

	test("verified sparse ladders and legacy absent status retain their established restrictions", () => {
		const verified = model({
			reasoning: true,
			reasoningEffortSupport: "supported",
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
		});
		expect(getSelectableEfforts(verified)).toEqual([Effort.Low, Effort.High]);
		expect(clampSelectableThinkingLevelForModel(verified, Effort.Max)).toBe(Effort.High);
		expect(() => requireSelectableEffort(verified, Effort.Max)).toThrow();
		const legacy = model({ reasoningEffortSupport: undefined, reasoning: false });
		expect(getSelectableEfforts(legacy)).toEqual(getSupportedEfforts(legacy));
	});
});
