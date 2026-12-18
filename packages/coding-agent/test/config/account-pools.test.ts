import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { resolveApiKeyOnce, type ApiKeyResolution } from "@oh-my-pi/pi-ai/auth-retry";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { XAI_GROK_BUILD_BASE_URL } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { SessionAccountPoolScope, validateAgentAccountPools } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { createApiKeyResolver } from "@oh-my-pi/pi-coding-agent/config/api-key-resolver";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTaskAgentAccountPools } from "@oh-my-pi/pi-coding-agent/task/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("task.agentAccountPools", () => {
	it("keeps an empty provider list as a deny-all pool and lets null clear an agent", () => {
		expect(validateAgentAccountPools(null)).toEqual({});
		const reviewer = { anthropic: ["email:a@example.com|org:org-a"], "openai-codex": [] };
		expect(validateAgentAccountPools({ reviewer, cleared: null })).toEqual({ reviewer });
	});

	it.each<[unknown, string]>([
		["reviewer", ""],
		[[], ""],
		[{ reviewer: ["email:a@example.com"] }, ".reviewer"],
		[{ reviewer: { anthropic: "email:a@example.com" } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: null } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: [""] } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: [" email:a@example.com"] } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: [42] } }, ".reviewer.anthropic"],
	])("rejects malformed pool %j instead of widening the agent to all accounts", (value, at) => {
		expect(() => validateAgentAccountPools(value)).toThrow(`Invalid task.agentAccountPools${at}:`);
	});

	it("fails settings load on a malformed pool", async () => {
		const overrides = { "task.agentAccountPools": { reviewer: { anthropic: "email:a@example.com" } } };
		await expect(Settings.loadIsolated({ inMemory: true, overrides })).rejects.toThrow(
			"Invalid task.agentAccountPools.reviewer.anthropic:",
		);
	});

	it("keeps an agent named __proto__ restricted across settings layers", async () => {
		// YAML parses `__proto__` as an own key; layer merging and validation must keep it one.
		const tempDir = TempDir.createSync("pi-account-pools-");
		try {
			const overlay = tempDir.join("overlay.yml");
			await Bun.write(overlay, "task:\n  agentAccountPools:\n    __proto__:\n      anthropic: []\n");
			const settings = await Settings.loadIsolated({
				inMemory: true,
				configFiles: [overlay],
				overrides: { "task.agentAccountPools": { reviewer: { anthropic: [] } } },
			});
			const pools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(settings));
			expect(Object.getOwnPropertyDescriptor(pools, "__proto__")?.value).toEqual({ anthropic: [] });
			expect(pools.reviewer).toEqual({ anthropic: [] });
		} finally {
			tempDir.removeSync();
		}
	});
});

describe("pooled OAuth-only provider dispatch", () => {
	const provider = "xai-grok-build";
	const model = buildModel({
		provider,
		id: "grok-4.5",
		name: "Grok 4.5",
		api: "openai-responses",
		baseUrl: XAI_GROK_BUILD_BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 500_000,
		maxTokens: 8192,
	});
	const message = {
		type: "message",
		id: "msg_pooled",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "permitted", annotations: [] }],
	};
	const responseEvents = [
		{ type: "response.created", response: { id: "resp_pooled" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			item_id: message.id,
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{
			type: "response.output_text.delta",
			item_id: message.id,
			output_index: 0,
			content_index: 0,
			delta: "permitted",
		},
		{ type: "response.output_item.done", output_index: 0, item: message },
		{
			type: "response.completed",
			response: {
				id: "resp_pooled",
				status: "completed",
				output: [message],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	];
	const sse = `${responseEvents.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("dispatches with the leased account and preserves resolved credential callbacks for both overloads", async () => {
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		const temp = TempDir.createSync("@pi-pooled-build-");
		const scope = new SessionAccountPoolScope(storage, { [provider]: ["account:allowed"] }, "child");
		try {
			await storage.credentials.set(provider, [
				{
					type: "oauth",
					access: "excluded-access",
					refresh: "excluded-refresh",
					expires: Date.now() + 3_600_000,
					accountId: "excluded",
				},
				{
					type: "oauth",
					access: "allowed-access",
					refresh: "allowed-refresh",
					expires: Date.now() + 3_600_000,
					accountId: "allowed",
				},
				{ type: "api_key", key: "stored-forbidden" },
			]);
			storage.keys.setRuntime(provider, "runtime-forbidden");
			const scoped = scope.registry(new ModelRegistry(storage, temp.join("models.yml")));
			const attempted: Array<string | null> = [];
			const fetchFn: typeof fetch = Object.assign(
				async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					attempted.push(
						new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(
							"authorization",
						),
					);
					return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
				},
				{ preconnect: vi.fn() },
			);
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchFn);
			const resolver = scoped.resolver(model, "nested-turn");
			let snapshot: ApiKeyResolution;
			expect(
				await resolveApiKeyOnce(resolver, undefined, resolved => {
					snapshot = resolved;
				}),
			).toBe("allowed-access");
			const allowed = storage.oauth.accounts(provider).find(account => account.accountId === "allowed");
			expect(allowed).toBeDefined();
			expect(snapshot!).toMatchObject({ apiKey: "allowed-access", credentialId: allowed!.credentialId });
			const context = { systemPrompt: [], messages: [{ role: "user" as const, content: "work", timestamp: 1 }] };
			const first = await streamSimple(model, context, { apiKey: resolver }).result();
			const second = await streamSimple(model, context, {
				apiKey: scoped.resolver(provider, { sessionId: "side-request", baseUrl: model.baseUrl, modelId: model.id }),
			}).result();
			expect(first.stopReason).toBe("stop");
			expect(second.stopReason).toBe("stop");
			expect(first.credentialId).toBe(allowed!.credentialId);
			expect(second.credentialId).toBe(allowed!.credentialId);
			expect(attempted).toEqual(["Bearer allowed-access", "Bearer allowed-access"]);
			expect(storage.sessions.pin(provider, "nested-turn", storage.oauth.accounts(provider)[0]!.credentialId)).toBe(
				false,
			);
		} finally {
			scope.release();
			store.close();
			temp.removeSync();
		}
	});

	it("keeps deny-all pools and noncanonical model/provider targets closed before dispatch", async () => {
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		const temp = TempDir.createSync("@pi-pooled-build-deny-");
		const scope = new SessionAccountPoolScope(storage, { [provider]: [] }, "child");
		try {
			await storage.credentials.set(provider, [
				{
					type: "oauth",
					access: "excluded",
					refresh: "refresh",
					expires: Date.now() + 3_600_000,
					accountId: "excluded",
				},
			]);
			const scoped = scope.registry(new ModelRegistry(storage, temp.join("models.yml")));
			let dispatches = 0;
			const fetchFn: typeof fetch = Object.assign(
				async () => {
					dispatches++;
					throw new Error("unexpected dispatch");
				},
				{ preconnect: vi.fn() },
			);
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchFn);
			await expect(
				streamSimple(model, { messages: [] }, { apiKey: scoped.resolver(model) }).result(),
			).rejects.toThrow(/restricted|OAuth/i);
			expect(() => scoped.resolver({ ...model, baseUrl: "https://other.invalid/v1" })).toThrow(
				/openai-responses API on https:\/\/cli-chat-proxy\.grok\.com\/v1/,
			);
			expect(() => scoped.resolver({ ...model, api: "openai-completions" })).toThrow(/openai-responses/);
			expect(() => scoped.resolver(provider, { baseUrl: "https://other.invalid/v1" })).toThrow(/canonical/);
			expect(dispatches).toBe(0);
		} finally {
			scope.release();
			store.close();
			temp.removeSync();
		}
	});
});

describe("provider credential cancellation", () => {
	it.each(["initial", "after rotation"] as const)(
		"stops %s credential work when the request is cancelled",
		async phase => {
			const controller = new AbortController();
			const cancelled = new DOMException("Cancelled", "AbortError");
			const resolver = createApiKeyResolver(
				{
					getApiKeyWithCredentialForProvider: async (_provider, _session, options) => {
						options?.signal?.throwIfAborted();
						return { apiKey: "should-not-be-returned" };
					},
					authStorage: {
						limits: {
							rotate: async () => {
								controller.abort(cancelled);
								return { switched: true };
							},
						},
					} as unknown as Pick<AuthStorage, "limits">,
				},
				"test",
			);
			if (phase === "initial") controller.abort(cancelled);
			await expect(
				resolver({
					lastChance: phase === "after rotation",
					error: phase === "after rotation" ? new Error("HTTP 401") : undefined,
					signal: controller.signal,
				}),
			).rejects.toThrow(cancelled);
		},
	);
});
