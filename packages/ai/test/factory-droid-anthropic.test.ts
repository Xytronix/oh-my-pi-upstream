import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { streamAnthropic } from "../src/providers/anthropic";
import type { FactoryDroidOptions } from "../src/providers/factory-droid";
import { streamFactoryDroid } from "../src/providers/factory-droid";
import { streamSimple } from "../src/stream";
import type { AnthropicFallbackCreditHandle, AssistantMessage, Context, Message, Model } from "../src/types";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	factoryModel,
	factoryRegistryModel,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";
import { eventTypes, factoryTurn, prompt } from "./helpers/tai6";

const FALLBACK_BETAS = ["server-side-fallback-2026-06-01", "fallback-credit-2026-06-01"];
const betas = (request: CapturedRequest) => request.headers["anthropic-beta"] ?? "";
const readTool = [{ name: "Read", description: "Read file", parameters: type({ path: "string" }) }];

/** One anthropic-wire Factory request; returns its first captured request. */
async function send(
	model: Model<"factory-droid-agent">,
	options: FactoryDroidOptions = {},
	context: Context | string = "hello",
): Promise<CapturedRequest> {
	return (await factoryTurn(model, anthropicChunks("OK"), options, context)).request;
}

/** The `ttl` of every cache breakpoint in a request body, `5m` where none is set. */
function breakpointTtls(body: unknown): string[] {
	if (Array.isArray(body)) return body.flatMap(breakpointTtls);
	if (typeof body !== "object" || body === null) return [];
	return Object.entries(body).flatMap(([key, value]) => {
		if (key !== "cache_control") return breakpointTtls(value);
		if (typeof value !== "object" || value === null) return [];
		return "ttl" in value && typeof value.ttl === "string" ? [value.ttl] : ["5m"];
	});
}

/** The shared anthropic fixture with a chosen served-model id in `message_start`. */
function anthropicChunksFrom(modelId: string, text: string): string[] {
	return anthropicChunks(text).map(chunk => {
		const parsed = JSON.parse(chunk) as { type?: string; message?: { model?: string } };
		if (parsed.type === "message_start" && parsed.message) parsed.message.model = modelId;
		return JSON.stringify(parsed);
	});
}

/** A per-call (`disableServerSideFallback`) Factory request for `requested` answered by `chunks`. */
function perCallStream(requested: string, chunks: string[]) {
	return streamFactoryDroid(factoryModel(requested), prompt("hello"), {
		apiKey: WORKOS_TOKEN,
		fetch: captureFetch([], chunks),
		disableServerSideFallback: true,
	});
}

/** Fetch that answers the first captured request with `failure`, every later one normally. */
function failFirst(captured: CapturedRequest[], failure: () => Response): typeof fetch {
	const respond = captureFetch(captured, anthropicChunks("OK"));
	return (async (url: string | URL | Request, init?: RequestInit) => {
		const response = await respond(url, init);
		return captured.length === 1 ? failure() : response;
	}) as typeof fetch;
}

describe("Factory Droid anthropic wire (Claude)", () => {
	it("does not invent effort when the registry default leaves thinking off", async () => {
		const request = await send(factoryModel("claude-sonnet-4-5-20250929"));
		expect((request.body.output_config as Record<string, unknown> | undefined)?.effort).toBeUndefined();
		expect(betas(request)).not.toContain("effort-2025-11-24");
		expect(betas(request)).not.toContain("interleaved-thinking");
	});

	it("preserves in-bounds image bytes after shared Anthropic image preparation", async () => {
		const image = {
			type: "image" as const,
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		};
		const context: Context = {
			messages: [{ role: "user", content: [{ type: "text", text: "Read this image." }, image], timestamp: 1 }],
		};
		const snapshot = JSON.stringify(context);
		const captured: CapturedRequest[] = [];
		const result = await streamFactoryDroid(factoryModel("claude-sonnet-4-5-20250929"), context, {
			apiKey: WORKOS_TOKEN,
			fetch: captureFetch(captured, anthropicChunks("OK")),
		}).result();
		expect(result.stopReason).toBe("stop");
		const messages = captured[0].body.messages as Array<{ content: string | Array<Record<string, unknown>> }>;
		const blocks = messages.flatMap(message => (typeof message.content === "string" ? [] : message.content));
		expect(blocks.filter(block => block.type === "image")).toMatchObject([
			{ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } },
		]);
		expect(JSON.stringify(context)).toBe(snapshot);
	});

	it.each([
		["streamFactoryDroid", streamFactoryDroid],
		["streamSimple", streamSimple],
	] as const)("omits refusal fallbacks through %s when server-side fallback is disabled", async (_name, send) => {
		const captured: CapturedRequest[] = [];
		const options = {
			apiKey: WORKOS_TOKEN,
			disableServerSideFallback: true,
			fetch: captureFetch(captured, anthropicChunksFrom("claude-fable-5", "OK")),
		};
		const result = await send(
			factoryModel("claude-fable-5", ["anthropic"]),
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			options,
		).result();

		expect(result.stopReason).toBe("stop");
		expect(captured).toHaveLength(1);
		expect(captured[0]!.body.fallbacks).toBeUndefined();
		expect(captured[0]!.headers["anthropic-beta"] ?? "").not.toContain("server-side-fallback-2026-06-01");
		expect(captured[0]!.headers["anthropic-beta"] ?? "").not.toContain("fallback-credit-2026-06-01");
	});

	it("rejects another served model even when the diagnostic observer throws", async () => {
		const observed: string[] = [];
		const stream = streamFactoryDroid(
			factoryModel("claude-fable-5"),
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{
				apiKey: WORKOS_TOKEN,
				disableServerSideFallback: true,
				fetch: captureFetch([], anthropicChunksFrom("claude-opus-5", "Wrong model")),
				onSseEvent: () => {
					observed.push("raw");
					throw new Error("Diagnostic observer failure");
				},
			},
		);

		expect(await eventTypes(stream)).toEqual(["error"]);
		const result = await stream.result();
		expect(observed.length).toBeGreaterThan(0);
		expect(result.stopReason).toBe("error");
		expect(result.content).toEqual([]);
		expect(result.errorMessage).toContain("request on claude-fable-5");
		expect(result.errorMessage).toContain("served by claude-opus-5");
	});

	it("accepts the registry baseVariant behind a Factory request-id alias", async () => {
		const model = factoryModel("claude-opus-5-5-fast");
		const result = await streamFactoryDroid(
			{ ...model, id: "private-fast", requestModelId: model.id },
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{
				apiKey: WORKOS_TOKEN,
				disableServerSideFallback: true,
				fetch: captureFetch([], anthropicChunksFrom("claude-opus-5-5", "OK")),
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([{ type: "text", text: "OK" }]);
	});

	it.each<{
		name: string;
		id: string;
		upstream: string;
		options?: FactoryDroidOptions;
		available?: string[];
		offered: boolean;
	}>([
		{ name: "Fable 5 on Anthropic by default", id: "claude-fable-5", upstream: "anthropic", offered: true },
		{
			name: "Fable 5 per call (disableServerSideFallback)",
			id: "claude-fable-5",
			upstream: "anthropic",
			options: { disableServerSideFallback: true },
			offered: false,
		},
		// Vertex/bedrock rotations gate the beta themselves.
		{ name: "Fable 5 on vertex", id: "claude-fable-5", upstream: "vertex_anthropic", offered: false },
		{
			name: "Opus 5.5 while the account runs Opus 5",
			id: "claude-opus-5-5",
			upstream: "anthropic",
			available: ["claude-opus-5"],
			offered: true,
		},
		{
			name: "Opus 5.5 without an available fallback",
			id: "claude-opus-5-5",
			upstream: "anthropic",
			available: [],
			offered: false,
		},
		{
			name: "Opus 5.5 fast",
			id: "claude-opus-5-5-fast",
			upstream: "anthropic",
			available: ["claude-opus-5"],
			offered: false,
		},
	])(
		"offers the refusal fallback chain for $name: $offered",
		async ({ id, upstream, options, available, offered }) => {
			const model = factoryModel(id, [upstream]);
			if (available) model.factoryDroidRefusalFallbacks = available;
			const request = await send(model, { reasoning: Effort.High, ...options });
			expect(request.headers["x-api-provider"]).toBe(upstream);
			expect(request.body.fallbacks).toEqual(offered ? [{ model: "claude-opus-5" }] : undefined);
			for (const beta of FALLBACK_BETAS) expect(betas(request).includes(beta)).toBe(offered);
		},
	);

	it.each([
		["claude-fable-5", "claude-opus-5"],
		// Neither dot normalization nor the fast-tier base variant widens to a sibling or the other direction.
		["claude-fable-5", "claude-fable-5-1"],
		["claude-fable-5.1", "claude-fable-5"],
		["claude-opus-5-5-fast", "claude-opus-5"],
		["claude-opus-5-5", "claude-opus-5-5-fast"],
	])("fails a per-call response for %s served by %s before forwarding content", async (requested, served) => {
		const stream = perCallStream(requested, anthropicChunksFrom(served, "Wrong model"));
		expect(await eventTypes(stream)).toEqual(["error"]);
		const { errorMessage } = await stream.result();
		expect(errorMessage).toContain(`served by ${served}`);
		expect(errorMessage).toContain(`request on ${requested}`);
	});

	it("fails a per-call response carrying a fallback handoff block before forwarding content", async () => {
		const chunks = anthropicChunksFrom("claude-fable-5", "Wrong model");
		const content_block = { type: "fallback", from: { model: "claude-fable-5" }, to: { model: "claude-opus-5" } };
		chunks.splice(1, 0, JSON.stringify({ type: "content_block_start", index: 0, content_block }));
		const stream = perCallStream("claude-fable-5", chunks);
		expect(await eventTypes(stream)).toEqual(["error"]);
		expect((await stream.result()).errorMessage).toContain("fallback handoff");
	});

	it.each([
		["claude-fable-5.1", "claude-fable-5-1"],
		["claude-fable-5.1", "CLAUDE-FABLE-5-1"],
		["claude-opus-5-5-fast", "claude-opus-5-5"],
		["claude-opus-5-fast", "claude-opus-5"],
		["claude-opus-5-fast", "CLAUDE-OPUS-5"],
		["claude-opus-4-8-fast", "claude-opus-4-8"],
	])("accepts equivalent Factory wire id %s served as %s", async (requested, served) => {
		if (requested.endsWith("-fast")) {
			expect(factoryRegistryModel(requested).policy.entitlement.baseVariant).toBe(served.toLowerCase());
		}
		const result = await perCallStream(requested, anthropicChunksFrom(served, "OK")).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([{ type: "text", text: "OK" }]);
	});

	it("withholds a discovered refusal fallback from another organization's credential", async () => {
		const discovered = () => {
			const model = factoryModel("claude-opus-5-5", ["anthropic"]);
			model.factoryDroidOrgId = "org-a";
			model.factoryDroidRefusalFallbacks = ["claude-opus-5"];
			return model;
		};
		const orgA = { apiKey: "token-a", credentialId: 1, oauthIdentity: { orgId: "org-a", region: "global" } };
		const orgB = { apiKey: "token-b", credentialId: 2, oauthIdentity: { orgId: "org-b", region: "global" } };
		// Org A's credential is refused, so the same model rotates to org B's.
		const rotated: CapturedRequest[] = [];
		const forbidden = () =>
			Response.json({ error: { message: "Forbidden", type: "authentication_error" } }, { status: 403 });
		const result = await streamSimple(discovered(), prompt("hello"), {
			apiKey: async context => (context.error ? orgB : orgA),
			fetch: failFirst(rotated, forbidden),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(rotated.map(request => [request.headers["x-factory-org-id"], request.body.fallbacks])).toEqual([
			["org-a", [{ model: "claude-opus-5" }]],
			["org-b", undefined],
		]);
		expect(betas(rotated[1])).not.toContain(FALLBACK_BETAS[0]);
		// Org B's credential on the first attempt gets none either.
		expect((await send(discovered(), orgB)).body.fallbacks).toBeUndefined();
	});

	it.each([
		["anthropic", "1h"],
		["vertex_anthropic", "1h"],
		["bedrock_anthropic", "1h"],
		["azure_anthropic", "1h"],
		["snowflake", "5m"],
	] as const)(
		"writes long retention on the %s upstream as ttl %p without the extended-cache beta",
		async (upstream, ttl) => {
			const request = await send(
				factoryModel("claude-opus-4-6", [upstream]),
				{ cacheRetention: "long" },
				{
					systemPrompt: ["Stay concise."],
					...prompt("hello"),
				},
			);
			expect(request.headers["x-api-provider"]).toBe(upstream);
			const ttls = breakpointTtls(request.body);
			expect(ttls.length).toBeGreaterThan(0);
			expect(ttls.filter(written => written !== ttl)).toEqual([]);
			expect(betas(request)).not.toContain("extended-cache-ttl-2025-04-11");
		},
	);

	it("preserves the caller identity in the system channel", async () => {
		const captured: CapturedRequest[] = [];
		await streamFactoryDroid(
			factoryModel("claude-opus-4-6"),
			{
				systemPrompt: ["Caller system intro.", "# Engineering\nCorrectness first."],
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			},
			{ apiKey: WORKOS_TOKEN, fetch: captureFetch(captured, anthropicChunks("OK")) },
		).result();

		const system = captured[0]!.body.system as Array<{ text: string }>;
		expect(system.map(block => block.text)).toEqual([
			"You are Droid, an AI software engineering agent built by Factory.",
			"Caller system intro.",
			"# Engineering\nCorrectness first.",
		]);
	});

	it.each([
		["required", () => ({ type: "any" })],
		[{ type: "function", function: { name: "Read" } }, (toolName: string) => ({ type: "tool", name: toolName })],
	] as const)("maps caller tool choice %j onto Anthropic's tool_choice", async (toolChoice, expected) => {
		const request = await send(
			factoryModel("claude-sonnet-4-5-20250929"),
			{ toolChoice },
			{
				messages: [{ role: "user", content: "read it", timestamp: 1 }],
				tools: readTool,
			},
		);
		const tools = request.body.tools as Array<{ name: string }>;
		expect(request.body.tool_choice).toEqual(expected(tools[0].name));
	});

	it.each([
		["claude-opus-5-5", "azure_anthropic", "high", "adaptive", true],
		["claude-sonnet-5-5", "azure_anthropic", "high", "adaptive", true],
		// Haiku 5.5 is the third prefix-bound model droid serves on Azure.
		["claude-haiku-5-5", "azure_anthropic", "high", "adaptive", true],
		["claude-opus-5-5", "anthropic", "high", "adaptive", true],
		["claude-haiku-5-5", "anthropic", "high", "adaptive", true],
		["claude-fable-5.1", "anthropic", "high", "adaptive", true],
		["claude-sonnet-5-5", "vertex_anthropic", "high", "adaptive", false],
		["claude-opus-4-8", "azure_anthropic", "high", "adaptive", false],
		// At Off the binding and its beta travel together with the thinking mode.
		["claude-sonnet-5-5", "azure_anthropic", "off", "between_tools", false],
		["claude-opus-5-5", "azure_anthropic", "off", "adaptive", true],
	] as const)(
		"%s via %s at %s sends %s thinking bound to drop stale blocks: %p",
		async (id, upstream, effort, type, bound) => {
			const request = await send(
				factoryModel(id, [upstream]),
				effort === "off" ? { disableReasoning: true } : { reasoning: Effort.High },
			);
			const thinking = request.body.thinking as { type: string; block_binding?: unknown };
			expect(thinking.type).toBe(type);
			expect(thinking.block_binding).toEqual(bound ? { prefix_mismatch_behavior: "drop_block" } : undefined);
			expect(betas(request).includes("thinking-binding-controls-2026-08-01")).toBe(bound);
		},
	);
});

const signed = { type: "thinking", thinking: "prior reasoning", thinkingSignature: "sig-1" } as const;
const redacted = { type: "redactedThinking", data: "opaque" } as const;

/** Conversation histories keyed by which native strip predicate they trip. */
function history(
	kind: "thinkingless" | "turn-after-user" | "thinking-led",
	stamp: Pick<AssistantMessage, "provider" | "model">,
): Message[] {
	const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
	const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") => ({
		role: "assistant" as const,
		content,
		api: "anthropic-messages" as const,
		...stamp,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	});
	const thinkingLed = [user("one"), assistant([signed, redacted, { type: "text", text: "answer" }]), user("two")];
	switch (kind) {
		// No assistant turn opens with thinking.
		case "thinkingless":
			return [user("one"), assistant([{ type: "text", text: "answer" }, signed, redacted]), user("two")];
		// History opens thinking-led, but the turn after the last user does not.
		case "turn-after-user":
			return [
				...thinkingLed,
				assistant(
					[
						{ type: "text", text: "checking" },
						{ type: "toolCall", id: "toolu_1", name: "Read", arguments: { path: "a" } },
					],
					"toolUse",
				),
				{
					role: "toolResult",
					toolCallId: "toolu_1",
					toolName: "Read",
					content: [{ type: "text", text: "file" }],
					isError: false,
					timestamp: 1,
				},
			];
		case "thinking-led":
			return thinkingLed;
	}
}

/** Block types replayed in the wire history. */
function replayedBlockTypes(body: Record<string, unknown>): string[] {
	return (body.messages as Array<{ content: unknown }>).flatMap(message =>
		Array.isArray(message.content) ? message.content.map((block: { type: string }) => block.type) : [],
	);
}

/** Fallback-credit redemption for a saved Sonnet 5.5 request. */
function redemption(
	token: string,
	params: Omit<AnthropicFallbackCreditHandle["params"], "model" | "max_tokens" | "stream">,
): AnthropicFallbackCreditHandle {
	return {
		token,
		prefillClaim: false,
		params: { model: "claude-sonnet-5-5", max_tokens: 1024, stream: true, ...params },
		betas: [FALLBACK_BETAS[1]],
		betaHeader: FALLBACK_BETAS[1],
		expiresAt: Date.now() + 60_000,
	};
}

describe("Factory Droid native thinking-history boundary", () => {
	it.each([
		["claude-opus-4-5-20251101", "thinkingless", Effort.High, "omitted"],
		["claude-opus-4-5-20251101", "turn-after-user", Effort.High, "omitted"],
		["claude-opus-4-5-20251101", "thinking-led", Effort.High, "enabled"],
		["claude-opus-4-8", "thinkingless", Effort.High, "adaptive"],
		["claude-opus-4-5-20251101", "thinkingless", "off", "omitted"],
	] as const)("%s with %s history at effort %s sends thinking %s", async (id, kind, reasoning, thinkingType) => {
		const { body } = await send(factoryModel(id), reasoning === "off" ? { disableReasoning: true } : { reasoning }, {
			messages: history(kind, { provider: "factory-droid", model: id }),
			tools: readTool,
		});
		expect((body.thinking as { type?: string } | undefined)?.type ?? "omitted").toBe(thinkingType);
		// Only an active budget config that the history no longer leads stops replaying thinking.
		const stripped = reasoning !== "off" && thinkingType === "omitted";
		expect(replayedBlockTypes(body).includes("thinking")).toBe(!stripped);
		expect(replayedBlockTypes(body).includes("redacted_thinking")).toBe(!stripped);
		if (stripped) expect(body.output_config).toEqual({ effort: "high" });
	});

	it("leaves direct Anthropic budget thinking and its history untouched", async () => {
		const model = buildModel({
			id: "claude-opus-4-5",
			name: "Claude Opus 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		streamAnthropic(
			model,
			{ messages: history("thinkingless", { provider: "anthropic", model: model.id }), tools: readTool },
			{
				apiKey: "sk-ant-api-test",
				signal: AbortSignal.abort(),
				thinkingEnabled: true,
				thinkingBudgetTokens: 4096,
				onPayload: payload => resolve(payload as Record<string, unknown>),
			},
		);
		const payload = await promise;
		expect(payload.thinking).toMatchObject({ type: "enabled" });
		expect(replayedBlockTypes(payload)).toEqual(expect.arrayContaining(["thinking", "redacted_thinking"]));
	});

	it.each([
		["claude-opus-4-8", "anthropic"],
		["claude-sonnet-4-6", "vertex_anthropic"],
		["claude-opus-5", "snowflake"],
		["claude-haiku-5-5", "bedrock_anthropic"],
	] as const)("%s via %s at Off sends disabled thinking and replays no thinking", async (id, upstream) => {
		const { body } = await send(
			factoryModel(id, [upstream]),
			{ disableReasoning: true },
			{
				messages: history("thinking-led", { provider: "factory-droid", model: id }),
				tools: readTool,
			},
		);
		expect(body.thinking).toEqual({ type: "disabled" });
		expect(body.output_config).toBeUndefined();
		expect(replayedBlockTypes(body)).not.toContain("thinking");
		expect(replayedBlockTypes(body)).not.toContain("redacted_thinking");
	});

	// Bedrock and Vertex reject `output_config` without the effort beta.
	it.each([
		["anthropic", false],
		["bedrock_anthropic", true],
		["vertex_anthropic", true],
	] as const)(
		"sends Sonnet 5.5 Off via %s as between_tools pinned to high effort, effort beta %p",
		async (upstream, beta) => {
			const request = await send(factoryModel("claude-sonnet-5-5", [upstream]), { disableReasoning: true });
			expect(request.body.thinking).toEqual({ type: "between_tools" });
			expect(request.body.output_config).toEqual({ effort: "high" });
			expect(betas(request).includes("effort-2025-11-24")).toBe(beta);
		},
	);

	it("sends the effort beta when a forfeited Sonnet 5.5 Off redemption rebuilds on Bedrock", async () => {
		const captured: CapturedRequest[] = [];
		const expired = { error: { type: "invalid_request_error", message: "invalid fallback_credit_token expired" } };
		await streamFactoryDroid(factoryModel("claude-sonnet-5-5", ["bedrock_anthropic"]), prompt("hello"), {
			apiKey: WORKOS_TOKEN,
			disableReasoning: true,
			fallbackCreditRedemption: redemption("fct_review", {
				messages: [{ role: "user", content: "hello" }],
				thinking: { type: "between_tools" },
				output_config: { effort: "high" },
			}),
			// An expired token forfeits the redemption; the retry rebuilds a fresh body.
			fetch: failFirst(captured, () => Response.json(expired, { status: 400 })),
		}).result();
		expect(captured).toHaveLength(2);
		const rebuilt = captured[1];
		expect(rebuilt.body.fallback_credit_token).toBeUndefined();
		expect(rebuilt.body.output_config).toEqual({ effort: "high" });
		expect(betas(rebuilt)).toContain("effort-2025-11-24");
	});

	it("builds a fresh request when the redemption expires while the request is prepared", async () => {
		// The first expiry read (at entry) is live; any later read sees it expired, as when preparation outlasts the token.
		let expiryReads = 0;
		const late = redemption("fct_late", { messages: [{ role: "user", content: "saved" }] });
		Object.defineProperty(late, "expiresAt", {
			get: () => (expiryReads++ === 0 ? Date.now() + 60_000 : Date.now() - 1),
		});
		const { captured } = await factoryTurn(
			factoryModel("claude-sonnet-5-5", ["bedrock_anthropic"]),
			anthropicChunks("OK"),
			{
				reasoning: Effort.High,
				fallbackCreditRedemption: late,
			},
		);
		expect(captured).toHaveLength(1);
		expect(captured[0].body.fallback_credit_token).toBeUndefined();
		expect(captured[0].body.messages).not.toEqual([{ role: "user", content: "saved" }]);
	});
});

/** An anthropic-wire turn that calls `name` with `{ path: "a.txt" }`. */
function toolUseChunks(name: string): string[] {
	return [
		anthropicChunks("")[0],
		JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_9", name, input: {} },
		}),
		JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' },
		}),
		JSON.stringify({ type: "content_block_stop", index: 0 }),
		JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
		JSON.stringify({ type: "message_stop" }),
	];
}

const tool = (name: string) => ({ name, description: name, parameters: type({ path: "string" }) });
const wireToolNames = (body: Record<string, unknown>) => (body.tools as { name: string }[]).map(entry => entry.name);
const calledTools = (message: AssistantMessage) =>
	message.content.flatMap(block => (block.type === "toolCall" ? [block.name] : []));

describe("Factory Droid tool names under the usage policy check", () => {
	it("sends Droid names for blocked tools, replayed calls and a forced choice, and returns the caller's names", async () => {
		const model = factoryModel("claude-sonnet-5");
		const replayed: Message[] = [
			{ role: "user", content: "list", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "ls" } }],
				api: "anthropic-messages",
				provider: "factory-droid",
				model: "claude-sonnet-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "toolu_1",
				toolName: "bash",
				content: [{ type: "text", text: "a.txt" }],
				isError: false,
				timestamp: 1,
			},
		];
		const { result, request } = await factoryTurn(
			model,
			toolUseChunks("Create"),
			{ toolChoice: { type: "tool", name: "write" } },
			{ messages: replayed, tools: [tool("read"), tool("write"), tool("bash"), tool("find")] },
		);
		expect(wireToolNames(request.body)).toEqual(["Read", "Create", "Execute", "find"]);
		expect(request.body.tool_choice).toEqual({ type: "tool", name: "Create" });
		expect(JSON.stringify(request.body.messages)).toContain('"name":"Execute"');
		expect(JSON.stringify(request.body.messages)).not.toContain('"name":"bash"');
		expect(calledTools(result)).toEqual(["write"]);
	});

	it("keeps a caller tool already named like a Droid tool apart from the tool it would collide with", async () => {
		const { result, request } = await factoryTurn(
			factoryModel("claude-sonnet-5"),
			toolUseChunks("omp_Read"),
			{},
			{
				messages: [{ role: "user", content: "read", timestamp: 1 }],
				tools: [tool("read"), tool("Read"), tool("Bash")],
			},
		);
		expect(wireToolNames(request.body)).toEqual(["Read", "omp_Read", "omp_Bash"]);
		expect(calledTools(result)).toEqual(["Read"]);
	});
});
