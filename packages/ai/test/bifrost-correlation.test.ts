import { describe, expect, it } from "bun:test";
import { buildModel } from "../../catalog/src/build";
import type { ModelSpec } from "../../catalog/src/types";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { getOpenAICodexTransportDetails } from "../src/providers/openai-codex-state";
import { stream, streamSimple } from "../src/stream";
import type { AssistantMessage, Context, FetchImpl, Model, ProviderSessionState } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";
import { transportFetch, withGatewayRequestJournal } from "../src/utils/transport-fetch";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROVIDER_RESPONSE_ID = "chatcmpl-provider-result";
const BASE_URL = "https://gateway.example.test/omp/v1";
const PURPOSES = ["main", "subagent", "title", "compaction", "handoff", "probe", "judge", "ttsr", "auto-graph", "find"];
const context: Context = { messages: [{ role: "user", content: "A harmless fixture", timestamp: 1 }] };

function makeModel(
	provider: string,
	overrides: Partial<ModelSpec<"openai-completions">> = {},
): Model<"openai-completions"> {
	return buildModel({
		id: "correlation-fixture",
		name: "Correlation fixture",
		api: "openai-completions",
		provider,
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 16_384,
		maxTokens: 128,
		...overrides,
	});
}

function chatSse(): Response {
	const chunks = [
		{ id: PROVIDER_RESPONSE_ID, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
		{
			id: PROVIDER_RESPONSE_ID,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
		},
	];
	return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream", "x-request-id": "provider-response-header-id" },
	});
}

for (const provider of ["bifrost", "openai"]) {
	describe(`streamSimple gateway correlation: ${provider}`, () => {
		it.each(PURPOSES)("labels %s without changing OpenCode identity or provider response IDs", async purpose => {
			const calls: Headers[] = [];
			const session = {
				id: purpose === "subagent" ? "child-session" : "main-session",
				parentId: purpose === "subagent" ? "parent-session" : undefined,
				projectId: "project-1",
				agent: "Research",
				purpose: "session-default",
			};
			const events = streamSimple(makeModel(provider), context, {
				apiKey: "fixture-key",
				sessionId: "transport-session",
				inferenceSession: session,
				requestPurpose: purpose,
				fetch: async (_url, init) => {
					calls.push(new Headers(init?.headers));
					return chatSse();
				},
			});
			const result = await events.result();
			expect(result.stopReason).toBe("stop");
			expect(result.responseId).toBe(PROVIDER_RESPONSE_ID);
			expect(calls).toHaveLength(1);
			const headers = calls[0];
			expect(headers.get("x-opencode-session-id")).toBe(session.id);
			expect(headers.get("x-opencode-session")).toBe(session.parentId ?? session.id);
			expect(headers.get("x-session-affinity")).toBe(session.parentId ?? session.id);
			expect(headers.get("x-opencode-parent-session-id")).toBe(session.parentId ?? null);
			expect(headers.get("x-opencode-project")).toBe("project-1");
			expect(headers.get("x-opencode-client")).toBe("omp");
			expect(headers.get("user-agent")).toBe(CLIENT_IDENTITY);
			if (provider === "bifrost") {
				expect(headers.get("x-bf-session-id")).toBe(session.id);
				expect(headers.get("x-bf-lh-parent-session")).toBe(session.parentId ?? null);
				expect(headers.get("x-bf-lh-project")).toBe("project-1");
				expect(headers.get("x-bf-lh-agent")).toBe("Research");
				expect(headers.get("x-bf-lh-purpose")).toBe(purpose);
				expect(headers.get("x-bf-lh-host")).toBeTruthy();
				expect(headers.get("x-bf-lh-omp-version")).toBeTruthy();
				expect(headers.get("x-request-id")).toMatch(UUID);
				expect(result.gatewayRequestId).toBe(headers.get("x-request-id")!);
				expect(result.gatewayRequestIds).toEqual([headers.get("x-request-id")!]);
			} else {
				expect([...headers.keys()].filter(name => name.startsWith("x-bf-"))).toEqual([]);
				expect(headers.has("x-request-id")).toBe(false);
				expect(result.gatewayRequestId).toBeUndefined();
				expect(result.gatewayRequestIds).toBeUndefined();
			}
		});
	});
}

describe("gateway stream attempt journal", () => {
	it.each(["stream", "streamSimple"])("refreshes request IDs on HTTP retries through %s", async entrypoint => {
		const calls: Headers[] = [];
		const model = makeModel("bifrost", { headers: { "X-Request-ID": "configured-id-must-not-be-reused" } });
		const options = {
			apiKey: "fixture-key",
			sessionId: "retry-session",
			requestPurpose: "compaction",
			maxHttpAttempts: 2,
			fetch: async (_url: string | URL | Request, init?: RequestInit) => {
				calls.push(new Headers(init?.headers));
				return calls.length === 1
					? new Response(null, { status: 503, headers: { "retry-after-ms": "0" } })
					: chatSse();
			},
		};
		const events = entrypoint === "stream" ? stream(model, context, options) : streamSimple(model, context, options);
		let terminal: AssistantMessage | undefined;
		for await (const event of events) {
			if (event.type === "done") terminal = event.message;
		}
		const result = await events.result();
		expect(result.stopReason).toBe("stop");
		expect(calls).toHaveLength(2);
		const ids = calls.map(headers => headers.get("x-request-id")!);
		for (const id of ids) expect(id).toMatch(UUID);
		expect(new Set(ids).size).toBe(2);
		expect(result.gatewayRequestId).toBe(ids[1]);
		expect(result.gatewayRequestIds).toEqual(ids);
		expect(terminal?.gatewayRequestId).toBe(ids[1]);
		expect(terminal?.gatewayRequestIds).toEqual(ids);
		expect(result.responseId).toBe(PROVIDER_RESPONSE_ID);
		for (const headers of calls) {
			expect(headers.get("x-bf-session-id")).toBe("retry-session");
			expect(headers.get("x-bf-lh-purpose")).toBe("compaction");
		}
		expect(model.headers?.["X-Request-ID"]).toBe("configured-id-must-not-be-reused");
	});

	it("retains both HTTP attempts across streamSimple credential rotation", async () => {
		const calls: Headers[] = [];
		const result = await streamSimple(makeModel("bifrost"), context, {
			apiKey: context => (context.error === undefined ? "expired-key" : "fresh-key"),
			sessionId: "auth-session",
			requestPurpose: "probe",
			maxHttpAttempts: 1,
			fetch: async (_url, init) => {
				calls.push(new Headers(init?.headers));
				return calls.length === 1
					? Response.json({ error: { message: "expired fixture", type: "authentication_error" } }, { status: 401 })
					: chatSse();
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(calls).toHaveLength(2);
		const ids = calls.map(headers => headers.get("x-request-id")!);
		for (const id of ids) expect(id).toMatch(UUID);
		expect(new Set(ids).size).toBe(2);
		expect(calls.map(headers => headers.get("authorization"))).toEqual(["Bearer expired-key", "Bearer fresh-key"]);
		expect(result.gatewayRequestId).toBe(ids[1]);
		expect(result.gatewayRequestIds).toEqual(ids);
		expect(result.responseId).toBe(PROVIDER_RESPONSE_ID);
	});

	it("accepts a configured gateway alias while retaining configured OpenCode fingerprints", async () => {
		let headers = new Headers();
		const result = await streamSimple(
			makeModel("office-gateway", {
				providerType: "openai",
				gateway: "bifrost",
				headers: { "User-Agent": "configured-fingerprint/9", "x-opencode-client": "configured-client" },
			}),
			context,
			{
				apiKey: "gateway-key",
				sessionId: "transport-session",
				inferenceSession: { id: "child-session", parentId: "parent-session" },
				requestPurpose: "subagent",
				fetch: async (_url, init) => {
					headers = new Headers(init?.headers);
					return chatSse();
				},
			},
		).result();
		expect(headers.get("x-bf-session-id")).toBe("child-session");
		expect(headers.get("x-bf-lh-purpose")).toBe("subagent");
		expect(headers.get("x-session-affinity")).toBe("parent-session");
		expect(headers.get("x-opencode-session")).toBe("parent-session");
		expect(headers.get("x-opencode-session-id")).toBe("child-session");
		expect(headers.get("user-agent")).toBe("configured-fingerprint/9");
		expect(headers.get("x-opencode-client")).toBe("configured-client");
		expect(result.gatewayRequestId).toBe(headers.get("x-request-id")!);
		expect(result.responseId).toBe(PROVIDER_RESPONSE_ID);
	});

	it("rekeys a reused fetch for a new purpose, child session, or direct fallback", async () => {
		const calls: Headers[] = [];
		const capture: FetchImpl = async (_url, init) => {
			calls.push(new Headers(init?.headers));
			return new Response("{}");
		};
		const model = makeModel("bifrost");
		const mainContext = { sessionId: "main-session", requestPurpose: "main" };
		const main = transportFetch(model, capture, mainContext);
		expect(transportFetch(model, main, mainContext)).toBe(main);
		const title = transportFetch(model, main, { ...mainContext, requestPurpose: "title" });
		const child = transportFetch(model, title, {
			sessionId: "parent-session",
			inferenceSession: { id: "child-session", parentId: "parent-session" },
			requestPurpose: "subagent",
		});
		const direct = transportFetch(makeModel("openai"), child, mainContext);
		for (const fetch of [main, title, child, direct]) await fetch(`${BASE_URL}/chat/completions`, { method: "POST" });
		expect(calls.map(headers => headers.get("x-bf-lh-purpose"))).toEqual(["main", "title", "subagent", null]);
		expect(calls.map(headers => headers.get("x-bf-session-id"))).toEqual([
			"main-session",
			"main-session",
			"child-session",
			null,
		]);
		expect(calls[2].get("x-bf-lh-parent-session")).toBe("parent-session");
		expect(calls[3].has("x-request-id")).toBe(false);
		await main("https://direct.example.test/v1/chat/completions", { method: "POST" });
		expect(calls[4].has("x-bf-session-id")).toBe(false);
		expect(calls[4].has("x-request-id")).toBe(false);
	});

	it.each(["stop", "error"] as const)("journals the correct producing attempt for a terminal %s", async stopReason => {
		const ids: string[] = [];
		const fetch = transportFetch(
			makeModel("bifrost"),
			async (_url, init) => {
				ids.push(new Headers(init?.headers).get("x-request-id")!);
				return new Response(null, { status: ids.length === 1 ? 200 : 503 });
			},
			{ sessionId: "journal-session" },
		);
		// A discarded later HTTP failure must not replace a successful result's producing request.
		await fetch(`${BASE_URL}/chat/completions`, { method: "POST" });
		await fetch(`${BASE_URL}/chat/completions`, { method: "POST" });
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-completions",
			provider: "bifrost",
			model: "correlation-fixture",
			responseId: PROVIDER_RESPONSE_ID,
			stopReason,
			timestamp: 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const inner = new AssistantMessageEventStream();
		if (stopReason === "error") inner.push({ type: "error", reason: "error", error: message });
		else inner.push({ type: "done", reason: "stop", message });
		const result = await withGatewayRequestJournal(inner, fetch).result();
		expect(result.gatewayRequestId).toBe(ids[stopReason === "error" ? 1 : 0]);
		expect(result.gatewayRequestIds).toEqual(ids);
		expect(result.responseId).toBe(PROVIDER_RESPONSE_ID);
	});
});

describe("gateway Codex transport correlation", () => {
	it.each([
		{ provider: "bifrost", gateway: undefined, providerType: undefined },
		{ provider: "office-codex", gateway: "bifrost" as const, providerType: "openai-codex" },
		{ provider: "office-codex", gateway: undefined, providerType: "bifrost" },
	])("uses HTTP rather than opening a pooled WebSocket for gateway route %#", async route => {
		const originalWebSocket = globalThis.WebSocket;
		let openedSockets = 0;
		globalThis.WebSocket = class {
			constructor() {
				openedSockets++;
				throw new Error("Gateway correlation must not open a WebSocket");
			}
		} as unknown as typeof WebSocket;
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const calls: Headers[] = [];
			const model = buildModel({
				...route,
				id: "gpt-5.3-codex-spark",
				name: "Codex correlation fixture",
				api: "openai-codex-responses",
				baseUrl: BASE_URL,
				preferWebsockets: true,
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			});
			const tokenPayload = Buffer.from(
				JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "correlation-account" } }),
			).toString("base64");
			const result = await stream(model, context, {
				apiKey: `aaa.${tokenPayload}.bbb`,
				sessionId: "codex-gateway-session",
				requestPurpose: "main",
				preferWebsockets: true,
				providerSessionState,
				fetch: async (_url, init) => {
					calls.push(new Headers(init?.headers));
					const item = {
						type: "message",
						id: "msg_gateway",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "ok" }],
					};
					const frames = [
						{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
						{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
						{ type: "response.output_text.delta", delta: "ok" },
						{ type: "response.output_item.done", item },
						{
							type: "response.completed",
							response: {
								id: "resp_codex_provider",
								status: "completed",
								usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
							},
						},
					];
					return new Response(`${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(openedSockets).toBe(0);
			expect(calls).toHaveLength(1);
			expect(calls[0].get("x-bf-session-id")).toBe("codex-gateway-session");
			expect(calls[0].get("x-request-id")).toMatch(UUID);
			expect(result.gatewayRequestId).toBe(calls[0].get("x-request-id")!);
			expect(result.gatewayRequestIds).toEqual([result.gatewayRequestId!]);
			expect(result.responseId).toBe("resp_codex_provider");
			expect(
				getOpenAICodexTransportDetails(model, { sessionId: "codex-gateway-session", providerSessionState }),
			).toMatchObject({ lastTransport: "sse", websocketConnected: false, fallbackCount: 0 });
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
			globalThis.WebSocket = originalWebSocket;
		}
	});
});
