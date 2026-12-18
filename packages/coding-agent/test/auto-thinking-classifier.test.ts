import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort, type JudgmentRequest, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { classifyDifficulty } from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	AUTO_THINKING,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	parseConfiguredThinkingLevel,
	parseEffort,
	parseThinkingLevel,
	resolveProvisionalAutoLevel,
	resolveTaskEffortLevel,
} from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const sonnet = getBundledModel("anthropic", "claude-sonnet-4-6")!;
const MAX_LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const XHIGH_LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const request = "cut over the storage layer";

function ladder(efforts: Effort[], defaultLevel?: Effort): Model {
	const id = `mock-${efforts.join("-")}`;
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "mock",
		baseUrl: "https://example.com",
		reasoning: true,
		thinking: { mode: "effort", efforts, defaultLevel },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	});
}

/** Devin models report reasoning but expose no `thinking.efforts` (issue #3356). */
const devinModel = {
	id: "glm-5-2",
	name: "GLM-5.2",
	api: "devin-agent",
	provider: "devin",
	baseUrl: "https://server.codeium.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model;

function createRegistry(models: Model[], keys: Record<string, string> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const registry = new ModelRegistry(authStorage, "/nonexistent/auto-thinking-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

/** Native SystemOne judge fixture; answers `answer` and records every judgment request it saw. */
function nativeFixture(targetModel: Model, answer: string, maxEffort: "xhigh" | "max" = "xhigh", withFallback = false) {
	const classifierModel = buildModel({
		id: "effort-native",
		name: "Native effort judge",
		provider: "native-classifier",
		api: "typesafe",
		kind: "judge",
		baseUrl: "https://effort-native.test",
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 4096,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	});
	const fallbackModel = { ...classifierModel, id: "effort-native-backup" };
	const settings = Settings.isolated({
		modelRoles: { judge: `${classifierModel.provider}/${classifierModel.id}` },
		"providers.autoThinkingMaxEffort": maxEffort,
		...(withFallback ? { "retry.fallbackChains": { judge: [`${fallbackModel.provider}/${fallbackModel.id}`] } } : {}),
	});
	const registry = createRegistry(withFallback ? [classifierModel, fallbackModel] : [classifierModel], {
		[classifierModel.provider]: "native-key",
	});
	const requests: Array<JudgmentRequest & { model: string }> = [];
	const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			expect(String(url)).toBe("https://effort-native.test/v1/systemone");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer native-key");
			const body = JSON.parse(String(init?.body)) as JudgmentRequest & { model: string };
			requests.push(body);
			expect([classifierModel.id, ...(withFallback ? [fallbackModel.id] : [])]).toContain(body.model);
			const level = body.questions.level;
			if (level?.type !== "choice") throw new Error("Expected the native effort choice");
			return Response.json({
				model: body.model,
				answers: {
					level: {
						type: "choice",
						choice: answer,
						confidence: 1,
						probabilities: Object.fromEntries(
							Object.keys(level.criteria).map(label => [label, label === answer ? 1 : 0]),
						),
					},
				},
				usage: { input_tokens: 11, output_tokens: 2 },
			});
		}),
	);
	/** The effort labels the n-th native request offered. */
	const offered = (n = 0): string[] => {
		const level = requests[n]?.questions.level;
		if (level?.type !== "choice") throw new Error("Expected the native effort choice");
		return Object.keys(level.criteria);
	};
	return {
		deps: { settings, registry, model: targetModel },
		keyless: { settings, registry: createRegistry([classifierModel]), model: targetModel },
		fetchMock,
		requests,
		offered,
		classifierModel,
		fallbackModel,
	};
}

describe("auto thinking classifier helpers", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("parses thinking selectors without widening provider-facing ones", () => {
		expect(parseConfiguredThinkingLevel(AUTO_THINKING)).toBe(AUTO_THINKING);
		expect(parseConfiguredThinkingLevel(Effort.High)).toBe(Effort.High);
		expect(parseConfiguredThinkingLevel("bogus")).toBeUndefined();
		expect(parseThinkingLevel(AUTO_THINKING)).toBeUndefined();
		expect(parseThinkingLevel(ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
		expect(parseEffort("max")).toBe(Effort.Max);
		expect(parseThinkingLevel("max")).toBe(ThinkingLevel.Max);
		expect(parseConfiguredThinkingLevel("max")).toBe(ThinkingLevel.Max);
		for (const selector of ["toString", "constructor", "__proto__"]) {
			expect(parseEffort(selector)).toBeUndefined();
			expect(parseThinkingLevel(selector)).toBeUndefined();
			expect(parseConfiguredThinkingLevel(selector)).toBeUndefined();
		}
	});

	it("uses the complete effort ladder through the configured native SystemOne judge", async () => {
		const fixture = nativeFixture(ladder(XHIGH_LADDER), "high");
		const completion = vi.spyOn(ai, "completeSimple");

		expect(await classifyDifficulty({ request: "classify this task" }, fixture.deps)).toBe(Effort.High);
		expect(Object.keys(fixture.requests[0]!.questions)).toEqual(["level"]);
		expect(fixture.offered()).toEqual(XHIGH_LADDER);
		expect(completion).not.toHaveBeenCalled();
	});

	it.each([
		["low", Effort.Low],
		["medium", Effort.Medium],
		["high", Effort.High],
		["xhigh", Effort.XHigh],
	] as const)("maps the native %s answer to the target effort", async (answer, expected) => {
		const fixture = nativeFixture(ladder(XHIGH_LADDER), answer);
		expect(await classifyDifficulty({ request: "classify this task" }, fixture.deps)).toBe(expected);
	});

	it("uses shared tiny-message preprocessing before native classification", async () => {
		const fixture = nativeFixture(ladder(XHIGH_LADDER), "high");

		await classifyDifficulty(
			{
				request:
					"\u001b[31minvestigate failure\u001b[0m 54783db3f0f17c74cae81976f0e825a909deb71e\n```\nnoisy code\n```",
			},
			fixture.deps,
		);

		const state = JSON.stringify(fixture.requests[0]?.state);
		expect(state).toContain("investigate failure 54783db");
		expect(state).not.toContain("54783db3f0f17c74cae81976f0e825a909deb71e");
		expect(state).not.toContain("noisy code");
	});

	it("does not fall back to the active model when its only configured native judge fails", async () => {
		const fixture = nativeFixture(ladder(XHIGH_LADDER), "high");
		fixture.fetchMock.mockImplementationOnce(asGlobalFetch(async () => new Response(null, { status: 401 })));
		const completion = vi.spyOn(ai, "completeSimple");

		await expect(classifyDifficulty({ request: "classify this task" }, fixture.deps)).rejects.toThrow();
		expect(fixture.fetchMock).toHaveBeenCalledTimes(1);
		expect(completion).not.toHaveBeenCalled();
	});

	it("classifies a delegated turn from its solution space alone, falling back to the request when blank", async () => {
		const fixture = nativeFixture(ladder(XHIGH_LADDER), "xhigh");

		await classifyDifficulty(
			{ request: "update the retry handler", solutionSpace: " deadlock cause open, no repro " },
			fixture.deps,
		);
		await classifyDifficulty({ request: "update the retry handler", solutionSpace: "   " }, fixture.deps);

		expect(fixture.requests[0]?.state).toEqual({ solution_space: "deadlock cause open, no repro" });
		expect(fixture.requests[1]?.state).toEqual({ request: "update the retry handler" });
	});

	it("reports each configured native fallback attempt in role order", async () => {
		const fixture = nativeFixture(ladder(MAX_LADDER), "high", "xhigh", true);
		fixture.fetchMock.mockImplementationOnce(asGlobalFetch(async () => new Response(null, { status: 401 })));
		const onUsage = vi.fn();
		const completion = vi.spyOn(ai, "completeSimple");

		expect(await classifyDifficulty({ request: "refactor the scheduler" }, { ...fixture.deps, onUsage })).toBe(
			Effort.High,
		);
		expect(fixture.fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual([
			fixture.classifierModel.id,
			fixture.fallbackModel.id,
		]);
		expect(onUsage).toHaveBeenCalledTimes(2);
		expect(onUsage).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ role: "judge", model: fixture.classifierModel.id, stopReason: "error" }),
		);
		expect(onUsage).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				purpose: "auto-thinking",
				role: "judge",
				api: "typesafe",
				provider: fixture.fallbackModel.provider,
				model: fixture.fallbackModel.id,
				usage: expect.objectContaining({ input: 11, output: 2 }),
				stopReason: "stop",
			}),
		);
		expect(onUsage.mock.calls[1]![0].usage.cost.total).toBeGreaterThan(0);
		expect(completion).not.toHaveBeenCalled();
	});

	it.each([
		["an effort the target does not support", [Effort.Medium, Effort.High], "low", "xhigh"],
		// The native question does not offer max under the default ceiling; an unoffered answer
		// cannot snap the target model across that ceiling.
		["max without opt-in", MAX_LADDER, "max", "xhigh"],
		// An echoed label list is not a native choice.
		["an echoed label list", MAX_LADDER, "low, medium, high, xhigh, max", "max"],
	] as const)("abstains on a native answer naming %s", async (_name, efforts, answer, maxEffort) => {
		const fixture = nativeFixture(ladder([...efforts]), answer, maxEffort);
		expect(await classifyDifficulty({ request }, fixture.deps)).toBeUndefined();
		if (efforts.length === 2) expect(fixture.offered()).toEqual(["medium", "high"]);
	});

	it.each([
		["opted-in max", MAX_LADDER, ["low", "medium", "high", "xhigh", "max"]],
		["the sparse ladder's max tier when opted in", [Effort.High, Effort.Max], ["high", "max"]],
		// Only the tiers the sparse ladder supports are offered.
		[
			"a sparse ladder offering only supported choices",
			[Effort.Low, Effort.High, Effort.Max],
			["low", "high", "max"],
		],
		// A single-tier ladder resolves without asking the judge.
		["a max-only ladder when opted in", [Effort.Max], undefined],
	] as const)("resolves %s", async (_name, efforts, offered) => {
		const fixture = nativeFixture(ladder([...efforts]), "max", "max");
		expect(await classifyDifficulty({ request }, fixture.deps)).toBe(Effort.Max);
		if (offered) expect(fixture.offered()).toEqual([...offered]);
		else expect(fixture.fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		// With no tier under the default ceiling, the session keeps its current level.
		["no level on a max-only ladder without opt-in", [Effort.Max], undefined],
		["the only tier under the ceiling", [Effort.High, Effort.Max], Effort.High],
		// The question never offers `minimal`, yet auto must land on the model's only tier.
		["a below-low ladder to its own tier", [Effort.Minimal], Effort.Minimal],
	] as const)("resolves %s without a judge credential or request", async (_name, efforts, expected) => {
		const fixture = nativeFixture(ladder([...efforts]), "low");
		expect(await classifyDifficulty({ request }, fixture.keyless)).toBe(expected);
		expect(fixture.fetchMock).not.toHaveBeenCalled();
	});

	it("resolves provisional levels and clamps auto effort to model support, never below low", () => {
		expect(resolveProvisionalAutoLevel(ladder([Effort.Max]))).toBeUndefined();
		// The provisional level stays below max even when the model defaults to it.
		expect(resolveProvisionalAutoLevel(ladder(MAX_LADDER, Effort.Max))).toBe(Effort.XHigh);
		expect(clampAutoThinkingEffort(sonnet, Effort.XHigh)).toBe(Effort.High);
		expect(clampAutoThinkingEffort(sonnet, Effort.Minimal)).toBe(Effort.Low);
		expect(clampAutoThinkingEffort(ladder(XHIGH_LADDER), Effort.Max)).toBe(Effort.XHigh);
		// `auto` must not invent an effort for devin, or `requireSupportedEffort` throws in stream.ts.
		for (const effort of [Effort.Low, Effort.XHigh, Effort.Max]) {
			expect(clampAutoThinkingEffort(devinModel, effort)).toBeUndefined();
		}
		expect(resolveProvisionalAutoLevel(devinModel)).toBeUndefined();
	});

	it("preserves exact task effort and rejects unsupported, above-ceiling, or legacy coarse efforts", () => {
		const model = ladder(MAX_LADDER);
		expect(resolveTaskEffortLevel(model, Effort.High)).toBe(Effort.High);
		expect(resolveTaskEffortLevel(model, Effort.XHigh)).toBe(Effort.XHigh);
		expect(resolveTaskEffortLevel(model, Effort.Max)).toBe(Effort.Max);
		expect(resolveTaskEffortLevel(undefined, Effort.High)).toBe(Effort.High);
		// Never rounds to a model tier.
		expect(() => resolveTaskEffortLevel(ladder([Effort.Low, Effort.Max]), Effort.High)).toThrow(RangeError);
		expect(() => resolveTaskEffortLevel({ ...model, thinking: undefined }, Effort.High)).toThrow(RangeError);
		expect(() => resolveTaskEffortLevel({ ...model, reasoning: false }, Effort.High)).toThrow(RangeError);
		// Never silently lowers an effort above the ceiling.
		expect(() => resolveTaskEffortLevel(model, Effort.Max, Effort.High)).toThrow(RangeError);
		expect(resolveTaskEffortLevel(model, Effort.High, Effort.High)).toBe(Effort.High);
		for (const effort of ["lo", "med", "hi"]) {
			expect(() => resolveTaskEffortLevel(model, effort as Effort)).toThrow(RangeError);
		}
	});

	it("keeps persistent out of task efforts and automatic or capped levels, even above max on the selector", () => {
		const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
		expect(() => resolveTaskEffortLevel(astra, Effort.Persistent)).toThrow(RangeError);
		expect(resolveTaskEffortLevel(astra, Effort.Max)).toBe(Effort.Max);
		expect(clampAutoThinkingEffort(astra, Effort.Max)).toBe(Effort.Max);
		expect(clampThinkingLevelToCeiling(astra, Effort.Persistent, Effort.Max)).toBe(Effort.Max);
		expect(clampThinkingLevelToCeiling(astra, Effort.Persistent, Effort.High)).toBe(Effort.High);
	});
});
