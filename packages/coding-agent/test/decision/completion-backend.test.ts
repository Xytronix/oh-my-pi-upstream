import { afterEach, describe, expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createCompletionBackend } from "../../src/decision/completion-backend";
import { context, documentedResponse, request } from "./backend-fixtures";
import {
	cfgDecisionManualModel,
	cfgDecisionPrivacyCompletionRecipients,
	cfgDecisionPrivacyMode,
} from "../../src/decision/settings";

const model: Model<Api> = {
	id: "small",
	name: "Small",
	provider: "test",
	api: "openai-responses",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 4096,
} as Model<Api>;
const other = { ...model, id: "override" };
// Only credential/model transport is replaced; schema and answer validation stay real.
const registry = {
	getAvailable: () => [model, other],
	getApiKey: async () => "test-key",
	resolver: () => async () => "test-key",
} as unknown as ModelRegistry;
function answer(argumentsValue: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "response", name: "respond", arguments: argumentsValue }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "toolUse",
		timestamp: Date.now(),
		usage: {
			input: 40,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 48,
			cost: { input: 0.00004, output: 0.000008, cacheRead: 0, cacheWrite: 0, total: 0.000048 },
		},
	};
}
function setup() {
	const settings = Settings.isolated({});
	settings.setModelRole("smol", "test/small");
	return { settings, backend: createCompletionBackend(settings) };
}
const completionAnswers = {
	answers: {
		is_urgent: { type: "noul", noul: 0.92 },
		department: { type: "choice", choice: "technical" },
		bug_severity: { type: "score", score: 1.3 },
	},
};
afterEach(() => vi.restoreAllMocks());

describe("completion decision backend", () => {
	it("uses the configured small model with only respond and parses all three kinds", async () => {
		const { backend } = setup();
		const network = vi.spyOn(ai, "completeSimple").mockResolvedValue(answer(completionAnswers));
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.answer).toMatchObject({
			kind: "choice",
			candidateId: "internal-technical",
			confidenceKind: "self-report",
		});
		expect(result.results.bug_severity.answer).toMatchObject({
			kind: "score",
			score: 1.3,
			levelCount: 3,
			confidenceKind: "self-report",
		});
		expect(result.results.is_urgent.answer).toEqual({ kind: "noul", noul: 0.92, confidenceKind: "none" });
		for (const row of Object.values(result.results))
			expect(row.answer && "confidence" in row.answer ? row.answer.confidence : undefined).toBeUndefined();
		expect(result.provenance.backend).toBe("completion");
		expect(result.provenance.modelVersion).toBe("test/small");
		expect(network.mock.calls[0][0].id).toBe("small");
		expect(network.mock.calls[0][1].tools?.map(tool => tool.name)).toEqual(["respond"]);
		expect(network.mock.calls[0][2]?.toolChoice).toEqual({ type: "tool", name: "respond" });
	});

	it("rejects oversized raw payload before stripping self-reported fields", async () => {
		const { backend } = setup();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			answer({
				answers: {
					...completionAnswers.answers,
					department: { ...completionAnswers.answers.department, confidence: "x".repeat(1024 * 1024) },
				},
			}),
		);
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.abstainReason).toBe("validation-failed");
		expect(result.results.department.answer).toBeUndefined();
		expect(result.error?.code).toBe("response-too-large");
	});

	it("rejects answers that do not satisfy the generated schema", async () => {
		const { backend } = setup();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			answer({ answers: { ...completionAnswers.answers, department: { type: "choice", choice: 7 } } }),
		);
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.abstainReason).toBe("validation-failed");
		expect(result.error?.code).toBe("invalid-schema");
	});

	it("does not turn self-reported confidence into distribution confidence", async () => {
		const { backend } = setup();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(answer({ answers: documentedResponse.answers }));
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.answer).toMatchObject({
			candidateId: "internal-technical",
			confidenceKind: "self-report",
		});
		for (const row of Object.values(result.results))
			expect(row.answer && "confidence" in row.answer ? row.answer.confidence : undefined).toBeUndefined();
	});

	it("honors per-feature model selection", async () => {
		const { backend, settings } = setup();
		cfgDecisionManualModel.set(settings, "test/override");
		const network = vi.spyOn(ai, "completeSimple").mockResolvedValue(answer(completionAnswers));
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(network.mock.calls[0][0].id).toBe("override");
		expect(result.provenance.modelVersion).toBe("test/override");
	});

	it("blocks a disallowed recipient before credential resolution or network", async () => {
		const { backend, settings } = setup();
		cfgDecisionPrivacyCompletionRecipients.set(settings, ["test/override"]);
		const network = vi.spyOn(ai, "completeSimple").mockResolvedValue(answer(completionAnswers));
		const keyLookup = vi.spyOn(registry, "getApiKey");
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.abstainReason).toBe("privacy-blocked");
		expect(network).not.toHaveBeenCalled();
		expect(keyLookup).not.toHaveBeenCalled();
	});

	it("accepts a recipient pattern without broadening to other providers", async () => {
		const { backend, settings } = setup();
		cfgDecisionPrivacyCompletionRecipients.set(settings, ["test/*"]);
		vi.spyOn(ai, "completeSimple").mockResolvedValue(answer(completionAnswers));
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.abstained).toBe(false);
	});

	it("does not construct a new registry when the session has none", async () => {
		const { backend } = setup();
		const result = await backend.evaluate(request(), context());
		expect(result.results.department.abstainReason).toBe("no-credential");
		expect(backend.status().availability).toBe("unavailable");
	});

	it("blocks local-only completion before credential resolution or network", async () => {
		const { backend, settings } = setup();
		cfgDecisionPrivacyMode.set(settings, "local-only");
		const network = vi.spyOn(ai, "completeSimple").mockResolvedValue(answer(completionAnswers));
		const keyLookup = vi.spyOn(registry, "getApiKey");
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.abstainReason).toBe("privacy-blocked");
		expect(result.provenance.attempts).toBe(0);
		expect(network).not.toHaveBeenCalled();
		expect(keyLookup).not.toHaveBeenCalled();
	});

	it("reports paid completion usage per feature even when output validation fails", async () => {
		const { backend } = setup();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(answer({ answers: {} }));
		const result = await backend.evaluate(request(), context({ modelRegistry: registry }));
		expect(result.results.department.abstainReason).toBe("validation-failed");
		expect(result.usage).toMatchObject({ inputTokens: 40, outputTokens: 8, estCostUsd: 0.000048 });
		expect(backend.status().spendByFeatureUsd?.manual).toBe(0.000048);
		expect(backend.status().spendThisSessionUsd).toBe(0.000048);
	});
});
