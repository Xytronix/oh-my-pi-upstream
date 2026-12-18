import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOAuthCredentialResolver, resolveApiKeyOnce, streamSimple } from "@oh-my-pi/pi-ai";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { XAI_GROK_BUILD_BASE_URL } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { invalidateAllCommandConfigs, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function nodeScript(script: string): string {
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function stdoutCommand(value: string): string {
	if (process.platform !== "win32") return `!printf %s ${shellQuote(value)}`;
	return `!${nodeScript(`process.stdout.write(${JSON.stringify(value)})`)}`;
}

/** Command printing the current trimmed contents of `tokenFile`; appends "1" to `counterFile` per run when given, fails on "FAIL". */
function tokenCommand(tokenFile: string, counterFile?: string): string {
	if (process.platform !== "win32") {
		const count = counterFile ? `printf 1 >> ${shellQuote(counterFile)}; ` : "";
		return `!IFS= read -r token < ${shellQuote(tokenFile)}; ${count}[ "$token" = FAIL ] && exit 1; printf %s "$token"`;
	}
	const count = counterFile ? `fs.appendFileSync(${JSON.stringify(counterFile)}, "1");` : "";
	return `!${nodeScript(`const fs=require("node:fs");${count}const token=fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8").trim();if(token==="FAIL")process.exit(1);process.stdout.write(token);`)}`;
}

const sse = (chunk: object | string) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`;

/** Fetch recording credential headers; 401s until both bearer and tenant header are refreshed, then streams "ok". */
function refreshGateFetch(seen: Array<{ auth?: string; tenant?: string }>): FetchImpl {
	return async (input, init) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const auth = headers.get("authorization") ?? undefined;
		const tenant = headers.get("x-tenant-token") ?? undefined;
		seen.push({ auth, tenant });
		if (auth !== "Bearer fresh-bearer" || tenant !== "fresh-tenant") {
			return Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status: 401 });
		}
		const choice = (delta: object, finish_reason: string | null) => ({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta, finish_reason }],
		});
		return new Response(
			sse(choice({ role: "assistant", content: "ok" }, null)) + sse(choice({}, "stop")) + sse("[DONE]"),
			{ status: 200, headers: { "Content-Type": "text/event-stream" } },
		);
	};
}

const dynModel = (headers: Record<string, string>) => ({
	id: "dyn-model",
	name: "Dyn",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
	headers,
});

describe("ModelRegistry command-resolved models.yml values", () => {
	test("does not run a command-backed value outside an enterable project", async () => {
		const enterable = spyOn(piUtils, "directoryIsEnterable").mockResolvedValue(false);
		try {
			expect(await resolveConfigValue("!printf %s home-secret")).toBeUndefined();
		} finally {
			enterable.mockRestore();
		}
	});

	let tempDir = "";
	let authStorage: AuthStorage;
	let modelsPath = "";

	function grokBuildModel(api: Api, baseUrl: string): Model<Api> {
		return buildModel({
			id: "grok-4.5",
			name: "Grok 4.5",
			api,
			provider: "xai-grok-build",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		});
	}

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-model-command-values-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		authStorage.close();
		if (!tempDir || !fs.existsSync(tempDir)) return;
		try {
			removeSyncWithRetries(tempDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
		}
	});

	/** Writes `content` to a temp file and returns its path. */
	const file = (name: string, content = "") => {
		const p = path.join(tempDir, name);
		fs.writeFileSync(p, content);
		return p;
	};
	const runs = (counterFile: string) => fs.readFileSync(counterFile, "utf8");

	function registryWith(providers: Record<string, object>): ModelRegistry {
		fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
		return new ModelRegistry(authStorage, modelsPath);
	}

	/** Registry with a `custom-proxy/custom-model` openai-completions provider, plus `extra` provider fields. */
	function proxy(extra: object): { registry: ModelRegistry; model: Model } {
		const registry = registryWith({
			"custom-proxy": {
				baseUrl: "https://custom-proxy.example.com/v1",
				api: "openai-completions",
				models: [{ id: "custom-model", name: "Custom Model" }],
				...extra,
			},
		});
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		return { registry, model };
	}

	/** Tracked command-backed apiKey proxy; returns the token and counter files too. */
	function trackedProxy(initial: string, extra: object = {}) {
		const tokenFile = file("token.txt", initial);
		const counterFile = file("counter.txt");
		return { tokenFile, counterFile, ...proxy({ apiKey: tokenCommand(tokenFile, counterFile), ...extra }) };
	}

	/** Caches stale bearer+tenant, rotates both out of band, and asserts one live stream retries with fresh values. */
	async function expect401RefreshesHeaders(
		registry: ModelRegistry,
		model: Model,
		bearerFile: string,
		tenantFile: string,
	) {
		expect((await registry.resolveModelHeaders(model))?.["x-tenant-token"]).toBe("stale-tenant");
		expect(await registry.getApiKey(model)).toBe("stale-bearer");
		fs.writeFileSync(bearerFile, "fresh-bearer");
		fs.writeFileSync(tenantFile, "fresh-tenant");

		const seen: Array<{ auth?: string; tenant?: string }> = [];
		const handle = streamSimple(
			model,
			{ systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: registry.resolver(model), fetch: refreshGateFetch(seen), maxTokens: 16 },
		);
		for await (const _event of handle) {
			// drain
		}
		expect((await handle.result()).stopReason).not.toBe("error");
		expect(seen).toEqual([
			{ auth: "Bearer stale-bearer", tenant: "stale-tenant" },
			{ auth: "Bearer fresh-bearer", tenant: "fresh-tenant" },
		]);
	}

	test("provider apiKey and headers resolve from command stdout", async () => {
		const registry = registryWith({
			anthropic: {
				baseUrl: "https://anthropic-proxy.example.com/v1",
				apiKey: stdoutCommand("cmd-api-key"),
				authHeader: true,
				headers: { "X-Api-Key": stdoutCommand("cmd-header") },
			},
		});
		expect(registry.hasCommandBackedApiKey("anthropic")).toBe(true);
		expect(registry.hasCommandBackedApiKey("openai")).toBe(false);
		const models = registry.getAll().filter(model => model.provider === "anthropic");

		expect(models.length).toBeGreaterThan(1);
		for (const model of models) {
			const headers = await registry.resolveModelHeaders(model);
			expect(headers?.Authorization).toBe("Bearer cmd-api-key");
			expect(headers?.["X-Api-Key"]).toBe("cmd-header");
		}
		expect(await registry.getApiKey(models[0])).toBe("cmd-api-key");
	});

	test("modelOverrides headers resolve from command stdout", async () => {
		const { registry, model } = proxy({
			apiKey: stdoutCommand("cmd-api-key"),
			authHeader: true,
			modelOverrides: { "custom-model": { headers: { "X-Model-Key": stdoutCommand("cmd-model-header") } } },
		});
		const headers = await registry.resolveModelHeaders(model);
		expect(headers?.["X-Model-Key"]).toBe("cmd-model-header");
		expect(headers?.Authorization).toBe("Bearer cmd-api-key");
	});

	test("runtime API keys win without executing configured credential commands", async () => {
		authStorage.keys.setRuntime("custom-proxy", "runtime-key");
		const { registry, model, counterFile } = trackedProxy("configured-key");

		expect(await registry.getApiKey(model)).toBe("runtime-key");
		expect(await registry.getApiKeyForProvider("custom-proxy")).toBe("runtime-key");
		expect(runs(counterFile)).toBe("");
	});

	test("401 reruns a command-backed API key and updates live auth headers", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("stale-key", { authHeader: true });
		expect(await registry.getApiKey(model)).toBe("stale-key");
		fs.writeFileSync(tokenFile, "fresh-key");

		const attemptedKeys: string[] = [];
		const result = await withAuth(registry.resolver(model), async key => {
			attemptedKeys.push(key);
			if (key === "stale-key") throw Object.assign(new Error("401 authentication_error"), { status: 401 });
			if (key === "fresh-key") return "ok";
			throw new Error(`Unexpected API key: ${key}`);
		});

		expect(result).toBe("ok");
		expect(attemptedKeys).toEqual(["stale-key", "fresh-key"]);
		expect(runs(counterFile)).toBe("11");
		expect((await registry.resolveModelHeaders(model))?.Authorization).toBe("Bearer fresh-key");
	});

	test("failed 401 refresh discards the rejected command-backed key", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("stale-key", { authHeader: true });
		expect(await registry.getApiKey(model)).toBe("stale-key");
		fs.writeFileSync(tokenFile, "FAIL");

		const refreshed = await registry.resolver(model)({
			lastChance: false,
			error: Object.assign(new Error("401 authentication_error"), { status: 401 }),
			previousKey: "stale-key",
		});

		expect(refreshed).toBeUndefined();
		expect(runs(counterFile)).toBe("11");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect((await registry.resolveModelHeaders(model))?.Authorization).toBeUndefined();
	});

	test.each([
		["provider", (tenant: string) => ({ headers: { "x-tenant-token": tenant } })],
		[
			"custom model",
			(tenant: string) => ({
				models: [{ id: "custom-model", name: "Custom Model", headers: { "x-tenant-token": tenant } }],
			}),
		],
		[
			"modelOverrides",
			(tenant: string) => ({ modelOverrides: { "custom-model": { headers: { "x-tenant-token": tenant } } } }),
		],
	])("401 refreshes a command-backed %s header and retries with the fresh value", async (_label, headerConfig) => {
		const bearerFile = file("bearer.txt", "stale-bearer");
		const tenantFile = file("tenant.txt", "stale-tenant");
		const { registry, model } = proxy({
			apiKey: tokenCommand(bearerFile),
			...headerConfig(tokenCommand(tenantFile)),
		});
		await expect401RefreshesHeaders(registry, model, bearerFile, tenantFile);
	});

	test("401 refreshes a fetchDynamicModels command-backed header", async () => {
		const bearerFile = file("bearer.txt", "stale-bearer");
		const tenantFile = file("tenant.txt", "stale-tenant");
		const registry = registryWith({});
		registry.registerProvider("dyn-proxy", {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: tokenCommand(bearerFile),
			authHeader: true,
			fetchDynamicModels: async () => [dynModel({ "x-tenant-token": tokenCommand(tenantFile) })],
		});
		await registry.refreshProvider("dyn-proxy", "online");
		const model = registry.find("dyn-proxy", "dyn-model");
		if (!model) throw new Error("Expected dynamic model");
		await expect401RefreshesHeaders(registry, model, bearerFile, tenantFile);
	});

	test("resolveConfigValue runs a command once for concurrent callers and re-runs only after invalidation", async () => {
		const counterFile = file("counter.txt");
		const tokenFile = file("token.txt", "initial");
		const config = tokenCommand(tokenFile, counterFile);

		expect(await Promise.all([1, 2, 3].map(() => resolveConfigValue(config)))).toEqual([
			"initial",
			"initial",
			"initial",
		]);
		fs.writeFileSync(tokenFile, "rotated");
		expect(await resolveConfigValue(config)).toBe("initial");
		expect(runs(counterFile)).toBe("1");

		invalidateAllCommandConfigs();
		expect(await resolveConfigValue(config)).toBe("rotated");
	});

	test("OAuth-only providers ignore command keys and mint provider-bound resolvers", async () => {
		const counterFile = path.join(tempDir, "oauth-command-counter.txt");
		fs.writeFileSync(counterFile, "0");
		const trackingCommand = `node -e "const fs=require('fs'); fs.writeFileSync('${counterFile.replace(/\\/g, "/")}', '1'); process.stdout.write('forbidden')"`;
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"xai-grok-build": {
						baseUrl: "https://cli-chat-proxy.grok.com/v1",
						api: "openai-responses",
						apiKey: `!${trackingCommand}`,
						models: [{ id: "grok-4.5", name: "Build fixture" }],
					},
				},
			}),
		);
		await authStorage.credentials.set("xai-grok-build", [
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.getAll().find(candidate => candidate.provider === "xai-grok-build");
		expect(model).toBeDefined();
		if (!model) throw new Error("Build model missing");
		expect(registry.hasConfiguredAuth(model)).toBe(true);
		expect(await registry.getApiKey(model)).toBe("oauth-access");
		const resolver = registry.resolver(model, "session");
		expect(isOAuthCredentialResolver(resolver, "xai-grok-build")).toBe(true);
		expect(await resolveApiKeyOnce(resolver)).toBe("oauth-access");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("0");
	});

	test("accepts canonical Build model resolver targets", async () => {
		await authStorage.credentials.set("xai-grok-build", [
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const registry = new ModelRegistry(authStorage, modelsPath);

		const resolver = registry.resolver(grokBuildModel("openai-responses", XAI_GROK_BUILD_BASE_URL), "session");

		expect(isOAuthCredentialResolver(resolver, "xai-grok-build")).toBe(true);
		await expect(resolveApiKeyOnce(resolver)).resolves.toBe("oauth-access");
	});

	test("rejects noncanonical Build base URLs before OAuth resolver creation", async () => {
		await authStorage.credentials.set("xai-grok-build", [
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const createOAuthResolverSpy = spyOn(authStorage, "createOAuthApiKeyResolver");
		const getApiKeySpy = spyOn(authStorage.keys, "get");
		const noncanonicalBaseUrl = "https://custom-build-proxy.example.com/v1";

		expect(() => registry.resolver(grokBuildModel("openai-responses", noncanonicalBaseUrl), "session")).toThrow(
			AIError.ConfigurationError,
		);
		expect(() => registry.resolver("xai-grok-build", { baseUrl: noncanonicalBaseUrl, sessionId: "session" })).toThrow(
			AIError.ConfigurationError,
		);
		expect(createOAuthResolverSpy).not.toHaveBeenCalled();
		expect(getApiKeySpy).not.toHaveBeenCalled();
	});

	test("rejects non-Responses Build models before OAuth resolver creation", async () => {
		await authStorage.credentials.set("xai-grok-build", [
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const createOAuthResolverSpy = spyOn(authStorage, "createOAuthApiKeyResolver");
		const getApiKeySpy = spyOn(authStorage.keys, "get");

		expect(() => registry.resolver(grokBuildModel("openai-completions", XAI_GROK_BUILD_BASE_URL), "session")).toThrow(
			AIError.ConfigurationError,
		);
		expect(createOAuthResolverSpy).not.toHaveBeenCalled();
		expect(getApiKeySpy).not.toHaveBeenCalled();
	});

	test("accepts Build voice runners on api.x.ai with the Build OAuth resolver", async () => {
		await authStorage.credentials.set("xai-grok-build", [
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const registry = new ModelRegistry(authStorage, modelsPath);

		for (const api of ["xai-tts", "xai-stt"] as const) {
			const resolver = registry.resolver(grokBuildModel(api, "https://api.x.ai/v1"), "session");
			expect(isOAuthCredentialResolver(resolver, "xai-grok-build")).toBe(true);
			await expect(resolveApiKeyOnce(resolver)).resolves.toBe("oauth-access");
		}
	});

	test("rejects Build voice runners off api.x.ai and other APIs on api.x.ai", async () => {
		await authStorage.credentials.set("xai-grok-build", [
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const createOAuthResolverSpy = spyOn(authStorage, "createOAuthApiKeyResolver");
		const getApiKeySpy = spyOn(authStorage.keys, "get");

		const rejected: Array<[Api, string]> = [
			["xai-tts", XAI_GROK_BUILD_BASE_URL],
			["xai-stt", XAI_GROK_BUILD_BASE_URL],
			["xai-tts", "https://attacker.example/v1"],
			["xai-stt", "https://api.x.ai/v2"],
			["openai-responses", "https://api.x.ai/v1"],
			["openai-transcriptions", "https://api.x.ai/v1"],
			["openai-images", "https://api.x.ai/v1"],
		];
		for (const [api, baseUrl] of rejected) {
			expect(() => registry.resolver(grokBuildModel(api, baseUrl), "session")).toThrow(AIError.ConfigurationError);
		}
		// A bare provider id carries no API, so the voice origin does not qualify it.
		expect(() =>
			registry.resolver("xai-grok-build", { baseUrl: "https://api.x.ai/v1", sessionId: "session" }),
		).toThrow(AIError.ConfigurationError);
		expect(createOAuthResolverSpy).not.toHaveBeenCalled();
		expect(getApiKeySpy).not.toHaveBeenCalled();
	});

	test("auth:none does not make OAuth-only Build keyless", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"xai-grok-build": {
						baseUrl: "https://cli-chat-proxy.grok.com/v1",
						api: "openai-responses",
						auth: "none",
						discovery: { type: "openai-models-list" },
						models: [{ id: "grok-4.5", name: "Build fixture" }],
					},
					"normal-keyless": {
						baseUrl: "https://normal-keyless.example.com/v1",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
						models: [{ id: "normal-keyless-model", name: "Normal keyless" }],
					},
				},
			}),
		);
		const requestedUrls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			requestedUrls.push(url);
			if (url === "https://normal-keyless.example.com/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "normal-keyless-model" }] }));
			}
			if (url === "https://models.dev/api.json") {
				return new Response(JSON.stringify({}));
			}
			throw new Error(`Unexpected discovery request: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsPath, { fetch: fetchMock });
		const buildModel = registry.getAll().find(model => model.provider === "xai-grok-build");
		const normalKeylessModel = registry.find("normal-keyless", "normal-keyless-model");
		if (!buildModel || !normalKeylessModel) throw new Error("Expected configured models");

		expect(registry.getAvailable()).not.toContainEqual(buildModel);
		expect(registry.hasConfiguredAuth(buildModel)).toBe(false);
		expect(await registry.getApiKey(buildModel)).toBeUndefined();
		await registry.refreshProvider("xai-grok-build");
		expect(registry.getProviderDiscoveryState("xai-grok-build")?.status).toBe("unauthenticated");

		await registry.refreshProvider("normal-keyless");
		expect(requestedUrls).toEqual(["https://normal-keyless.example.com/v1/models", "https://models.dev/api.json"]);
		expect(
			registry
				.getAvailable()
				.some(model => model.provider === "normal-keyless" && model.id === "normal-keyless-model"),
		).toBe(true);
		expect(registry.hasConfiguredAuth(normalKeylessModel)).toBe(true);
		expect(await registry.getApiKey(normalKeylessModel)).toBe(kNoAuth);
	});

	test("refresh('online') re-runs a command-backed API key only when credentials refresh is requested", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("stale-key", { authHeader: true });
		expect(await registry.getApiKey(model)).toBe("stale-key");
		expect(runs(counterFile)).toBe("1");

		fs.writeFileSync(tokenFile, "fresh-key");
		// Background / policy reloads and passive online discovery must not spawn credential helpers.
		await registry.refresh("online-if-uncached");
		await registry.refresh("offline");
		await registry.refresh("online");
		expect(await registry.getApiKey(model)).toBe("stale-key");
		expect(runs(counterFile)).toBe("1");

		// User-facing recovery: `omp models refresh`, TUI F5.
		await registry.refresh("online", { refreshCommandCredentials: true });
		expect(await registry.getApiKey(model)).toBe("fresh-key");
		expect(runs(counterFile)).toBe("11");
		const refreshed = registry.find("custom-proxy", "custom-model");
		expect(refreshed && (await registry.resolveModelHeaders(refreshed))?.Authorization).toBe("Bearer fresh-key");
	});

	test("failed commands back off until refresh('online') retries them", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("FAIL", { authHeader: true });
		// Catalog construction records the command without executing it.
		expect(runs(counterFile)).toBe("");
		expect(await registry.getApiKey(model)).toBeUndefined();

		// Helper is healthy again, but the failure backoff blocks getApiKey until online refresh clears it.
		fs.writeFileSync(tokenFile, "recovered-key");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect(runs(counterFile)).toBe("1");

		await registry.refresh("online", { refreshCommandCredentials: true });
		expect(await registry.getApiKey(model)).toBe("recovered-key");
		expect(runs(counterFile)).toBe("11");
	});

	test("refreshProvider('online') invalidates only that provider's command cache, and only on request", async () => {
		const token = { a: file("token-a.txt", "a-stale"), b: file("token-b.txt", "b-stale") };
		const counter = { a: file("counter-a.txt"), b: file("counter-b.txt") };
		const provider = (id: "a" | "b") => ({
			baseUrl: `https://${id}.example.com/v1`,
			api: "openai-completions",
			apiKey: tokenCommand(token[id], counter[id]),
			models: [{ id: `model-${id}`, name: id }],
		});
		const registry = registryWith({ "proxy-a": provider("a"), "proxy-b": provider("b") });
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-stale");
		expect(await registry.getApiKeyForProvider("proxy-b")).toBe("b-stale");

		fs.writeFileSync(token.a, "a-fresh");
		fs.writeFileSync(token.b, "b-fresh");
		// Hover / auto-refresh: live catalog, same cached credential.
		await registry.refreshProvider("proxy-a", "online");
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-stale");
		expect(runs(counter.a)).toBe("1");

		await registry.refreshProvider("proxy-a", "online", { refreshCommandCredentials: true });
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-fresh");
		expect(await registry.getApiKeyForProvider("proxy-b")).toBe("b-stale");
		expect(runs(counter.a)).toBe("11");
		expect(runs(counter.b)).toBe("1");
	});

	test("refreshProvider('online') re-runs extension-registered command-backed headers", async () => {
		const providerFile = file("provider-header.txt", "stale-provider");
		const modelFile = file("model-header.txt", "stale-model");
		const providerCounter = file("provider-counter.txt");
		const modelCounter = file("model-counter.txt");
		const registry = registryWith({});
		registry.registerProvider("ext-proxy", {
			baseUrl: "https://ext.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			headers: { "x-tenant-token": tokenCommand(providerFile, providerCounter) },
			models: [
				{ ...dynModel({ "x-model-token": tokenCommand(modelFile, modelCounter) }), id: "ext-model", name: "Ext" },
			],
		});
		const headers = async () => {
			const model = registry.find("ext-proxy", "ext-model");
			const resolved = model ? await registry.resolveModelHeaders(model) : undefined;
			return [resolved?.["x-tenant-token"], resolved?.["x-model-token"], runs(providerCounter), runs(modelCounter)];
		};

		expect(await headers()).toEqual(["stale-provider", "stale-model", "1", "1"]);
		fs.writeFileSync(providerFile, "fresh-provider");
		fs.writeFileSync(modelFile, "fresh-model");
		await registry.refreshProvider("ext-proxy", "online", { refreshCommandCredentials: true });
		expect(await headers()).toEqual(["fresh-provider", "fresh-model", "11", "11"]);
	});

	test("refreshProvider re-runs fetchDynamicModels header commands after explicit credential refresh", async () => {
		const headerFile = file("dynamic-header.txt", "stale-dynamic");
		const counterFile = file("dynamic-counter.txt");
		const registry = registryWith({});
		registry.registerProvider("dyn-proxy", {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			fetchDynamicModels: async () => [dynModel({ "x-model-token": tokenCommand(headerFile, counterFile) })],
		});
		const header = async () => {
			const model = registry.find("dyn-proxy", "dyn-model");
			return [model && (await registry.resolveModelHeaders(model))?.["x-model-token"], runs(counterFile)];
		};

		await registry.refreshProvider("dyn-proxy", "online");
		expect(await header()).toEqual(["stale-dynamic", "1"]);
		fs.writeFileSync(headerFile, "fresh-dynamic");
		await registry.refreshProvider("dyn-proxy", "online");
		expect(await header()).toEqual(["stale-dynamic", "1"]);
		await registry.refreshProvider("dyn-proxy", "online", { refreshCommandCredentials: true });
		expect(await header()).toEqual(["fresh-dynamic", "11"]);
	});
});
