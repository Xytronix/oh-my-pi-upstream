import { afterEach, describe, expect, test } from "bun:test";
import { type Api, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	createSerializedRebuilder,
	gatewayRoutableModels,
	gatewayRoutableProviders,
	indexModelsByRequestId,
	resolveGatewayModel,
} from "../../src/cli/auth-gateway-cli";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";

const authStores: AuthStorage[] = [];

/** In-memory auth storage holding API keys for `providers`; closed after each test. */
async function createAuthStorage(...providers: string[]): Promise<AuthStorage> {
	const storage = await AuthStorage.create(":memory:");
	authStores.push(storage);
	for (const provider of providers)
		await storage.credentials.set(provider, { type: "api_key", key: `sk-test-${provider}` });
	return storage;
}

afterEach(() => {
	for (const storage of authStores.splice(0)) storage.close();
});

/** A models.yml routing each provider to the local gateway port, `pi-native` ones through the gateway transport. */
async function writeModelsYml(dir: TempDir, providers: Record<string, boolean>): Promise<string> {
	const lines = ["providers:"];
	for (const provider in providers) {
		lines.push(`  ${provider}:`, "    baseUrl: http://127.0.0.1:18899", "    apiKey: gateway-token");
		if (providers[provider]) lines.push("    transport: pi-native");
	}
	const file = dir.join("models.yml");
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

/** Gateway catalog index over a registry that ignores local config, scoped to credentialed, enabled providers. */
async function gatewayIndex(providers: string[], settingsOverrides: Record<string, unknown> = {}) {
	const storage = await createAuthStorage(...providers);
	const settings = Settings.isolated(settingsOverrides);
	const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
	const routable = gatewayRoutableProviders(storage, settings);
	return { routable, index: indexModelsByRequestId(gatewayRoutableModels(registry), routable) };
}

describe("indexModelsByRequestId (auth-gateway catalog)", () => {
	test("resolves a discovery-only model absent from the bundled catalog", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		// Simulate a model reached via provider discovery but not compiled into
		// the bundle (e.g. a post-release id). registerProvider merges it into
		// getAll() exactly as runtime discovery does.
		registry.registerProvider("anthropic", {
			baseUrl: "https://api.anthropic.com",
			api: "anthropic-messages",
			apiKey: "test-key",
			models: [
				{
					id: "claude-opus-5-repro",
					name: "Claude Opus 5 (repro)",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 8192,
				},
			],
		});
		expect(getBundledModels("anthropic").map(m => m.id)).not.toContain("claude-opus-5-repro");

		const index = indexModelsByRequestId(registry.getAll(), new Set(["anthropic"]));

		// The gateway can now resolve it by qualified id and bare id — was
		// "Unknown model" when the index was built from getBundledModels only.
		expect(resolveGatewayModel("anthropic/claude-opus-5-repro", index)?.id).toBe("claude-opus-5-repro");
		expect(resolveGatewayModel("claude-opus-5-repro", index)?.id).toBe("claude-opus-5-repro");
	});

	test("gateway registry ignores local models.yml credential and routing overrides", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		// anthropic: a plain credential/baseUrl override (a key leak); openai: a pi-native self-routing loop.
		const modelsPath = await writeModelsYml(tempDir, { anthropic: false, openai: true });

		// A normal client registry applies the overrides and installs config API keys into AuthStorage.
		const clientAuthStorage = await createAuthStorage();
		const clientRegistry = new ModelRegistry(clientAuthStorage, modelsPath);
		expect(clientRegistry.find("anthropic", "claude-sonnet-4-5")?.baseUrl).toBe("http://127.0.0.1:18899");
		expect(clientRegistry.getAll().find(model => model.provider === "openai")?.transport).toBe("pi-native");
		expect(await clientAuthStorage.keys.get("anthropic")).toBe("gateway-token");

		// The gateway registry ignores models.yml: bundled routing wins, no config key or self-route survives.
		const gatewayAuthStorage = await createAuthStorage();
		const gatewayRegistry = new ModelRegistry(gatewayAuthStorage, modelsPath, {
			ignoreLocalModelConfig: true,
		});
		const gatewayModel = gatewayRegistry.find("anthropic", "claude-sonnet-4-5");
		const bundledModel = getBundledModels("anthropic").find(model => model.id === "claude-sonnet-4-5");
		if (!gatewayModel || !bundledModel) throw new Error("expected bundled Anthropic model");

		expect(gatewayModel.baseUrl).toBe(bundledModel.baseUrl);
		expect(gatewayModel.transport).toBeUndefined();
		expect(await gatewayAuthStorage.keys.get("anthropic")).not.toBe("gateway-token");
		expect(gatewayRegistry.getAll().find(model => model.provider === "openai")?.transport).toBeUndefined();
		const gatewayIndex = indexModelsByRequestId(gatewayRegistry.getAll(), new Set(["anthropic"]));
		expect(resolveGatewayModel(gatewayModel.id, gatewayIndex)).toBe(gatewayModel);
	});

	test("trusted Bifrost config authenticates independently, stays out of the served index, and cannot shadow native broker routes", async () => {
		using tempDir = TempDir.createSync("@omp-auth-gateway-config-");
		const modelsPath = tempDir.join("models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					anthropic: {
						baseUrl: "https://redirect.invalid",
						apiKey: "untrusted-native-key",
						headers: { Authorization: "Bearer untrusted-native-header" },
						modelOverrides: { "claude-sonnet-4-5": { name: "Untrusted override" } },
					},
					bifrost: {
						baseUrl: "https://trusted.invalid/v1",
						api: "openai-completions",
						apiKey: "trusted-bifrost-key",
						headers: { "X-Private": "!printf trusted-header" },
						models: [
							{ id: "anthropic/claude-sonnet-4-5" },
							{ id: "claude-sonnet-4-5" },
							{ id: "Opera/image", api: "openai-images" },
							{
								id: "native/judge",
								api: "typesafe",
								baseUrl: "https://trusted.invalid/typesafe",
								requestModelId: "native/judge-wire",
								expectedResponseModelId: "jev-concrete-producer",
							},
						],
					},
				},
			}),
		);
		const storage = await createAuthStorage();
		await storage.credentials.set("anthropic", { type: "api_key", key: "broker-native-key" });
		const settings = Settings.isolated();
		const registry = new ModelRegistry(storage, modelsPath, {
			ignoreLocalModelConfig: true,
			allowedLocalConfigProviders: ["bifrost"],
			settings,
		});
		expect(registry.getError()).toBeUndefined();
		expect(storage.credentials.snapshot().credentials.map(entry => entry.provider)).toEqual(["anthropic"]);
		expect(await storage.keys.get("bifrost")).toBe("trusted-bifrost-key");
		expect(await storage.keys.get("anthropic")).toBe("broker-native-key");
		const native = registry.find("anthropic", "claude-sonnet-4-5")!;
		expect(native.baseUrl).toBe(getBundledModels("anthropic").find(model => model.id === native.id)!.baseUrl);
		expect(native.name).not.toBe("Untrusted override");
		expect((await registry.resolveModelHeaders(native)) ?? {}).not.toHaveProperty("Authorization");
		const upstream = registry.find("bifrost", "anthropic/claude-sonnet-4-5")!;
		expect(await registry.resolveModelHeaders(upstream)).toMatchObject({ "X-Private": "trusted-header" });
		const providers = gatewayRoutableProviders(storage, settings, ["bifrost"]);
		expect([...providers].sort()).toEqual(["anthropic"]);
		for (const models of [gatewayRoutableModels(registry), gatewayRoutableModels(registry).reverse()]) {
			// Even named as credentialed, the trusted upstream is never indexed for clients.
			const index = indexModelsByRequestId(models, new Set([...providers, "bifrost"]));
			expect(resolveGatewayModel("anthropic/claude-sonnet-4-5", index)).toBe(native);
			expect(resolveGatewayModel("claude-sonnet-4-5", index)).toBe(native);
			for (const id of [
				"bifrost/anthropic/claude-sonnet-4-5",
				"bifrost/Opera/image",
				"bifrost/native/judge",
				"Opera/image",
				"native/judge",
			]) {
				expect(resolveGatewayModel(id, index)).toBeUndefined();
			}
			expect(index.models.some(model => model.provider === "bifrost")).toBe(false);
		}
		expect(registry.find("bifrost", "native/judge")).toMatchObject({
			api: "typesafe",
			requestModelId: "native/judge-wire",
			expectedResponseModelId: "jev-concrete-producer",
		});
		expect(gatewayRoutableProviders(storage, settings).has("bifrost")).toBe(false);
		expect(
			gatewayRoutableProviders(storage, Settings.isolated({ disabledProviders: ["bifrost"] }), ["bifrost"]).has(
				"bifrost",
			),
		).toBe(false);
		const brokerOnlyStorage = await createAuthStorage();
		const brokerOnly = new ModelRegistry(brokerOnlyStorage, modelsPath, { ignoreLocalModelConfig: true });
		expect(brokerOnly.find("bifrost", "Opera/image")).toBeUndefined();
		expect(brokerOnlyStorage.keys.source("bifrost")?.kind).not.toBe("config");
		await storage.credentials.set("bifrost", { type: "api_key", key: "broker-bifrost-key" });
		expect(gatewayRoutableProviders(storage, settings, ["bifrost"]).has("bifrost")).toBe(false);
		await storage.credentials.set("openai", { type: "api_key", key: "new-broker-key" });
		await registry.refresh("offline");
		expect(registry.getError()).toBeDefined();
		const conflictedIndex = indexModelsByRequestId(
			gatewayRoutableModels(registry),
			gatewayRoutableProviders(storage, settings, ["bifrost"]),
		);
		expect(conflictedIndex.models.some(model => model.provider === "bifrost")).toBe(false);
		expect(conflictedIndex.models.some(model => model.provider === "openai")).toBe(true);
		expect(resolveGatewayModel("anthropic/claude-sonnet-4-5", conflictedIndex)?.baseUrl).toBe(native.baseUrl);
		expect(await storage.keys.get("bifrost")).toBe("broker-bifrost-key");
		expect(await storage.keys.get("anthropic")).toBe("broker-native-key");
		expect(
			() =>
				new ModelRegistry(storage, modelsPath, {
					ignoreLocalModelConfig: true,
					allowedLocalConfigProviders: ["bifrost"],
				}),
		).toThrow();
		await storage.credentials.remove("bifrost");
		await registry.refresh("offline");
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("bifrost", "Opera/image")?.api).toBe("openai-images");
		expect(await storage.keys.get("bifrost")).toBe("trusted-bifrost-key");
	});

	test.each(["anthropic", "openai-codex", "openai", "unreviewed-proxy"])(
		"rejects %s as a trusted config provider instead of redirecting broker credentials",
		async provider => {
			using tempDir = TempDir.createSync("@omp-auth-gateway-config-");
			const storage = await createAuthStorage();
			expect(
				() =>
					new ModelRegistry(storage, tempDir.join("models.yml"), {
						ignoreLocalModelConfig: true,
						allowedLocalConfigProviders: [provider],
					}),
			).toThrow();
		},
	);

	test("does not use a runtime credential for a configured upstream without an explicit config key", async () => {
		using tempDir = TempDir.createSync("@omp-auth-gateway-key-");
		const modelsPath = tempDir.join("models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					bifrost: {
						baseUrl: "https://trusted.invalid/v1",
						api: "openai-completions",
						models: [{ id: "factory/chat" }],
					},
				},
			}),
		);
		const storage = await createAuthStorage();
		storage.keys.setRuntime("bifrost", "unrelated-runtime-key");
		const settings = Settings.isolated();
		const registry = new ModelRegistry(storage, modelsPath, {
			ignoreLocalModelConfig: true,
			allowedLocalConfigProviders: ["bifrost"],
			settings,
		});
		expect(registry.getError()).toBeDefined();
		expect(registry.find("bifrost", "factory/chat")).toBeUndefined();
		const providers = gatewayRoutableProviders(storage, settings, ["bifrost"]);
		expect(providers.has("bifrost")).toBe(false);
		expect(
			resolveGatewayModel(
				"bifrost/factory/chat",
				indexModelsByRequestId(gatewayRoutableModels(registry), providers),
			),
		).toBeUndefined();
		expect(await storage.keys.get("bifrost")).toBe("unrelated-runtime-key");
	});

	test("removes configured and discovered self-routes before catalog export and cache reuse", async () => {
		using tempDir = TempDir.createSync("@omp-auth-gateway-recursion-");
		const modelsPath = tempDir.join("models.yml");
		const configuredSelfIds = [
			"team-gateway/native/config",
			"bifrost/team-gateway/native/config",
			"bifrost/bifrost/team-gateway/config",
		];
		const discoveredSelfIds = ["team-gateway/native/discovered", "bifrost/team-gateway/native/discovered"];
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					bifrost: {
						baseUrl: "https://trusted.invalid/v1",
						api: "openai-completions",
						apiKey: "upstream-key",
						authHeader: true,
						discovery: { type: "openai-models-list", bifrost: true },
						models: [
							...configuredSelfIds.map(id => ({ id })),
							{ id: "innocent-alias", requestModelId: "bifrost/team-gateway/native/alias" },
							{ id: "factory/gpt-safe" },
						],
					},
				},
			}),
		);
		const storage = await createAuthStorage();
		const registry = new ModelRegistry(storage, modelsPath, {
			ignoreLocalModelConfig: true,
			allowedLocalConfigProviders: ["bifrost"],
			settings: Settings.isolated(),
			fetch: async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
				if (url !== "https://trusted.invalid/v1/models?page_size=1000") return new Response(null, { status: 404 });
				if (headers.get("authorization") !== "Bearer upstream-key") {
					return new Response(null, { status: 401 });
				}
				return Response.json({
					data: [...discoveredSelfIds, "factory/new-chat"].map(id => ({ id })),
				});
			},
		});
		await registry.refreshProvider("bifrost", "online");
		const cachedRegistry = new ModelRegistry(await createAuthStorage(), modelsPath, {
			ignoreLocalModelConfig: true,
			allowedLocalConfigProviders: ["bifrost"],
			settings: Settings.isolated(),
		});
		for (const candidate of [registry, cachedRegistry]) {
			const index = indexModelsByRequestId(gatewayRoutableModels(candidate), new Set(["bifrost"]));
			for (const id of [...configuredSelfIds, ...discoveredSelfIds, "innocent-alias"]) {
				expect(candidate.find("bifrost", id)).toBeUndefined();
				expect(index.qualified.has(`bifrost/${id}`)).toBe(false);
			}
			expect(candidate.find("bifrost", "factory/gpt-safe")?.provider).toBe("bifrost");
			expect(candidate.find("bifrost", "factory/new-chat")?.provider).toBe("bifrost");
			expect(index.models).toEqual([]);
		}
		const clientRegistry = new ModelRegistry(await createAuthStorage(), modelsPath);
		expect(clientRegistry.find("bifrost", configuredSelfIds[0]!)?.provider).toBe("bifrost");
		expect(clientRegistry.find("bifrost", "innocent-alias")?.requestModelId).toBe(
			"bifrost/team-gateway/native/alias",
		);
	});

	test("preserves client native routes when a gateway refreshes their shared cache", async () => {
		using tempDir = TempDir.createSync("@omp-auth-gateway-shared-cache-");
		const modelsPath = tempDir.join("models.yml");
		const cacheDbPath = tempDir.join("models.db");
		const nativeIds = [
			"team-gateway/factory-droid/glm-5.3-flash",
			"team-gateway/factory-droid/gpt-5.6-luna",
			"team-gateway/factory-droid/gpt-6-astra",
			"team-gateway/factory-droid/gpt-6-luna",
		];
		const chatId = "factory/gpt-6-luna";
		let offline = false;
		let offlineFetches = 0;
		let serverStopped = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const pathname = new URL(request.url).pathname;
				if (pathname === "/metadata") return Response.json({});
				if (request.method !== "GET" || pathname !== "/v1/models") return new Response(null, { status: 404 });
				if (request.headers.get("authorization") !== "Bearer upstream-key") {
					return new Response(null, { status: 401 });
				}
				return Response.json({ data: [...nativeIds, chatId].map(id => ({ id })) });
			},
		});
		try {
			const baseUrl = new URL("/v1", server.url).toString();
			await Bun.write(
				modelsPath,
				JSON.stringify({
					providers: {
						bifrost: {
							baseUrl,
							api: "openai-completions",
							apiKey: "upstream-key",
							authHeader: true,
							discovery: { type: "openai-models-list", bifrost: true },
							models: [],
						},
					},
				}),
			);
			const fetchLoopback = async (input: Request | URL | string, init?: RequestInit) => {
				if (offline) {
					offlineFetches++;
					throw new Error("Offline shared-cache consumer must not fetch");
				}
				const url = input instanceof Request ? input.url : String(input);
				if (url === "https://models.dev/api.json") return fetch(new URL("/metadata", server.url), init);
				if (url !== `${baseUrl}/models?page_size=1000`)
					throw new Error("Shared-cache fixture permits only loopback discovery");
				return fetch(input, { ...init, redirect: "error" });
			};
			const createRegistry = async (gateway: boolean) =>
				new ModelRegistry(await createAuthStorage(), modelsPath, {
					cacheDbPath,
					settings: Settings.isolated({ "providers.clientVersionChannel": "pinned" }),
					fetch: fetchLoopback,
					...(gateway ? { ignoreLocalModelConfig: true, allowedLocalConfigProviders: ["bifrost"] } : {}),
				});
			const expectClientRoutes = async (registry: ModelRegistry) => {
				for (const id of nativeIds) {
					const model = registry.find("bifrost", id);
					expect(model).toMatchObject({ provider: "bifrost", id, api: "openai-completions", baseUrl });
					expect(new Headers(await registry.resolveModelHeaders(model!)).get("authorization")).toBe(
						"Bearer upstream-key",
					);
				}
				expect(registry.find("bifrost", chatId)).toMatchObject({ provider: "bifrost", api: "openai-completions" });
			};
			const expectNoSelfRoutes = (registry: ModelRegistry) => {
				for (const id of nativeIds) expect(registry.find("bifrost", id)).toBeUndefined();
			};
			const client = await createRegistry(false);
			await client.refreshDiscoverableProviders(["bifrost"], "online");
			await expectClientRoutes(client);

			offline = true;
			const warmClient = await createRegistry(false);
			await warmClient.refreshDiscoverableProviders(["bifrost"], "offline");
			await expectClientRoutes(warmClient);
			const gateway = await createRegistry(true);
			await gateway.refreshDiscoverableProviders(["bifrost"], "offline");
			expectNoSelfRoutes(gateway);

			offline = false;
			await gateway.refreshDiscoverableProviders(["bifrost"], "online");
			expectNoSelfRoutes(gateway);
			expect(gateway.find("bifrost", chatId)).toMatchObject({ provider: "bifrost", api: "openai-completions" });
			offline = true;
			await server.stop(true);
			serverStopped = true;

			const restartedClient = await createRegistry(false);
			await restartedClient.refreshDiscoverableProviders(["bifrost"], "offline");
			await expectClientRoutes(restartedClient);
			const restartedGateway = await createRegistry(true);
			await restartedGateway.refreshDiscoverableProviders(["bifrost"], "offline");
			expectNoSelfRoutes(restartedGateway);
			expect(restartedGateway.find("bifrost", chatId)).toMatchObject({
				provider: "bifrost",
				api: "openai-completions",
			});
			expect(offlineFetches).toBe(0);
		} finally {
			if (!serverStopped) await server.stop(true);
		}
	});

	test("a pi-native provider override lists models only through the gateway", async () => {
		using tempDir = TempDir.createSync("omp-pi-native-discovery-");
		const modelsPath = await writeModelsYml(tempDir, { google: true });
		const requests: string[] = [];
		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, {
			fetch: async input => {
				requests.push(String(input));
				return new Response("{}", { status: 404 });
			},
		});

		await registry.refreshProvider("google", "online");

		// The roster comes from the gateway's catalog route (a provider-shaped listing would leak the token
		// elsewhere); a gateway without the route keeps the bundled roster.
		expect(requests).toEqual(["http://127.0.0.1:18899/v1/pi/models"]);
		expect(registry.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});

	test("a pi-native provider keeps its gateway roster when reloaded from the model cache", async () => {
		using tempDir = TempDir.createSync("omp-pi-native-cache-");
		const modelsPath = await writeModelsYml(tempDir, { google: true });
		const bundled = getBundledModels("google").find(model => model.id === "gemini-2.5-flash");
		if (!bundled) throw new Error("bundled google catalog lacks gemini-2.5-flash");
		const body = JSON.stringify({ models: [toPiNativeModelSpec(bundled)] });
		const fetch = async () => new Response(body, { headers: { "content-type": "application/json" } });

		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, { fetch });
		await registry.refreshProvider("google", "online");
		expect(registry.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");

		// A fresh registry over the populated cache must not filter the gateway roster
		// as an additive models.dev cache and then prune the bundled fallback.
		const reloaded = new ModelRegistry(await createAuthStorage(), modelsPath, { fetch });
		expect(reloaded.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});

	test("scopes the catalog to providers with credentials", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		const all = registry.getAll();
		const anthropicModel = all.find(m => m.provider === "anthropic");
		const foreignModel = all.find(m => m.provider !== "anthropic");
		if (!anthropicModel || !foreignModel) throw new Error("expected mixed-provider bundled catalog");

		const index = indexModelsByRequestId(all, new Set(["anthropic"]));

		expect(resolveGatewayModel(`anthropic/${anthropicModel.id}`, index)).toBeDefined();
		expect(resolveGatewayModel(`${foreignModel.provider}/${foreignModel.id}`, index)).toBeUndefined();
	});

	test("drops providers disabled in settings from the served catalog", async () => {
		const { routable, index } = await gatewayIndex(["anthropic", "openrouter"], {
			disabledProviders: ["openrouter"],
		});

		expect([...routable].sort()).toEqual(["anthropic"]);
		expect(index.models.some(model => model.provider === "openrouter")).toBe(false);
		expect(index.models.some(model => model.provider === "anthropic")).toBe(true);
	});

	test("serves judge-kind models alongside chat and keeps unrouted kinds out", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		const routable = gatewayRoutableModels(registry);
		// `getAll()` alone is chat-only, which is what left `/v1/systemone` with
		// "Unknown model: jev-latest" for a credentialed TypeSafe account.
		expect(registry.getAll().some(model => model.provider === "typesafe")).toBe(false);

		const index = indexModelsByRequestId(routable, new Set(["typesafe", "local"]));

		expect(resolveGatewayModel("typesafe/jev-latest", index)?.api).toBe("typesafe");
		expect(resolveGatewayModel("jev-latest", index)?.provider).toBe("typesafe");
		// Tiny on-device models have no gateway route and are not advertised.
		expect(index.models.some(model => modelKind(model) === "tiny")).toBe(false);
	});
});

describe("resolveGatewayModel", () => {
	test("routes an OpenRouter variant selector the catalog does not list to its base model", async () => {
		const { index } = await gatewayIndex(["openrouter", "anthropic"]);
		const base = index.models.find(model => model.provider === "openrouter" && !model.id.includes(":"));
		const anthropic = index.models.find(model => model.provider === "anthropic");
		if (!base || !anthropic) throw new Error("expected bundled openrouter and anthropic models");

		// Previously "Unknown model: openrouter/<id>:floor" — the suffix must survive to the wire id.
		expect(resolveGatewayModel(`openrouter/${base.id}:floor`, index)).toMatchObject({
			provider: "openrouter",
			id: `${base.id}:floor`,
			api: base.api,
		});
		// Route suffixes are an OpenRouter concept; other providers stay exact-match.
		expect(resolveGatewayModel(`anthropic/${anthropic.id}:floor`, index)).toBeUndefined();
		expect(resolveGatewayModel("openrouter/no-such-vendor/no-such-model:floor", index)).toBeUndefined();
	});

	/** A served chat model, built through the catalog rules like discovery output. */
	function servedModel(provider: string, id: string, api: Api): Model<Api> {
		return buildModel({
			id,
			name: id,
			api,
			provider,
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
	}

	// `cursor`, `snowflake` and `venice` are unranked by the built-in provider order; `anthropic` is native.
	const anthropic = servedModel("anthropic", "claude-x", "anthropic-messages");
	const cursor = servedModel("cursor", "claude-x", "cursor-agent");
	const snowflake = servedModel("snowflake", "claude-x", "anthropic-messages");
	const venice = servedModel("venice", "claude-x", "openai-completions");
	const catalog = [cursor, venice, snowflake, anthropic];
	const credentialed = new Set(catalog.map(model => model.provider));

	test("a bare id resolves to the highest-priority provider whatever order the catalog lists it in", () => {
		// A discovery refresh re-appends a provider's models at the catalog's end; a bare id
		// used to follow that order and land on whichever mirror stayed in front.
		for (const order of [catalog, [...catalog].reverse()]) {
			const index = indexModelsByRequestId(order, credentialed);
			expect(resolveGatewayModel("claude-x", index)).toBe(anthropic);
			// The route's wire never outranks provider priority.
			expect(resolveGatewayModel("claude-x", index, { api: "openai-completions" })).toBe(anthropic);
		}
	});

	test("the configured provider order outranks the built-in one", () => {
		const index = indexModelsByRequestId(catalog, credentialed, ["venice"]);
		expect(resolveGatewayModel("claude-x", index)).toBe(venice);
	});

	test("among equally ranked providers a bare id prefers the route's wire, then provider id", () => {
		const index = indexModelsByRequestId(catalog, credentialed);
		const unranked = { accepts: (model: Model<Api>) => model !== anthropic };
		expect(resolveGatewayModel("claude-x", index, unranked)).toBe(cursor);
		expect(resolveGatewayModel("claude-x", index, { ...unranked, api: "anthropic-messages" })).toBe(snowflake);
		expect(resolveGatewayModel("claude-x", index, { ...unranked, api: "openai-completions" })).toBe(venice);
	});

	test("a refused provider/id never resolves to another provider's bare id spelled the same way", () => {
		const aggregated = servedModel("openrouter", "anthropic/claude-x", "openai-completions");
		const index = indexModelsByRequestId([anthropic, aggregated], new Set(["anthropic", "openrouter"]));
		expect(resolveGatewayModel("anthropic/claude-x", index)).toBe(anthropic);
		expect(
			resolveGatewayModel("anthropic/claude-x", index, { accepts: model => model !== anthropic }),
		).toBeUndefined();
	});

	describe("role selectors", () => {
		const index = indexModelsByRequestId(catalog, credentialed);
		/** Resolve `selector` with `modelRoles.smol` and `retry.fallbackChains.smol` set. */
		function resolveSmol(
			smol: string,
			chain: string[],
			options?: Parameters<typeof resolveGatewayModel>[2],
			selector = "@smol",
		) {
			const settings = Settings.isolated({ modelRoles: { smol }, retry: { fallbackChains: { smol: chain } } });
			return resolveGatewayModel(selector, index, options, settings);
		}

		test("a served primary resolves to its exact provider/id, not the bare id's best provider", () => {
			expect(resolveSmol("venice/claude-x:low", ["snowflake/claude-x"])).toBe(venice);
			expect(resolveSmol("venice/claude-x", [], undefined, "@smol:high")).toBe(venice);
		});

		test("an unserved primary resolves to the first served fallback-chain entry, never the same id elsewhere", () => {
			const fireworks = servedModel("fireworks", "deepseek-v4.1-flash", "openai-completions");
			const openrouter = servedModel("openrouter", "deepseek/deepseek-v4.1-flash", "openai-completions");
			const deepseek = indexModelsByRequestId([fireworks, openrouter], new Set(["fireworks", "openrouter"]));
			const settings = Settings.isolated({
				modelRoles: { smol: "fal-deepseek/deepseek-v4.1-flash:low" },
				retry: {
					fallbackChains: {
						smol: ["fal-deepseek/other-model", "openrouter/deepseek/deepseek-v4.1-flash:low"],
					},
				},
			});
			expect(resolveGatewayModel("@smol", deepseek, undefined, settings)).toBe(openrouter);
		});

		test("a chain entry the route refuses yields to the next", () => {
			expect(resolveSmol("venice/claude-x", ["snowflake/claude-x"], { accepts: model => model !== venice })).toBe(
				snowflake,
			);
		});

		test("a role nothing in its chain serves resolves to nothing", () => {
			expect(resolveSmol("fal-deepseek/claude-x", [])).toBeUndefined();
			expect(resolveSmol("venice/claude-x", [], { accepts: model => model !== venice })).toBeUndefined();
		});

		test("an unknown role resolves to nothing", () => {
			expect(resolveSmol("venice/claude-x", [], undefined, "@no-such-role")).toBeUndefined();
		});
	});
});

describe("createSerializedRebuilder", () => {
	// Deferred `run` gate so tests drive completion without wall-clock timers.
	function makeRun() {
		const calls: boolean[] = [];
		const gates: PromiseWithResolvers<void>[] = [];
		const run = (force: boolean): Promise<void> => {
			calls.push(force);
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			return gate.promise;
		};
		return { calls, gates, run };
	}
	// Flush queued microtasks so a resolved gate lets the serialized loop advance.
	async function flush(): Promise<void> {
		for (let i = 0; i < 8; i++) await Promise.resolve();
	}

	test.each([
		// A credential-triggered forced rebuild mid-flight must run a follow-up pass so the change is not missed.
		[true, [false, true]],
		// A non-forced one coalesces onto the in-flight pass with no redundant follow-up.
		[false, [false]],
	])("a rebuild(force=%p) requested mid-flight yields passes %j", async (force, expected) => {
		const { calls, gates, run } = makeRun();
		const rebuild = createSerializedRebuilder(run);

		const first = rebuild(false);
		rebuild(force);
		expect(calls).toEqual([false]);

		gates[0].resolve();
		await flush();
		expect(calls).toEqual(expected);
		gates[1]?.resolve();
		await first;
		expect(calls).toEqual(expected);
	});
});
