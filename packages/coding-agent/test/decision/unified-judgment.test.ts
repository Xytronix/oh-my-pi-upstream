import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, type AssistantMessage, type Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveBackendId } from "../../src/decision/resolve";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createTypesafeBackend } from "../../src/decision/typesafe-backend";
import { resolveJudge } from "../../src/judgment";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { context, documentedResponse, request } from "./backend-fixtures";
import { cfgDisabledProviders } from "../../src/config/model-settings";
import { cfgDecisionBackend, cfgDecisionPrivacyMode } from "../../src/decision/settings";
import {
	cfgJudgmentEnabled,
	cfgJudgmentPrivacyCompletionRecipients,
	cfgJudgmentPrivacyMode,
	cfgJudgmentTypesafeBaseUrl,
	cfgJudgmentTypesafeModel,
} from "../../src/judgment/settings";
import { cfgRetryFallbackChains } from "../../src/session/settings";

const stores: AuthStorage[] = [];
const servers: Bun.Server<undefined>[] = [];
const savedEnv = process.env.TYPESAFE_API_KEY;
afterEach(() => {
	vi.restoreAllMocks();
	for (const s of servers.splice(0)) s.stop(true);
	for (const s of stores.splice(0)) s.close();
	if (savedEnv === undefined) delete process.env.TYPESAFE_API_KEY;
	else process.env.TYPESAFE_API_KEY = savedEnv;
});
async function registry(baseUrl?: string): Promise<ModelRegistry> {
	delete process.env.TYPESAFE_API_KEY;
	const authStorage = await AuthStorage.create(":memory:");
	stores.push(authStorage);
	await authStorage.credentials.set("typesafe", { type: "api_key", key: "stored-login-fixture", source: "login" });
	const models = new ModelRegistry(authStorage, "/nonexistent/unified-judgment-models.yml");
	vi.spyOn(models, "getAvailable").mockReturnValue([
		{ ...getBundledModel("typesafe", "jev-latest")!, ...(baseUrl ? { baseUrl } : {}) },
	]);
	return models;
}
function nativeResponse(model = "jev-1.13.0") {
	return Response.json({
		model,
		answers: { q: { type: "noul", noul: 0.9 } },
		usage: { input_tokens: 2, output_tokens: 1 },
	});
}
const nativeRequest = {
	state: "fixture",
	questions: { q: { type: "noul", instructions: "Is this a fixture?" } },
} as const;

describe("integrated judgment boundary", () => {
	it("uses a stored /login credential without a second configured API key", async () => {
		let header: string | null = null;
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: req => {
				header = req.headers.get("authorization");
				return Response.json(documentedResponse);
			},
		});
		servers.push(server);
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		const result = await createTypesafeBackend(settings).evaluate(
			request(),
			context({ modelRegistry: await registry(server.url.toString()) }),
		);
		expect(String(header)).toBe("Bearer " + "stored-login-fixture");
		expect(result.results.department.answer?.kind).toBe("choice");
	});
	it("journals every billed attempt on a usage-ledger sink", async () => {
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(documentedResponse) });
		servers.push(server);
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		const usages: unknown[] = [];
		const sink = {
			appendCustomEntry: () => "entry",
			appendModelUsage: (usage: unknown) => {
				usages.push(usage);
				return "usage";
			},
			getSessionId: () => "backend-test",
			getLeafId: () => null,
		};
		await createTypesafeBackend(settings).evaluate(
			request(),
			context({ modelRegistry: await registry(server.url.toString()), sink }),
		);
		expect(usages).toHaveLength(1);
		expect(usages[0]).toMatchObject({ purpose: "manual" });
	});
	for (const privacy of ["no-network", "local-only", "metadata"] as const) {
		it(`enforces ${privacy} before a legacy native call or online fallback`, async () => {
			const settings = Settings.isolated({});
			settings.setModelRole("judge", "typesafe/jev-latest");
			cfgDecisionPrivacyMode.set(settings, privacy);
			const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async () => nativeResponse()));
			const models = await registry();
			await expect(
				(async () => resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest))(),
			).rejects.toThrow(/privacy/);
			expect(fetcher).not.toHaveBeenCalled();
		});
	}
});

const textModel = {
	id: "fixture",
	provider: "p",
	api: "openai-responses",
	name: "fixture",
	baseUrl: "https://fixture.invalid",
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 128,
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as Model;
const textReply: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "yes" }],
	api: "openai-responses",
	provider: "p",
	model: "fixture",
	stopReason: "stop",
	timestamp: 0,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

describe("shared judgment settings and provenance", () => {
	it("cannot widen a global privacy restriction through a project overlay", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		cfgJudgmentPrivacyMode.set(settings, "no-network");
		vi.spyOn(settings, "getProjectSettings").mockReturnValue({ judgment: { privacy: { mode: "full-context" } } });
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async () => nativeResponse()));
		const models = await registry();
		await expect(
			resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest),
		).rejects.toThrow(/privacy/);
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("one master switch disables legacy judgments and all decision feature backends", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		cfgDecisionBackend.set(settings, "typesafe");
		cfgJudgmentEnabled.set(settings, false);
		const models = await registry();
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async () => nativeResponse()));
		expect(resolveBackendId(settings, "manual")).toBe("off");
		await expect(
			resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest),
		).rejects.toThrow(/disabled/);
		const result = await createTypesafeBackend(settings).evaluate(request(), context({ modelRegistry: models }));
		expect(result.provenance.attempts).toBe(0);
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("rejects completion-only judge roles before resolving any credential", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "p/fixture");
		cfgJudgmentPrivacyCompletionRecipients.set(settings, ["p/fixture"]);
		const models = await registry();
		const credential = vi.fn(async () => "chat-fixture");
		Object.assign(models, {
			getAvailable: () => [textModel],
			getApiKey: credential,
			resolver: () => async () => "chat-fixture",
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async () => new Response(null, { status: 422 })));
		await expect(
			resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest),
		).rejects.toThrow("judgment: no judge model available");
		expect(credential).not.toHaveBeenCalled();
	});
	it("does not turn an authorized completion into a native judge-role fallback", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		cfgRetryFallbackChains.set(settings, { judge: ["p/fixture"] });
		cfgJudgmentPrivacyCompletionRecipients.set(settings, ["p/fixture"]);
		const models = await registry();
		Object.assign(models, {
			getAvailable: () => [getBundledModel("typesafe", "jev-latest")!, textModel],
			getApiKey: async () => "chat-fixture",
			resolver: () => async () => "chat-fixture",
		});
		const native = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(asGlobalFetch(async () => new Response(null, { status: 422 })));
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(textReply);
		await expect(
			resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest),
		).rejects.toThrow("422");
		expect(complete).not.toHaveBeenCalled();
		expect(native).toHaveBeenCalledTimes(1);
	});

	it("keeps an explicit judge role and catalog endpoint ahead of shared native defaults", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-1.12.0");
		cfgJudgmentTypesafeModel.set(settings, "jev-1.13.0");
		cfgJudgmentTypesafeBaseUrl.set(settings, "https://shared.invalid");
		const models = await registry();
		vi.spyOn(models, "getAvailable").mockReturnValue([
			{
				...getBundledModel("typesafe", "jev-latest")!,
				id: "jev-1.12.0",
				baseUrl: "https://catalog.invalid",
			},
		]);
		let sent: { url: string; model: string } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (url, init) => {
				sent = { url: String(url), model: JSON.parse(String(init?.body)).model };
				return nativeResponse("jev-1.12.0");
			}),
		);
		const result = await resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest);
		expect(sent).toEqual({ url: "https://catalog.invalid/v1/systemone", model: "jev-1.12.0" });
		expect(result.answers.q.noul).toBe(0.9);
	});
});

describe("privacy changes during retries", () => {
	it("cancels a decision operation before a retry under a newly restrictive policy", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		const models = await registry();
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				if (calls === 1) {
					cfgJudgmentPrivacyMode.set(settings, "no-network");
					return new Response(null, { status: 429, headers: { "retry-after-ms": "0" } });
				}
				return Response.json(documentedResponse);
			}),
		);
		const result = await createTypesafeBackend(settings).evaluate(
			request(),
			context({ modelRegistry: models, retries: 1 }),
		);
		expect(calls).toBe(1);
		expect(result.error?.kind).toBe("cancelled");
		expect(result.results.department.answer).toBeUndefined();
	});
	it("cancels legacy evaluation rather than retrying or falling back after privacy changes", async () => {
		const settings = Settings.isolated({});
		settings.setModelRole("judge", "typesafe/jev-latest");
		const models = await registry();
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				if (calls === 1) {
					cfgJudgmentPrivacyMode.set(settings, "no-network");
					return new Response(null, { status: 429, headers: { "retry-after-ms": "0" } });
				}
				return nativeResponse();
			}),
		);
		await expect(
			resolveJudge({ settings, registry: models, purpose: "decision" }).judge(nativeRequest),
		).rejects.toThrow(/policy changed/);
		expect(calls).toBe(1);
	});
});

it("disabling TypeSafe blocks an existing native judge and the decision adapter", async () => {
	const settings = Settings.isolated({});
	settings.setModelRole("judge", "typesafe/jev-latest");
	const models = await registry();
	const judge = resolveJudge({ settings, registry: models, purpose: "decision" });
	cfgDisabledProviders.set(settings, ["typesafe"]);
	const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async () => nativeResponse()));
	await expect(judge.judge(nativeRequest)).rejects.toThrow(/disabled/);
	const result = await createTypesafeBackend(settings).evaluate(request(), context({ modelRegistry: models }));
	expect(result.provenance.attempts).toBe(0);
	expect(fetcher).not.toHaveBeenCalled();
});
it("native TypeSafe calls reject a different model than the requested pin", async () => {
	const judge = new ai.NativeJudge({
		apiKey: "pin-fixture",
		model: "jev-1.12.0",
		maxAttempts: 1,
		fetch: async () => nativeResponse(),
	});
	await expect(judge.judge(nativeRequest)).rejects.toThrow(/model/);
});
