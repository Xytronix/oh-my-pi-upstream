import { afterEach, expect, it, vi } from "bun:test";
import { AuthStorage, type Api, type FetchImpl, type Model, NativeJudge, tokenUsage } from "@oh-my-pi/pi-ai";
import { startAuthGateway, type AuthGatewayBootOptions } from "@oh-my-pi/pi-ai/auth-gateway";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "../src/config/model-registry";
import { cfgDisabledProviders } from "../src/config/model-settings";
import { Settings } from "../src/config/settings";
import { cfgJudgmentEnabled, cfgJudgmentPrivacyMode, cfgJudgmentTypesafeModel } from "../src/judgment/settings";
import { createToolDiscoveryRankHandler, TOOL_DISCOVERY_LIMITS } from "../src/judgment/tool-discovery";
import { cfgRetryFallbackChains } from "../src/session/settings";

const stores: AuthStorage[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) store.close();
});

it("enforces rank-only authentication while serving a real native judgment without chat bearer tokens", async () => {
	const { handle, registry, calls } = await handler();
	const server = startAuthGateway({
		storage: registry.authStorage,
		bind: "127.0.0.1:0",
		bearerTokens: [],
		resolveModel: () => undefined,
		handleToolDiscoveryRank: handle,
	} as AuthGatewayBootOptions);
	const url = `${server.url}/internal/judgment/tool-rank`;
	const init = {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(fixturePayload),
	};
	try {
		expect((await fetch(url, init)).status).toBe(401);
		expect(
			(await fetch(url, { ...init, headers: { ...init.headers, authorization: "Bearer wrong-token" } })).status,
		).toBe(401);
		expect(calls).toHaveLength(0);
		const response = await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			route: "rank-primary/proxy/primary",
			model: PRIMARY.expectedResponseModelId,
			confidenceKind: "distribution",
			candidates: [
				{ id: fixturePayload.candidates[0].id, relevance: 0.96 },
				{ id: fixturePayload.candidates[1].id, relevance: 0.1 },
			],
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].body.model).toBe(PRIMARY.requestModelId);
		expect(calls[0].headers.get("authorization")).toBe("Bearer stored-rank-primary");
	} finally {
		await server.close();
	}
});

const PRIMARY: Model<Api> = buildModel({
	id: "proxy/primary",
	requestModelId: "primary-selector",
	expectedResponseModelId: "native-producer-2026.10",
	name: "Primary native judge",
	api: "typesafe",
	provider: "rank-primary",
	baseUrl: "https://primary.example.test",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
	headers: { "x-native-route": "primary" },
});
const BACKUP: Model<Api> = {
	...PRIMARY,
	id: "proxy/backup",
	requestModelId: "backup-selector",
	expectedResponseModelId: "backup-producer-2026.10",
	name: "Backup native judge",
	api: "openrouter-decisions",
	provider: "rank-backup",
	baseUrl: "https://backup.example.test/api/alpha",
	headers: { "x-native-route": "backup" },
};
const WORKERS: Model<Api> = {
	...PRIMARY,
	id: "proxy/worker",
	requestModelId: "@cf/native/worker-selector",
	expectedResponseModelId: "worker-producer-2026.10",
	name: "Workers native judge",
	api: "workers-ai-systemone",
	provider: "rank-workers",
	baseUrl: "https://workers.example.test/accounts/<account>/ai/run",
	headers: { "x-native-route": "workers" },
};
const OPENAI: Model<Api> = {
	...PRIMARY,
	id: "proxy/openai",
	requestModelId: "openai-selector",
	expectedResponseModelId: "openai-producer-2026.10",
	name: "OpenAI native judge",
	api: "openai-decisions",
	provider: "rank-openai",
	baseUrl: "https://openai.example.test/v1",
	headers: { "x-native-route": "openai" },
};
const token = "rank-only-fixture-token-at-least-32-characters";
const fixturePayload = {
	version: 1,
	revision: "catalogue-fixture",
	query: "Read CPU metrics, do not modify anything",
	candidates: [
		{
			id: "servers/Netdata/query.pyi",
			server: "Netdata",
			name: "query",
			description: "Read metrics",
			parameters: ["node", "chart"],
		},
		{
			id: "servers/Deploy/restart.pyi",
			server: "Deploy",
			name: "restart",
			description: "Restart an application",
			parameters: ["uuid"],
		},
	],
};
const fixtureAnswers = {
	candidate0: { type: "noul" as const, noul: 0.96 },
	candidate1: { type: "noul" as const, noul: 0.1 },
	sufficient: { type: "noul" as const, noul: 0.9 },
};
function request(body: unknown = fixturePayload, auth: string | undefined = token, signal?: AbortSignal): Request {
	return new Request("http://local/internal/judgment/tool-rank", {
		method: "POST",
		headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
		body: JSON.stringify(body),
		signal,
	});
}
function nativeBody(model: Model<Api> = PRIMARY) {
	return {
		model: model.expectedResponseModelId ?? model.requestModelId ?? model.id,
		answers: fixtureAnswers,
		usage: { input_tokens: 120, output_tokens: 3 },
	};
}
function nativeResponse(model: Model<Api> = PRIMARY): Response {
	const body = nativeBody(model);
	if (model.api === "workers-ai-systemone") return Response.json({ success: true, errors: [], result: body });
	if (model.api === "openai-decisions")
		return Response.json({
			...body,
			answers: Object.entries(body.answers).map(([name, answer]) => ({
				name,
				type: "predicate",
				probability: answer.noul,
			})),
		});
	return Response.json(body);
}
async function handler(
	options: {
		models?: Model<Api>[];
		settings?: Settings;
		loadSettings?: () => Promise<Settings>;
		fetch?: FetchImpl;
		missingAuth?: string[];
	} = {},
) {
	const models = options.models ?? [PRIMARY];
	const storage = await AuthStorage.create(":memory:");
	stores.push(storage);
	for (const model of models) {
		if (options.missingAuth?.includes(model.provider)) continue;
		const key =
			model.api === "workers-ai-systemone"
				? JSON.stringify({ token: `stored-${model.provider}`, accountId: "rank-account" })
				: `stored-${model.provider}`;
		await storage.credentials.set(model.provider, { type: "api_key", key, source: "login" });
	}
	const registry = new ModelRegistry(storage, "/nonexistent/judgment-discovery-rank-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	const settings =
		options.settings ??
		Settings.isolated({
			modelRoles: { judge: `${models[0].provider}/${models[0].id}` },
			"retry.fallbackChains": { judge: models.slice(1).map(model => `${model.provider}/${model.id}`) },
		});
	const calls: {
		url: string;
		body: Record<string, unknown>;
		headers: Headers;
		signal: AbortSignal | null | undefined;
	}[] = [];
	const handle = createToolDiscoveryRankHandler({
		registry,
		loadSettings: options.loadSettings ?? (async () => settings),
		loadToken: async () => token,
		fetch: async (url, init) => {
			calls.push({
				url: String(url),
				body: JSON.parse(String(init?.body)),
				headers: new Headers(init?.headers),
				signal: init?.signal,
			});
			if (options.fetch) return options.fetch(url, init);
			const model = models.find(model => String(url).startsWith(model.baseUrl.replace("<account>", "rank-account")));
			if (!model) throw new Error(`Unexpected fixture route: ${url}`);
			return nativeResponse(model);
		},
	});
	return { handle, settings, registry, calls };
}

it("requires its own credential and never consumes inference for unauthorized requests", async () => {
	const { handle, calls } = await handler();
	expect((await handle(request(fixturePayload, ""))).status).toBe(401);
	expect((await handle(request(fixturePayload, "wrong"))).status).toBe(401);
	expect(calls).toHaveLength(0);
});
it("uses the judge role's stored login and returns distinct route, wire, expected and actual identities", async () => {
	const { handle, settings, calls } = await handler();
	cfgJudgmentTypesafeModel.set(settings, "jev-unrelated-legacy-pin");
	cfgDisabledProviders.set(settings, ["typesafe"]);
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		version: 1,
		revision: "catalogue-fixture",
		route: "rank-primary/proxy/primary",
		provider: PRIMARY.provider,
		api: PRIMARY.api,
		model: PRIMARY.expectedResponseModelId,
		requestedModel: PRIMARY.requestModelId,
		expectedResponseModel: PRIMARY.expectedResponseModelId,
		confidenceKind: "distribution",
		candidates: [
			{ id: fixturePayload.candidates[0].id, relevance: 0.96 },
			{ id: fixturePayload.candidates[1].id, relevance: 0.1 },
		],
		usage: { inputTokens: 120, outputTokens: 3, estimatedCostUsd: 0 },
	});
	expect(calls).toHaveLength(1);
	expect(calls[0].url).toBe("https://primary.example.test/v1/systemone");
	expect(calls[0].body.model).toBe(PRIMARY.requestModelId);
	expect(calls[0].headers.get("authorization")).toBe("Bearer stored-rank-primary");
	expect(calls[0].headers.get("x-native-route")).toBe("primary");
	expect(JSON.stringify(calls[0].body.state)).not.toContain(fixturePayload.candidates[0].id);
});
it("retains documented alias matching when the selected judge is JEV", async () => {
	const jev: Model<Api> = {
		...PRIMARY,
		id: "jev-latest",
		provider: "typesafe",
		requestModelId: undefined,
		expectedResponseModelId: undefined,
	};
	const { handle } = await handler({
		models: [jev],
		fetch: async () => Response.json({ ...nativeBody(jev), model: "jev-1.13.0" }),
	});
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		route: "typesafe/jev-latest",
		requestedModel: "jev-latest",
		expectedResponseModel: "jev-latest",
		model: "jev-1.13.0",
	});
});
it("honors shared privacy and the master switch before inference", async () => {
	const { handle, settings, calls } = await handler();
	for (const mode of ["no-network", "local-only", "metadata"] as const) {
		cfgJudgmentPrivacyMode.set(settings, mode);
		expect((await handle(request())).status).toBe(403);
	}
	cfgJudgmentPrivacyMode.set(settings, "full-context");
	cfgJudgmentEnabled.set(settings, false);
	expect((await handle(request())).status).toBe(403);
	expect(calls).toHaveLength(0);
});
it("rejects duplicate IDs, oversized queries and excess candidates before inference", async () => {
	const { handle, calls } = await handler();
	for (const body of [
		{ ...fixturePayload, candidates: [fixturePayload.candidates[0], fixturePayload.candidates[0]] },
		{ ...fixturePayload, query: "x".repeat(2049) },
		{
			...fixturePayload,
			candidates: Array.from({ length: 65 }, (_, i) => ({ ...fixturePayload.candidates[0], id: String(i) })),
		},
	])
		expect((await handle(request(body))).status).toBe(400);
	expect(calls).toHaveLength(0);
});
it("keeps the body-size admission bound ahead of native inference", async () => {
	const { handle, calls } = await handler();
	const req = request();
	req.headers.set("content-length", String(TOOL_DISCOVERY_LIMITS.bodyBytes + 1));
	expect((await handle(req)).status).toBe(400);
	expect(calls).toHaveLength(0);
});
it("rejects incomplete, malformed and out-of-range native responses without returning partial rankings", async () => {
	for (const answers of [
		{},
		{ ...fixtureAnswers, sufficient: undefined },
		{ ...fixtureAnswers, candidate1: undefined },
		{ ...fixtureAnswers, candidate0: { type: "score", score: 1 } },
		...[-1, 2, null, "0.5"].map(noul => ({ ...fixtureAnswers, candidate0: { type: "noul", noul } })),
	]) {
		const { handle, calls } = await handler({ fetch: async () => Response.json({ ...nativeBody(), answers }) });
		expect((await handle(request())).status).toBe(502);
		expect(calls).toHaveLength(1);
	}
});
it("keeps zero relevance and sufficiency as complete native probabilities", async () => {
	const { handle } = await handler({
		fetch: async () =>
			Response.json({
				...nativeBody(),
				answers: {
					candidate0: { type: "noul", noul: 0 },
					candidate1: { type: "noul", noul: 0 },
					sufficient: { type: "noul", noul: 0 },
				},
			}),
	});
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		sufficient: 0,
		candidates: fixturePayload.candidates.map(candidate => ({ id: candidate.id, relevance: 0 })),
	});
});
it("advances through ordered cross-protocol failures with each candidate's own transport and credentials", async () => {
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP, WORKERS, OPENAI],
		fetch: async url => {
			if (String(url).startsWith(PRIMARY.baseUrl)) return new Response("unavailable", { status: 503 });
			if (String(url).startsWith(BACKUP.baseUrl))
				return Response.json({
					...nativeBody(BACKUP),
					answers: { ...fixtureAnswers, candidate0: { type: "noul", noul: 2 } },
				});
			if (String(url).startsWith("https://workers.example.test"))
				return Response.json({ success: true, result: { ...nativeBody(WORKERS), model: "unselected-producer" } });
			return nativeResponse(OPENAI);
		},
	});
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		route: "rank-openai/proxy/openai",
		provider: OPENAI.provider,
		api: OPENAI.api,
		requestedModel: OPENAI.requestModelId,
		expectedResponseModel: OPENAI.expectedResponseModelId,
		model: OPENAI.expectedResponseModelId,
	});
	expect(calls.map(call => call.url)).toEqual([
		"https://primary.example.test/v1/systemone",
		"https://backup.example.test/api/alpha/decisions",
		"https://workers.example.test/accounts/rank-account/ai/run/@cf/native/worker-selector",
		"https://openai.example.test/v1/decisions",
	]);
	expect(calls.map(call => call.headers.get("authorization"))).toEqual([
		"Bearer stored-rank-primary",
		"Bearer stored-rank-backup",
		"Bearer stored-rank-workers",
		"Bearer stored-rank-openai",
	]);
	expect(calls.map(call => call.headers.get("x-native-route"))).toEqual(["primary", "backup", "workers", "openai"]);
	expect(calls.map(call => call.body.model)).toEqual([
		PRIMARY.requestModelId,
		BACKUP.requestModelId,
		"worker-selector",
		OPENAI.requestModelId,
	]);
	expect(Array.isArray(calls[3].body.questions)).toBe(true);
});
it.each(["invalid-json", "wrong-model", "missing-model", "incomplete", "out-of-range"])(
	"advances to the native backup after a %s primary response",
	async failure => {
		const { handle, calls } = await handler({
			models: [PRIMARY, BACKUP],
			fetch: async url => {
				if (String(url).startsWith(BACKUP.baseUrl)) return nativeResponse(BACKUP);
				if (failure === "invalid-json")
					return new Response("{", { headers: { "content-type": "application/json" } });
				return Response.json({
					...nativeBody(),
					model:
						failure === "wrong-model"
							? "jev-1.13.0"
							: failure === "missing-model"
								? undefined
								: PRIMARY.expectedResponseModelId,
					answers:
						failure === "incomplete"
							? { candidate0: fixtureAnswers.candidate0 }
							: failure === "out-of-range"
								? { ...fixtureAnswers, sufficient: { type: "noul", noul: -1 } }
								: fixtureAnswers,
				});
			},
		});
		const response = await handle(request());
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			route: "rank-backup/proxy/backup",
			model: BACKUP.expectedResponseModelId,
		});
		expect(calls).toHaveLength(2);
	},
);
it.each([WORKERS, OPENAI])(
	"rejects missing actual producers from $api without fabricating the wire selector",
	async model => {
		const primary = { ...model, expectedResponseModelId: undefined };
		const { handle, calls } = await handler({
			models: [primary, BACKUP],
			fetch: async url => {
				if (String(url).startsWith(BACKUP.baseUrl)) return nativeResponse(BACKUP);
				const response = nativeResponse(primary);
				const body = (await response.json()) as Record<string, unknown>;
				if (primary.api === "workers-ai-systemone") delete (body.result as Record<string, unknown>).model;
				else delete body.model;
				return Response.json(body);
			},
		});
		const response = await handle(request());
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ route: "rank-backup/proxy/backup" });
		expect(calls).toHaveLength(2);
	},
);
it.each([" producer ", "producer\u202e", "producer\u0007", "x".repeat(513), "é".repeat(257), "\ud800"])(
	"skips a native route with an unsafe or oversized declared producer identity",
	async expectedResponseModelId => {
		const primary = { ...PRIMARY, expectedResponseModelId };
		const { handle, calls } = await handler({ models: [primary, BACKUP] });
		const response = await handle(request());
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ route: "rank-backup/proxy/backup" });
		expect(calls.map(call => call.url)).toEqual(["https://backup.example.test/api/alpha/decisions"]);
	},
);
it("advances after an unusable confidence kind instead of returning categorical evidence", async () => {
	vi.spyOn(NativeJudge.prototype, "judge").mockResolvedValueOnce({
		api: PRIMARY.api,
		provider: PRIMARY.provider,
		model: PRIMARY.expectedResponseModelId!,
		requestedModel: PRIMARY.requestModelId,
		answers: fixtureAnswers,
		confidenceKind: "categorical",
		usage: tokenUsage(1, 1),
	});
	const { handle, calls } = await handler({ models: [PRIMARY, BACKUP] });
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ route: "rank-backup/proxy/backup", confidenceKind: "distribution" });
	expect(calls.map(call => call.url)).toEqual(["https://backup.example.test/api/alpha/decisions"]);
});
it("bounds a hanging native primary by judgment.attemptTimeoutMs so a working backup finishes in the window", async () => {
	let primarySignal: AbortSignal | null | undefined;
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP],
		settings: Settings.isolated({
			modelRoles: { judge: `${PRIMARY.provider}/${PRIMARY.id}` },
			"retry.fallbackChains": { judge: [`${BACKUP.provider}/${BACKUP.id}`] },
			"judgment.attemptTimeoutMs": 200,
		}),
		fetch: async (url, init) => {
			if (String(url).startsWith(BACKUP.baseUrl)) return nativeResponse(BACKUP);
			primarySignal = init?.signal;
			return new Promise<Response>(() => {});
		},
	});
	const started = performance.now();
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ route: "rank-backup/proxy/backup" });
	expect(primarySignal?.aborted).toBe(true);
	expect(calls).toHaveLength(2);
	expect(performance.now() - started).toBeLessThan(TOOL_DISCOVERY_LIMITS.timeoutMs);
});
it("lets a primary slower than one second answer when a fallback is configured", async () => {
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP],
		fetch: async url => {
			if (String(url).startsWith(BACKUP.baseUrl)) return nativeResponse(BACKUP);
			// Real delay: the candidate bound is a platform AbortSignal.timeout, which fake timers do not drive.
			await Bun.sleep(1200);
			return nativeResponse(PRIMARY);
		},
	});
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ route: "rank-primary/proxy/primary" });
	expect(calls).toHaveLength(1);
});
it("skips uncredentialed and disabled native candidates without requiring a TypeSafe login", async () => {
	const { handle, settings, calls } = await handler({ models: [PRIMARY, BACKUP], missingAuth: [PRIMARY.provider] });
	expect((await handle(request())).status).toBe(200);
	cfgDisabledProviders.set(settings, [PRIMARY.provider]);
	expect((await handle(request())).status).toBe(200);
	expect(calls.map(call => call.url)).toEqual([
		"https://backup.example.test/api/alpha/decisions",
		"https://backup.example.test/api/alpha/decisions",
	]);
});
it("filters chat and on-device candidates instead of executing prompted discovery judgments", async () => {
	const chat: Model<Api> = { ...PRIMARY, id: "chat", provider: "rank-chat", api: "openai-completions", kind: "chat" };
	const local: Model<Api> = { ...PRIMARY, id: "local", provider: "local", api: "local-inference", kind: "tiny" };
	const { handle, calls } = await handler({ models: [chat, local, BACKUP] });
	const response = await handle(request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ route: "rank-backup/proxy/backup" });
	expect(calls).toHaveLength(1);
	const unavailable = await handler({ models: [chat, local] });
	expect((await unavailable.handle(request())).status).toBe(503);
	expect(unavailable.calls).toHaveLength(0);
});
it("exhausts only the configured native chain when every provider is unavailable", async () => {
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP],
		fetch: async () => new Response("unavailable", { status: 503 }),
	});
	expect((await handle(request())).status).toBe(503);
	expect(calls.map(call => call.url)).toEqual([
		"https://primary.example.test/v1/systemone",
		"https://backup.example.test/api/alpha/decisions",
	]);
});
it("treats caller cancellation as terminal rather than trying a backup", async () => {
	const started = Promise.withResolvers<void>();
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP],
		fetch: async () => {
			started.resolve();
			return new Promise<Response>(() => {});
		},
	});
	const controller = new AbortController();
	const pending = handle(request(fixturePayload, token, controller.signal));
	await started.promise;
	controller.abort(new DOMException("caller stopped", "AbortError"));
	expect((await pending).status).toBe(504);
	expect(calls).toHaveLength(1);
});
it(
	"treats the shared absolute deadline as terminal even when later native backups exist",
	async () => {
		const extra = { ...BACKUP, id: "proxy/third", requestModelId: "third-selector" };
		const fourth = { ...BACKUP, id: "proxy/fourth", requestModelId: "fourth-selector" };
		const { handle, calls } = await handler({
			models: [PRIMARY, BACKUP, extra, fourth],
			fetch: async () => new Promise<Response>(() => {}),
		});
		expect((await handle(request())).status).toBe(504);
		expect(calls.length).toBeLessThanOrEqual(3);
		expect(calls.some(call => call.body.model === fourth.requestModelId)).toBe(false);
	},
	TOOL_DISCOVERY_LIMITS.timeoutMs + 5_000,
);
it.each(["judge-role", "fallback-chain", "disabled-provider", "privacy", "master-switch"])(
	"cancels in-flight ranking on a %s policy change without attempting a backup",
	async change => {
		const started = Promise.withResolvers<void>();
		const { handle, settings, calls } = await handler({
			models: [PRIMARY, BACKUP],
			fetch: async () => {
				started.resolve();
				return new Promise<Response>(() => {});
			},
		});
		const pending = handle(request());
		await started.promise;
		if (change === "judge-role") {
			settings.setModelRole("judge", "rank-backup/proxy/backup");
			expect(settings.getModelRole("judge")).toBe("rank-backup/proxy/backup");
		} else if (change === "fallback-chain") {
			cfgRetryFallbackChains.override(settings, { judge: [] });
			expect(cfgRetryFallbackChains.get(settings).judge).toEqual([]);
		} else if (change === "disabled-provider") cfgDisabledProviders.set(settings, [PRIMARY.provider]);
		else if (change === "privacy") cfgJudgmentPrivacyMode.set(settings, "no-network");
		else cfgJudgmentEnabled.set(settings, false);
		expect((await pending).status).toBe(409);
		expect(calls).toHaveLength(1);
		expect(calls[0].signal?.aborted).toBe(true);
	},
);
it("cancels in-flight ranking when freshly loaded settings replace the judge role chain", async () => {
	let current = Settings.isolated({
		modelRoles: { judge: "rank-primary/proxy/primary" },
		"retry.fallbackChains": { judge: ["rank-backup/proxy/backup"] },
	});
	const started = Promise.withResolvers<void>();
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP],
		loadSettings: async () => current,
		fetch: async () => {
			started.resolve();
			return new Promise<Response>(() => {});
		},
	});
	const pending = handle(request());
	await started.promise;
	current = Settings.isolated({ modelRoles: { judge: "rank-backup/proxy/backup" } });
	expect((await pending).status).toBe(409);
	expect(calls).toHaveLength(1);
});
it("treats a policy read failure during native inference as terminal cancellation", async () => {
	const settings = Settings.isolated({
		modelRoles: { judge: "rank-primary/proxy/primary" },
		"retry.fallbackChains": { judge: ["rank-backup/proxy/backup"] },
	});
	let unavailable = false;
	const started = Promise.withResolvers<void>();
	const { handle, calls } = await handler({
		models: [PRIMARY, BACKUP],
		loadSettings: async () => {
			if (unavailable) throw new Error("policy read unavailable");
			return settings;
		},
		fetch: async () => {
			started.resolve();
			return new Promise<Response>(() => {});
		},
	});
	const pending = handle(request());
	await started.promise;
	unavailable = true;
	expect((await pending).status).toBe(409);
	expect(calls).toHaveLength(1);
});
it("discards completed results when the next policy snapshot changed", async () => {
	const initial = await handler();
	const changed = Settings.isolated({ modelRoles: { judge: "rank-backup/proxy/backup" } });
	let inferred = false;
	const handle = createToolDiscoveryRankHandler({
		registry: initial.registry,
		loadToken: async () => token,
		loadSettings: async () => (inferred ? changed : initial.settings),
		fetch: async () => {
			inferred = true;
			return nativeResponse();
		},
	});
	expect((await handle(request())).status).toBe(409);
});
it("missing service configuration disables the route", async () => {
	const { registry, settings } = await handler();
	const handle = createToolDiscoveryRankHandler({
		registry,
		loadToken: async () => undefined,
		loadSettings: async () => settings,
	});
	expect((await handle(request())).status).toBe(404);
});
it("rejects concurrency overflow and recovers after admitted calls finish", async () => {
	const pending = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let count = 0;
	const { handle } = await handler({
		fetch: async () => {
			if (++count === 2) started.resolve();
			await pending.promise;
			return nativeResponse();
		},
	});
	const first = handle(request());
	const second = handle(request());
	await started.promise;
	expect((await handle(request())).status).toBe(429);
	pending.resolve();
	expect((await first).status).toBe(200);
	expect((await second).status).toBe(200);
	expect((await handle(request())).status).toBe(200);
});
it("enforces the shared inference-admission rate without consuming another request", async () => {
	const { handle, calls } = await handler();
	for (let n = 0; n < 60; n++) expect((await handle(request())).status).toBe(200);
	expect((await handle(request())).status).toBe(429);
	expect(calls).toHaveLength(60);
});
it("uses Unicode character limits consistently with Bifrost query validation", async () => {
	const { handle } = await handler();
	expect((await handle(request({ ...fixturePayload, query: "😀".repeat(1500) }))).status).toBe(200);
});
it("names each candidate in its own relevance question, not only by its list position", async () => {
	const { handle, calls } = await handler();
	expect((await handle(request())).status).toBe(200);
	const labels = fixturePayload.candidates.map(({ server, name }) => `${server}.${name}`);
	for (const [index, label] of labels.entries()) {
		const path = [`candidate${index}`, "instructions"];
		expect(calls[0].body.questions).toHaveProperty(path, expect.stringContaining(label));
		for (const other of labels.filter(item => item !== label))
			expect(calls[0].body.questions).not.toHaveProperty(path, expect.stringContaining(other));
	}
});
