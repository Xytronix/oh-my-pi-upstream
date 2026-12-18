import { describe, expect, it } from "bun:test";
import { completeSimple, type SimpleStreamOptions, stream } from "@oh-my-pi/pi-ai";
import { buildAnthropicClientOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { applyInferenceHeaders, resolveOpenCodeGoCacheAffinity } from "@oh-my-pi/pi-ai/providers/inference-headers";
import {
	normalizeOpenAIPromptCacheKey,
	type OpenAIRequestSetupModel,
	type OpenAIRequestSetupOptions,
	resolveOpenAIRequestSetup,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";

import { withEnv } from "./helpers";

const SESSION = "x-opencode-session";
const GO = "https://opencode.ai/zen/go/v1";
const TEAM_GO = "https://team-go.example/v1";
const FAMILY = { promptCacheAffinityKey: "parent:task" };
const LONG_SESSION = `child-${"0123456789".repeat(10)}`;

function model<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	baseUrl: string,
	extra: Pick<ModelSpec<TApi>, "providerType" | "compat"> = {},
): Model<TApi> {
	return buildModel({
		...extra,
		provider,
		id,
		name: id,
		api,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	});
}

const goCompletions = (id = "deepseek-v4-pro") => model("openai-completions", "opencode-go", id, GO);
const goResponses = (id: string) => model("openai-responses", "opencode-go", id, GO);
const goMuse = (id = "muse-spark-1.3-contributor") => goResponses(id);
const zenMuse = () => model("openai-responses", "opencode-zen", "muse-spark-1.3", "https://opencode.ai/zen/v1");
const goAnthropic = () => model("anthropic-messages", "opencode-go", "qwen3.7-max", "https://opencode.ai/zen/go");
const goGoogle = () => model("google-generative-ai", "opencode-go", "gemini-2.5-flash", GO);
const openai = () => model("openai-completions", "openai", "gpt-5.5", "https://api.openai.com/v1");
const litellm = () => model("openai-completions", "litellm", "proxy-model", "https://litellm.example/v1");
const anthropic = () => model("anthropic-messages", "anthropic", "claude-sonnet-4", "https://api.anthropic.com");
const proxy = <TApi extends "openai-completions" | "anthropic-messages">(
	api: TApi,
	baseUrl = "https://proxy.example/v1",
) => model(api, "proxy", "proxy-model", baseUrl);
/** Credential-bearing custom providers declared as OpenCode backends via `providerType`. */
const goBackend = { providerType: "opencode-go" };
const customGoCompletions = () => model("openai-completions", "team-go", "deepseek-v4-pro", TEAM_GO, goBackend);
const customGoResponses = (id = "muse-spark-1.3-contributor") =>
	model("openai-responses", "team-go", id, TEAM_GO, goBackend);
const customGoGoogle = () =>
	model("google-generative-ai", "team-go", "gemini-2.5-flash", "https://team-go.example/v1beta", goBackend);
const customZenMuse = () =>
	model("openai-responses", "team-zen", "muse-spark-1.3", "https://team-zen.example/v1", {
		providerType: "opencode-zen",
	});

type SetupOptions = Omit<OpenAIRequestSetupOptions, "apiKey" | "messages">;

function setupHeaders(target: OpenAIRequestSetupModel, options: SetupOptions): Record<string, string> {
	return resolveOpenAIRequestSetup(target, { apiKey: "key", messages: [], ...options }).headers;
}

const sse = (events: unknown[]) =>
	new Response(
		events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
		{
			status: 200,
			headers: { "content-type": "text/event-stream" },
		},
	);

const chunk = (delta: unknown, finish_reason: string | null) => ({
	id: "x",
	object: "chat.completion.chunk",
	created: 0,
	choices: [{ index: 0, delta, finish_reason }],
});
const chatSse = () => sse([chunk({ content: "ok" }, null), chunk({}, "stop"), "[DONE]"]);

const googleSse = () =>
	sse([
		{
			candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
		},
	]);

function responsesSse(): Response {
	const message = { type: "message", id: "msg_1", role: "assistant" };
	return sse([
		{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "ok" },
		{
			type: "response.output_item.done",
			item: { ...message, status: "completed", content: [{ type: "output_text", text: "ok" }] },
		},
		{
			type: "response.completed",
			response: {
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	]);
}

/** Runs one `completeSimple` turn per option set and returns the headers each request carried. */
async function wireHeaders(
	target: Model<Api>,
	optionSets: Omit<SimpleStreamOptions, "fetch">[],
	respond: () => Response = chatSse,
): Promise<Headers[]> {
	const seen: Headers[] = [];
	const fetch: FetchImpl = async (input, init) => {
		seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
		return respond();
	};
	for (const options of optionSets) {
		const response = await completeSimple(
			target,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "key", ...options, fetch },
		);
		if (respond !== unauthorized) expect(response.stopReason).toBe("stop");
	}
	expect(seen).toHaveLength(optionSets.length);
	return seen;
}

const unauthorized = () =>
	new Response(JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});

describe("opencode and gpt session header on OpenAI transports", () => {
	it("separates the current conversation from parent affinity and prompt-cache identity", () => {
		const record = setupHeaders(goCompletions(), {
			sessionId: "transport-1",
			promptCacheSessionId: "cache-1",
			inferenceSession: { id: "session-1", parentId: "parent-1", forkSessionId: "fork-1", projectId: "project-1" },
		});
		const headers = new Headers(record);
		expect(headers.get("x-opencode-session-id")).toBe("session-1");
		expect(headers.get("x-opencode-parent-session-id")).toBe("parent-1");
		expect(headers.get("x-parent-session-id")).toBe("parent-1");
		for (const name of [SESSION, "x-session-affinity", "X-Session-Id"]) expect(headers.get(name)).toBe("parent-1");
		expect(headers.get("x-opencode-project")).toBe("project-1");
		expect(headers.get("x-opencode-client")).toBe("omp");
		expect(headers.get("User-Agent")).toBe(CLIENT_IDENTITY);
		expect(record.session_id).toBeUndefined();
	});

	it("does not turn a prompt-cache identity into conversation provenance", () => {
		const headers = setupHeaders(goCompletions(), { promptCacheSessionId: "cache-1" });
		expect(headers[SESSION]).toBeUndefined();
		expect(headers["x-opencode-session-id"]).toBeUndefined();
		expect(headers["x-opencode-project"]).toBeUndefined();
	});

	it("routes a fork through its source without fabricating a parent", () => {
		const headers = new Headers(
			setupHeaders(goCompletions(), {
				sessionId: "transport-1",
				inferenceSession: { id: "fork-1", forkSessionId: "source-1" },
			}),
		);
		expect(headers.get("x-opencode-session-id")).toBe("fork-1");
		expect(headers.get(SESSION)).toBe("source-1");
		expect(headers.get("x-opencode-parent-session-id")).toBeNull();
		expect(headers.get("x-parent-session-id")).toBeNull();
	});

	it("generates one session id at the inference boundary when the caller omitted it", async () => {
		const [headers] = await wireHeaders(goCompletions(), [{}]);
		expect(headers.get(SESSION)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	});

	it("preserves case-insensitive caller identity and authentication overrides", () => {
		const record = setupHeaders(
			{
				...goCompletions(),
				headers: { [SESSION]: "model", "User-Agent": "model-client", Authorization: "model-auth" },
			},
			{
				extraHeaders: {
					"X-OpenCode-Session": "caller",
					"user-agent": "caller-client",
					authorization: "Custom credential",
				},
				sessionId: "session-1",
			},
		);
		expect(record["X-OpenCode-Session"]).toBe("caller");
		expect(record[SESSION]).toBeUndefined();
		const headers = new Headers(record);
		expect(headers.get("User-Agent")).toBe("caller-client");
		expect(headers.get("Authorization")).toBe("Custom credential");
		expect(headers.get("x-opencode-session-id")).toBe("session-1");
	});

	it("uses the common session identity without adding a different OpenAI client fingerprint", () => {
		const headers = setupHeaders(openai(), { sessionId: "session-1" });
		expect(headers.session_id).toBeUndefined();
		expect(headers["x-client-request-id"]).toBeUndefined();
		expect(headers[SESSION]).toBe("session-1");
		expect(headers["x-litellm-session-id"]).toBeUndefined();
	});

	it("sends x-litellm-session-id on LiteLLM requests even with prompt caching disabled", async () => {
		const [headers] = await wireHeaders(litellm(), [{ sessionId: "session-1", cacheRetention: "none" }]);
		expect(headers.get("x-litellm-session-id")).toBe("session-1");
		expect(headers.get("session-id")).toBeNull();
	});

	it("keeps a configured x-litellm-session-id over the conversation session id", () => {
		const headers = setupHeaders(litellm(), {
			extraHeaders: { "X-LiteLLM-Session-Id": "run-42" },
			sessionId: "session-1",
		});
		expect(headers["X-LiteLLM-Session-Id"]).toBe("run-42");
		expect(headers["x-litellm-session-id"]).toBeUndefined();
	});

	it("does not turn a shared prompt-cache key into a LiteLLM conversation", () => {
		expect(setupHeaders(litellm(), { promptCacheSessionId: "shared-cache" })["x-litellm-session-id"]).toBeUndefined();
		expect(
			setupHeaders(litellm(), { promptCacheSessionId: "shared-cache", sessionId: "conversation" })[
				"x-litellm-session-id"
			],
		).toBe("conversation");
	});

	it("applies the CLI identity through both entrypoints and preserves an explicit one", async () => {
		const userAgents: Array<string | null> = [];
		const fetch: FetchImpl = async (_input, init) => {
			userAgents.push(new Headers(init?.headers).get("User-Agent"));
			return chatSse();
		};
		const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };
		await completeSimple(openai(), context, { apiKey: "key", sessionId: "session-1", fetch });
		await stream(openai(), context, { apiKey: "key", sessionId: "session-1", fetch }).result();
		await completeSimple(openai(), context, {
			apiKey: "key",
			sessionId: "session-1",
			headers: { "User-Agent": "other-client/1.0" },
			fetch,
		});
		expect(userAgents).toEqual([CLIENT_IDENTITY, CLIENT_IDENTITY, "other-client/1.0"]);
	});
});

describe("Go sibling prompt-cache wire affinity", () => {
	// Compile regression (PR #16988 R2): the Go sibling rules are `on-api` scoped,
	// so a reduced request model must declare its adapter; this is a compile error
	// exactly until the typed boundary requires `api`.
	const _requiresApi: OpenAIRequestSetupModel extends { api: Api } ? true : never = true;
	void _requiresApi;

	it.each([
		[
			"a reduced model carrying the request adapter",
			{
				provider: "opencode-go",
				id: "muse-spark-1.3-contributor",
				baseUrl: GO,
				api: "openai-responses",
				reasoning: true,
			},
		],
		["Go Muse 1.3 Contributor", goMuse("muse-spark-1.3-contributor")],
		["Go Muse 1.2 Contributor", goMuse("muse-spark-1.2-contributor")],
		["Go Responses gpt-5.6-luna", goResponses("gpt-5.6-luna")],
		["Go Responses gpt-6-luna", goResponses("gpt-6-luna")],
		["Go Responses grok-4.6", goResponses("grok-4.6")],
		["Go Completions deepseek-v4-pro", goCompletions("deepseek-v4-pro")],
		["Go Completions omen-alpha", goCompletions("omen-alpha")],
		["custom Go Responses via providerType", customGoResponses()],
	] satisfies Array<[string, OpenAIRequestSetupModel]>)(
		"shares the family key across children on %s",
		(_lane, target) => {
			for (const sessionId of ["child-1", "child-2"]) {
				expect(setupHeaders(target, { sessionId, ...FAMILY })[SESSION]).toBe("parent:task");
			}
		},
	);

	it.each([
		// Standard 1.3 was never lane-verified; only the Contributor siblings carry an opt-in.
		["the unverified standard Go Muse 1.3 lane", goMuse("muse-spark-1.3"), FAMILY],
		["a non-opted Go Muse 1.2 lane", goMuse("muse-spark-1.2"), FAMILY],
		["an absent shared cache key", goMuse(), {}],
		["an empty shared cache key", goMuse(), { promptCacheAffinityKey: "" }],
		// Never probed.
		["an unmeasured Go Responses lane", goResponses("deepseek-v4-flash"), FAMILY],
		// `on-api` scoped: the same id on another wire never borrows the key.
		["a Go model declared on the wrong lane", { ...goCompletions(), api: "openai-responses" as const }, FAMILY],
		["Zen", zenMuse(), FAMILY],
		["an unprobed model on a custom Go backend", customGoResponses("grok-4.5"), FAMILY],
		["a custom Go backend without an explicit key", customGoCompletions(), {}],
		["a custom Zen backend", customZenMuse(), FAMILY],
	] satisfies Array<[string, OpenAIRequestSetupModel, SetupOptions]>)(
		"keeps the child conversation id on %s",
		(_lane, target, options) => {
			const headers = setupHeaders(target, { sessionId: "child-1", ...options });
			expect(headers[SESSION]).toBe("child-1");
			expect(headers["User-Agent"]).toBe(CLIENT_IDENTITY);
		},
	);

	it("never lets a sessionId-derived cache id flip the header on an opted-in lane", () => {
		// getOpenAIPromptCacheKey falls back to the sessionId normalized to the
		// 64-char wire limit; that derived value must never feed the family affinity.
		const derivedCacheId = normalizeOpenAIPromptCacheKey(LONG_SESSION);
		expect(derivedCacheId?.startsWith("pc_")).toBe(true);
		const headers = setupHeaders(goCompletions(), { sessionId: LONG_SESSION, promptCacheSessionId: derivedCacheId });
		expect(headers[SESSION]).toBe(LONG_SESSION);
	});

	it("leaves non-Go providers on the conversation session id", () => {
		const headers = setupHeaders(openai(), { sessionId: "conversation", promptCacheSessionId: "shared-cache" });
		expect(headers.session_id).toBeUndefined();
		expect(headers[SESSION]).toBe("conversation");
	});

	it.each([
		["a long conversation id intact without an explicit key", [{ sessionId: LONG_SESSION }], [LONG_SESSION]],
		[
			"the family key across distinct child ids",
			[
				{ sessionId: "child-1", promptCacheKey: "parent:task" },
				{ sessionId: "child-2", promptCacheKey: "parent:task" },
			],
			["parent:task", "parent:task"],
		],
		[
			"the conversation id when cache retention is disabled",
			[{ sessionId: "child-1", promptCacheKey: "parent:task", cacheRetention: "none" as const }],
			["child-1"],
		],
	])("keeps %s on the wire", async (_case, optionSets, expected) => {
		const headers = await wireHeaders(goCompletions(), optionSets);
		expect(headers.map(header => header.get(SESSION))).toEqual(expected);
	});

	it("lets an explicit retention override PI_CACHE_RETENTION=none for the family key", async () => {
		const family = { sessionId: "child-1", promptCacheKey: "parent:task" };
		await withEnv({ PI_CACHE_RETENTION: "none" }, async () => {
			const headers = await wireHeaders(goCompletions(), [
				{ ...family, cacheRetention: "short" },
				{ ...family, cacheRetention: "long" },
				family,
			]);
			expect(headers.map(header => header.get(SESSION))).toEqual(["parent:task", "parent:task", "child-1"]);
		});
	});

	it("emits the family key on the Go header when no conversation session exists", () => {
		// Regression (PR #16988): the V1 compaction path has a family affinity but
		// no conversation id; applyInferenceHeaders used to return before assigning.
		const affinity = resolveOpenCodeGoCacheAffinity(goMuse(), "parent:task");
		expect(affinity).toBe("parent:task");
		const headers: Record<string, string> = {};
		applyInferenceHeaders(headers, { provider: "opencode-go", protocol: "openai", cacheAffinity: affinity });
		expect(headers[SESSION]).toBe("parent:task");
		expect(headers["User-Agent"]).toBe(CLIENT_IDENTITY);

		const bare: Record<string, string> = {};
		applyInferenceHeaders(bare, { provider: "opencode-go", protocol: "openai" });
		expect(bare[SESSION]).toBeUndefined();
	});
});

describe("session header on the Google and Anthropic transports", () => {
	it.each([
		["OpenCode Go", goGoogle()],
		["a custom Go backend", customGoGoogle()],
	])("maps the shared inference identity onto Google requests for %s", async (_case, target) => {
		const [headers] = await wireHeaders(target, [{ sessionId: "session-1" }], googleSse);
		expect(headers.get(SESSION)).toBe("session-1");
		expect(headers.get("User-Agent")).toBe(CLIENT_IDENTITY);
	});

	it.each([
		{ provider: "google", modelHeaders: undefined, callerHeaders: undefined, accept: "*/*", userAgent: undefined },
		{
			provider: "opencode-go",
			modelHeaders: { aCcEpT: "application/json", "User-Agent": "native-model-client" },
			callerHeaders: undefined,
			accept: "application/json",
			userAgent: "native-model-client",
		},
		{
			provider: "google",
			modelHeaders: { aCcEpT: "application/json", "User-Agent": "native-model-client" },
			callerHeaders: { accept: "text/event-stream", "user-agent": "native-caller-client" },
			accept: "text/event-stream",
			userAgent: "native-caller-client",
		},
	])("keeps final Google header defaults and case-insensitive overrides for $provider", async scenario => {
		const [headers] = await wireHeaders(
			{ ...goGoogle(), provider: scenario.provider, headers: scenario.modelHeaders },
			[
				{
					sessionId: "transport-1",
					inferenceSession: { id: "session-1", parentId: "parent-1", projectId: "project-1" },
					headers: scenario.callerHeaders,
				},
			],
			googleSse,
		);
		expect(headers.get("x-opencode-session-id")).toBe("session-1");
		expect(headers.get(SESSION)).toBe("parent-1");
		expect(headers.get("x-opencode-project")).toBe("project-1");
		expect(headers.get("User-Agent")).toBe(scenario.userAgent ?? CLIENT_IDENTITY);
		expect(headers.get("Accept")).toBe(scenario.accept);
		expect(headers.get("Content-Type")).toBe("application/json");
	});

	it("uses the OpenCode Messages identity without Claude-only session or SDK headers", () => {
		const options = buildAnthropicClientOptions({
			model: goAnthropic(),
			apiKey: "opencode_test_key",
			sessionId: "session-1",
		});
		expect(options.defaultHeaders[SESSION]).toBe("session-1");
		expect(options.defaultHeaders["X-Claude-Code-Session-Id"]).toBeUndefined();
		expect(options.defaultHeaders["User-Agent"]).toBe(CLIENT_IDENTITY);
		expect(Object.keys(options.defaultHeaders).some(name => name.toLowerCase().startsWith("x-stainless-"))).toBe(
			false,
		);
		expect(options.defaultHeaders["anthropic-version"]).toBe("2023-06-01");
		expect(options.defaultHeaders["anthropic-beta"]).toContain("interleaved-thinking-2025-05-14");
	});

	it("retains caller identity and beta overrides on OpenCode Anthropic", () => {
		const options = buildAnthropicClientOptions({
			model: goAnthropic(),
			apiKey: "opencode_test_key",
			headers: {
				"X-OpenCode-Session": "caller",
				"X-Claude-Code-Session-Id": "caller-claude",
				"user-agent": "custom-client",
				"Anthropic-Beta": "custom-beta",
				authorization: "Custom credential",
			},
			sessionId: "session-1",
		});
		expect(options.defaultHeaders["X-OpenCode-Session"]).toBe("caller");
		expect(options.defaultHeaders["X-Claude-Code-Session-Id"]).toBe("caller-claude");
		expect(options.defaultHeaders["user-agent"]).toBe("custom-client");
		expect(options.defaultHeaders["anthropic-beta"]).toContain("custom-beta");
		expect(options.defaultHeaders["anthropic-beta"]).toContain("interleaved-thinking-2025-05-14");
		expect(options.defaultHeaders.authorization).toBe("Custom credential");
		expect(options.apiKey).toBeNull();
	});

	it("does not interpret an OpenCode API key as a Claude OAuth fingerprint", () => {
		const options = buildAnthropicClientOptions({
			model: goAnthropic(),
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			sessionId: "session-1",
		});
		expect(options.defaultHeaders["User-Agent"]).toBe(CLIENT_IDENTITY);
		expect(options.defaultHeaders["X-Claude-Code-Session-Id"]).toBeUndefined();
		expect(options.isOAuthToken).toBe(false);
		expect(options.apiKey).toBe("sk-ant-oat-test");
	});

	it("preserves the Claude OAuth User-Agent on the wire", async () => {
		const [headers] = await wireHeaders(
			anthropic(),
			[{ apiKey: "sk-ant-oat-test", sessionId: "session-1" }],
			unauthorized,
		);
		expect(headers.get("User-Agent")).toMatch(/^claude-cli\//);
	});

	it("uses the same API-key identity on standard Anthropic without Claude-only defaults", () => {
		const options = buildAnthropicClientOptions({
			model: anthropic(),
			apiKey: "sk-ant-test",
			sessionId: "session-1",
		});
		expect(options.defaultHeaders[SESSION]).toBe("session-1");
		expect(options.defaultHeaders["X-Claude-Code-Session-Id"]).toBeUndefined();
		expect(options.defaultHeaders["x-app"]).toBeUndefined();
		expect(options.defaultHeaders["anthropic-dangerous-direct-browser-access"]).toBeUndefined();
		expect(options.defaultHeaders.Accept).toBe("*/*");
	});
});

describe("X-Session-Id affinity header", () => {
	it("sends X-Session-Id to an OpenAI-compatible host without codex session headers", () => {
		const headers = setupHeaders(proxy("openai-completions"), { sessionId: "session-1" });
		expect(new Headers(headers).get("x-session-id")).toBe("session-1");
		expect(headers["session-id"]).toBeUndefined();
	});

	it("routes a side request by its parent conversation", () => {
		const headers = new Headers(
			setupHeaders(proxy("openai-completions"), { sessionId: "parent:side:1", affinitySessionId: "parent" }),
		);
		expect(headers.get("x-session-id")).toBe("parent");
		expect(headers.get("x-session-affinity")).toBe("parent");
		expect(headers.get("x-opencode-session-id")).toBe("parent:side:1");
	});

	it("routes OpenAI-backend chat completions side requests by the parent's affinity", async () => {
		const gateway = model("openai-completions", "openai", "gpt-4o-mini", "https://gateway.example/v1");
		const [side, uncached] = await wireHeaders(gateway, [
			{ sessionId: "parent:side:1", parentSessionId: "parent" },
			{ sessionId: "parent:side:1", parentSessionId: "parent", cacheRetention: "none" },
		]);
		// Fork: affinity rides `X-Session-Id`/`x-session-affinity`; codex-rs's `session-id` set stays off.
		expect(side.get("x-session-id")).toBe("parent");
		expect(side.get("x-session-affinity")).toBe("parent");
		expect(side.get("x-opencode-session-id")).toBe("parent:side:1");
		expect(side.get("session-id")).toBeNull();
		// Caching off: nothing to reuse, so the side request keeps its own route.
		expect(uncached.get("x-session-affinity")).toBe("parent:side:1");
	});

	it("keeps a caller-set x-session-id", () => {
		const headers = setupHeaders(proxy("openai-completions"), {
			extraHeaders: { "x-session-id": "caller" },
			sessionId: "session-1",
		});
		expect(new Headers(headers).get("x-session-id")).toBe("caller");
	});

	it("sends a header declared in models.yml compat with the retention-gated cache key", async () => {
		// fal apps route by `X-Fal-Runner-Hint`; the name lives only in the user's models.yml.
		const fal = model("openai-completions", "fal", "proxy-model", "https://fal.run/owner/app/v1", {
			compat: { promptCacheSessionHeader: "x-fal-runner-hint" },
		});
		const [cached, uncached] = await wireHeaders(fal, [
			{ sessionId: "conversation" },
			{ sessionId: "conversation", cacheRetention: "none" },
		]);
		expect(cached.get("x-fal-runner-hint")).toBe("conversation");
		expect(uncached.get("x-fal-runner-hint")).toBeNull();
		// The fork always sends the affinity `X-Session-Id`, declared header or not.
		expect(cached.get("x-session-id")).toBe("conversation");
		expect(uncached.get("x-session-id")).toBe("conversation");
	});
});

// #20261: side turns send their own `:side:` sessionId plus `parentSessionId`;
// OpenCode routes by `x-opencode-session`, so it must carry the parent's id or
// the side request lands on a worker without its KV cache.
describe("side request affinity on the OpenCode session header", () => {
	const side = { sessionId: "parent:side:1", parentSessionId: "parent" };
	// Request-setup builders take the routing session already resolved from `parentSessionId`.
	const routed = { sessionId: side.sessionId, affinitySessionId: "parent" };

	it("routes a side request to the parent conversation on Go Completions, Go Responses and Zen", async () => {
		const [headers, uncached] = await wireHeaders(goCompletions("deepseek-v4.1-flash"), [
			{ ...side, promptCacheKey: "parent" },
			{ ...side, cacheRetention: "none" },
		]);
		expect(headers.get(SESSION)).toBe("parent");
		// Caching off: nothing to reuse, so the side request keeps its own route.
		expect(uncached.get(SESSION)).toBe(side.sessionId);
		for (const target of [goMuse("muse-spark-1.3"), zenMuse()]) {
			expect(setupHeaders(target, routed)[SESSION]).toBe("parent");
		}
	});

	it("keeps the shared family key over the parent on an opted-in Go lane", () => {
		expect(setupHeaders(goMuse(), { ...routed, ...FAMILY })[SESSION]).toBe("parent:task");
	});

	it("routes by the parent on OpenCode Anthropic while x-opencode-session-id keeps the side id", () => {
		const options = buildAnthropicClientOptions({ model: goAnthropic(), apiKey: "opencode_test_key", ...routed });
		expect(options.defaultHeaders[SESSION]).toBe("parent");
		expect(options.defaultHeaders["x-opencode-session-id"]).toBe("parent:side:1");
		expect(options.defaultHeaders["X-Claude-Code-Session-Id"]).toBeUndefined();
	});
});

// Regression (PR #16988): a custom provider declaring `providerType: "opencode-go"`
// resolves every Go rule through the backend type, but the header path keyed off
// the credential identity. The credential identity itself must stay `team-go`.
describe("custom provider backend identity on the OpenCode affinity lanes", () => {
	it("inherits the verified Go opt-in through providerType without new policy", () => {
		for (const target of [customGoResponses(), customGoCompletions()]) {
			expect(resolveCatalogPolicy(target).sharedPromptCache, target.id).toBe(true);
		}
	});

	it.each([
		["Responses", customGoResponses(), responsesSse],
		["Completions", customGoCompletions(), chatSse],
	] as const)("shares the family key across children on the custom Go %s wire", async (_lane, target, respond) => {
		const headers = await wireHeaders(
			target,
			["child-A", "child-B"].map(sessionId => ({ apiKey: "team-key", sessionId, promptCacheKey: "parent:task" })),
			respond,
		);
		expect(headers.map(header => header.get(SESSION))).toEqual(["parent:task", "parent:task"]);
		expect(headers[0]?.get("Authorization")).toBe("Bearer team-key");
	});

	it("keeps a custom Go backend on the child id when cache retention is disabled", async () => {
		const [headers] = await wireHeaders(customGoCompletions(), [
			{ apiKey: "team-key", sessionId: "child-1", promptCacheKey: "parent:task", cacheRetention: "none" },
		]);
		expect(headers.get(SESSION)).toBe("child-1");
	});
});
