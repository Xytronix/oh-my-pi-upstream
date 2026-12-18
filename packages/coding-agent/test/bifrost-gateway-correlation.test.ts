import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl, UsageProvider } from "@oh-my-pi/pi-ai";
import { resetVendorCatalogGatewayForTest } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverOllamaModels, discoverOpenAIModelsList } from "@oh-my-pi/pi-coding-agent/config/model-discovery";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake, VERSION } from "@oh-my-pi/pi-utils";

const gatewayBaseUrl = "https://configured-gateway.test/team/bf/v1";
const baseModel: NonNullable<ProviderConfigInput["models"]>[number] = {
	id: "correlation-fixture",
	name: "Correlation fixture",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
};

type HttpCall = { url: string; init: RequestInit | undefined };

function expectMetadataHeaders(call: HttpCall, purpose: "discovery" | "usage") {
	const headers = new Headers(call.init?.headers);
	expect(headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
	expect(headers.get("x-bf-lh-purpose")).toBe(purpose);
	expect(headers.get("x-bf-lh-host")).toBeTruthy();
	expect(headers.get("x-bf-lh-omp-version")).toBe(VERSION);
	for (const name of ["x-bf-session-id", "x-bf-lh-parent-session", "x-bf-lh-project", "x-bf-lh-agent"]) {
		expect(headers.has(name)).toBe(false);
	}
	expect(call.init?.redirect).toBe("error");
}

function expectDirectHeaders(call: HttpCall) {
	const headers = new Headers(call.init?.headers);
	expect(headers.has("x-request-id")).toBe(false);
	expect([...headers.keys()].some(name => name.startsWith("x-bf-"))).toBe(false);
}

describe("configured Bifrost correlation routes", () => {
	let tempDir: string;
	let modelsPath: string;
	let authStorage: AuthStorage;
	let usageCalls: HttpCall[];

	beforeEach(async () => {
		resetSettingsForTest();
		resetVendorCatalogGatewayForTest();
		tempDir = path.join(os.tmpdir(), `omp-gateway-correlation-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		await Bun.write(modelsPath, JSON.stringify({ providers: {} }));
		usageCalls = [];
		const usageFetch: FetchImpl = async (input, init) => {
			usageCalls.push({ url: input instanceof Request ? input.url : String(input), init });
			return Response.json({});
		};
		authStorage = await AuthStorage.create(":memory:", {
			usageProviderResolver: () => undefined,
			usageFetch: usageFetch as typeof fetch,
		});
	});

	afterEach(() => {
		authStorage.close();
		resetSettingsForTest();
		resetVendorCatalogGatewayForTest();
		removeSyncWithRetries(tempDir);
	});

	async function writeProviders(providers: Record<string, unknown>) {
		await Bun.write(modelsPath, JSON.stringify({ providers }));
	}

	function provider(baseUrl: string, extra: Record<string, unknown> = {}) {
		return { baseUrl, api: "openai-completions", auth: "none", models: [baseModel], ...extra };
	}

	test("propagates configured provider, provider-type, model, and override gateway signals", async () => {
		await writeProviders({
			bifrost: provider(`${gatewayBaseUrl}/`),
			alias: provider("https://configured-gateway.test/team/bf/anthropic"),
			flagged: provider("https://flagged.test/v1", { gateway: "bifrost" }),
			typed: provider("https://typed.test/v1", { providerType: "bifrost" }),
			modelFlag: provider("https://model-flag.test/v1", {
				models: [{ ...baseModel, gateway: "bifrost" }],
			}),
			overrideFlag: provider("https://override-flag.test/v1", {
				modelOverrides: { [baseModel.id]: { gateway: "bifrost" } },
			}),
			direct: provider("https://direct.test/v1"),
			sameOriginDirect: provider("https://configured-gateway.test/team/direct/v1"),
			prefixCollision: provider("https://configured-gateway.test/team/bf-other/v1"),
			otherOrigin: provider("https://other.test/team/bf/v1"),
		});
		const registry = new ModelRegistry(authStorage, modelsPath);
		for (const name of ["bifrost", "alias", "flagged", "typed", "modelFlag", "overrideFlag"]) {
			expect(registry.find(name, baseModel.id)?.gateway).toBe("bifrost");
		}
		expect(registry.find("typed", baseModel.id)?.providerType).toBe("bifrost");
		for (const name of ["direct", "sameOriginDirect", "prefixCollision", "otherOrigin"]) {
			expect(registry.find(name, baseModel.id)?.gateway).toBeUndefined();
		}
	});

	test("marks existing aliases and dynamic registrations when a gateway is registered", async () => {
		const registry = new ModelRegistry(authStorage, modelsPath);
		registry.registerProvider("runtime-alias", {
			baseUrl: gatewayBaseUrl,
			api: "openai-completions",
			apiKey: "fixture-key",
			models: [baseModel],
		});
		expect(registry.find("runtime-alias", baseModel.id)?.gateway).toBeUndefined();
		registry.registerProvider("bifrost", {
			baseUrl: gatewayBaseUrl,
			api: "openai-completions",
			apiKey: "fixture-key",
			models: [baseModel],
		});
		expect(registry.find("runtime-alias", baseModel.id)?.gateway).toBe("bifrost");
		for (const [name, baseUrl, gateway] of [
			["dynamic-alias", "https://configured-gateway.test/team/bf/anthropic", undefined],
			["dynamic-flag", "https://dynamic-flag.test/v1", "bifrost"],
			["dynamic-direct", "https://configured-gateway.test/team/direct/v1", undefined],
		] as const) {
			registry.registerProvider(name, {
				baseUrl,
				gateway,
				api: "openai-completions",
				apiKey: "fixture-key",
				fetchDynamicModels: async () => [baseModel],
			});
		}
		await registry.refreshRuntimeProviders("online");
		expect(registry.find("dynamic-alias", baseModel.id)?.gateway).toBe("bifrost");
		expect(registry.find("dynamic-flag", baseModel.id)?.gateway).toBe("bifrost");
		expect(registry.find("dynamic-direct", baseModel.id)?.gateway).toBeUndefined();
		await registry.refresh("offline");
		expect(registry.find("runtime-alias", baseModel.id)?.gateway).toBe("bifrost");
		expect(registry.find("dynamic-alias", baseModel.id)?.gateway).toBe("bifrost");
		expect(registry.find("dynamic-direct", baseModel.id)?.gateway).toBeUndefined();
	});

	test("labels discovered aliases, restores cached signals, and removes them after direct rebasing", async () => {
		const alias = {
			baseUrl: gatewayBaseUrl,
			api: "openai-completions",
			auth: "none",
			discovery: { type: "openai-models-list" },
		};
		const providers = { bifrost: provider(gatewayBaseUrl), discoveredAlias: alias };
		await writeProviders(providers);
		const calls: HttpCall[] = [];
		const discoveryFetch: FetchImpl = async (input, init) => {
			const url = String(input);
			calls.push({ url, init });
			return Response.json(
				url.startsWith(gatewayBaseUrl) ? { data: [{ id: "discovered-correlation-fixture" }] } : {},
			);
		};
		const registry = new ModelRegistry(authStorage, modelsPath, { fetch: discoveryFetch });
		await registry.refreshProvider("discoveredAlias", "online");
		expect(registry.find("discoveredAlias", "discovered-correlation-fixture")?.gateway).toBe("bifrost");
		const listing = calls.find(call => call.url === `${gatewayBaseUrl}/models`);
		expect(listing).toBeDefined();
		expectMetadataHeaders(listing!, "discovery");
		for (const call of calls.filter(call => !call.url.startsWith(gatewayBaseUrl))) expectDirectHeaders(call);
		const restored = new ModelRegistry(authStorage, modelsPath, { fetch: discoveryFetch });
		expect(restored.find("discoveredAlias", "discovered-correlation-fixture")?.gateway).toBe("bifrost");
		await writeProviders({ ...providers, discoveredAlias: { ...alias, baseUrl: "https://direct.test/v1" } });
		const direct = new ModelRegistry(authStorage, modelsPath, { fetch: discoveryFetch });
		expect(direct.find("discoveredAlias", "discovered-correlation-fixture")?.baseUrl).toBe("https://direct.test/v1");
		expect(direct.find("discoveredAlias", "discovered-correlation-fixture")?.gateway).toBeUndefined();
	});

	test("gives each Bifrost discovery page a fresh request id without session metadata", async () => {
		const calls: HttpCall[] = [];
		const models = await discoverOpenAIModelsList(
			{
				provider: "gateway-alias",
				api: "openai-completions",
				baseUrl: gatewayBaseUrl,
				discovery: { type: "openai-models-list", bifrost: true },
			},
			{
				getBearerApiKeyResolver: async () => undefined,
				fetch: async (input, init) => {
					const url = String(input);
					if (!url.startsWith(gatewayBaseUrl)) return Response.json({});
					calls.push({ url, init });
					return Response.json(
						new URL(url).searchParams.has("page_token")
							? { data: [{ id: "second-page" }] }
							: { data: [{ id: "first-page" }], next_page_token: "second" },
					);
				},
			},
		);
		expect(models.map(model => model.gateway)).toEqual(["bifrost", "bifrost"]);
		expect(calls).toHaveLength(2);
		for (const call of calls) expectMetadataHeaders(call, "discovery");
		expect(new Set(calls.map(call => new Headers(call.init?.headers).get("x-request-id"))).size).toBe(2);
	});

	test("generates a fresh gateway id after discovery authentication refresh", async () => {
		const calls: HttpCall[] = [];
		const configuredHeaders = { "x-request-id": "must-not-reuse", "x-opencode-session": "unchanged-affinity" };
		await discoverOpenAIModelsList(
			{
				provider: "retry-alias",
				gateway: "bifrost",
				api: "openai-completions",
				baseUrl: gatewayBaseUrl,
				headers: configuredHeaders,
				discovery: { type: "openai-models-list" },
			},
			{
				getBearerApiKeyResolver: async () => context => (context.error === undefined ? "old-key" : "new-key"),
				fetch: async (input, init) => {
					const url = String(input);
					if (!url.startsWith(gatewayBaseUrl)) return Response.json({});
					calls.push({ url, init });
					return calls.length === 1
						? new Response("expired bearer", { status: 401 })
						: Response.json({ data: [{ id: "retry-fixture" }] });
				},
			},
		);
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expectMetadataHeaders(call, "discovery");
			const headers = new Headers(call.init?.headers);
			expect(headers.get("x-request-id")).not.toBe("must-not-reuse");
			expect(headers.get("x-opencode-session")).toBe("unchanged-affinity");
		}
		expect(new Headers(calls[0].init?.headers).get("authorization")).toBe("Bearer old-key");
		expect(new Headers(calls[1].init?.headers).get("authorization")).toBe("Bearer new-key");
		expect(new Headers(calls[0].init?.headers).get("x-request-id")).not.toBe(
			new Headers(calls[1].init?.headers).get("x-request-id"),
		);
		expect(configuredHeaders["x-request-id"]).toBe("must-not-reuse");
	});

	test.each([false, true])("scopes local-protocol discovery metadata to gateway=%s", async gateway => {
		const calls: HttpCall[] = [];
		const models = await discoverOllamaModels(
			{
				provider: "local-protocol",
				gateway: gateway ? "bifrost" : undefined,
				api: "openai-completions",
				baseUrl: "https://local-protocol.test/v1",
				discovery: { type: "ollama" },
			},
			{
				getBearerApiKeyResolver: async () => undefined,
				fetch: async (input, init) => {
					const url = String(input);
					calls.push({ url, init });
					return Response.json(
						url.endsWith("/api/tags")
							? { models: [{ name: "local-protocol-fixture" }] }
							: { capabilities: ["completion"] },
					);
				},
			},
		);
		expect(models[0]?.gateway).toBe(gateway ? "bifrost" : undefined);
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			if (gateway) expectMetadataHeaders(call, "discovery");
			else expectDirectHeaders(call);
		}
	});

	test("leaves ordinary model discovery unlabelled", async () => {
		const calls: HttpCall[] = [];
		const models = await discoverOpenAIModelsList(
			{
				provider: "direct",
				api: "openai-completions",
				baseUrl: "https://direct.test/v1",
				discovery: { type: "openai-models-list" },
			},
			{
				getBearerApiKeyResolver: async () => undefined,
				fetch: async (input, init) => {
					calls.push({ url: String(input), init });
					return Response.json(String(input).endsWith("/models") ? { data: [{ id: "direct-model" }] } : {});
				},
			},
		);
		expect(models[0]?.gateway).toBeUndefined();
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) expectDirectHeaders(call);
	});

	test.each([false, true])("scopes credential usage probe headers to gateway=%s", async gateway => {
		const baseUrl = gateway ? gatewayBaseUrl : "https://direct.test/v1";
		await writeProviders({ bifrost: provider(gatewayBaseUrl), usageCheck: provider(baseUrl) });
		const registry = new ModelRegistry(authStorage, modelsPath);
		await authStorage.credentials.set("usageCheck", [{ type: "api_key", key: "fixture-key" }]);
		authStorage.usage.setProvider("usageCheck", {
			id: "usageCheck",
			async fetchUsage(params, ctx) {
				await ctx.fetch(`${params.baseUrl}/usage`, { signal: params.signal });
				return { provider: params.provider, fetchedAt: Date.now(), limits: [] };
			},
		});
		const results = await authStorage.health.check({ baseUrlResolver: name => registry.getProviderBaseUrl(name) });
		expect(results.find(result => result.provider === "usageCheck")?.ok).toBe(true);
		expect(usageCalls).toHaveLength(1);
		if (gateway) expectMetadataHeaders(usageCalls[0], "usage");
		else expectDirectHeaders(usageCalls[0]);
	});

	test("labels only gateway-bound usage attempts and preserves existing client headers", async () => {
		await writeProviders({
			bifrost: provider(gatewayBaseUrl),
			usageAlias: provider(gatewayBaseUrl),
			usageDirect: provider("https://direct.test/v1"),
		});
		const registry = new ModelRegistry(authStorage, modelsPath);
		const existingHeaders = { "x-opencode-session": "unchanged-affinity", "user-agent": "unchanged-client" };
		const usageProvider: UsageProvider = {
			id: "usage-fixture",
			async fetchUsage(params, ctx) {
				for (const url of [
					`${params.baseUrl}/usage`,
					`${params.baseUrl}/usage`,
					"https://configured-gateway.test/team/direct/usage",
					"https://elsewhere.test/usage",
				])
					await ctx.fetch(url, { headers: existingHeaders });
				return { provider: params.provider, fetchedAt: Date.now(), limits: [] };
			},
		};
		for (const name of ["usageAlias", "usageDirect"])
			authStorage.usage.setProvider(name, usageProvider, "fixture-key");
		await authStorage.usage.reports({ baseUrlResolver: name => registry.getProviderBaseUrl(name) });
		expect(usageCalls).toHaveLength(8);
		const gatewayCalls = usageCalls.filter(call => call.url.startsWith(gatewayBaseUrl));
		expect(gatewayCalls).toHaveLength(2);
		for (const call of gatewayCalls) expectMetadataHeaders(call, "usage");
		expect(new Set(gatewayCalls.map(call => new Headers(call.init?.headers).get("x-request-id"))).size).toBe(2);
		for (const call of usageCalls.filter(call => !call.url.startsWith(gatewayBaseUrl))) expectDirectHeaders(call);
		for (const call of usageCalls) {
			const headers = new Headers(call.init?.headers);
			expect(headers.get("x-opencode-session")).toBe("unchanged-affinity");
			expect(headers.get("user-agent")).toBe("unchanged-client");
		}
		expect(existingHeaders).toEqual({ "x-opencode-session": "unchanged-affinity", "user-agent": "unchanged-client" });
	});
});
