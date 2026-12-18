import { afterAll, describe, expect, test } from "bun:test";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { transformRequestBody } from "../src/providers/openai-codex/request-transformer";
import { resolveOpenAICompatPolicy } from "../src/providers/openai-shared";
import { normalizeManualReasoningModel } from "../src/reasoning-selection";
import type { MuseCodeCredential } from "../src/registry/oauth/muse-code";
import type { Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSelectableEfforts, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const captures: { path: string; body: Record<string, unknown> }[] = [];

function sse(events: unknown[]): Response {
	return new Response(
		events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

const completedMessage = {
	id: "msg-loopback",
	type: "message",
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text: "ok", annotations: [] }],
};
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const path = new URL(request.url).pathname;
		const body = await request.json();
		if (!isRecord(body)) return new Response("Expected request object", { status: 400 });
		captures.push({ path, body });
		if (path.endsWith("/responses")) {
			return sse([
				{ type: "response.created", response: { id: "resp-loopback", status: "in_progress", output: [] } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...completedMessage, status: "in_progress", content: [] },
				},
				{
					type: "response.content_part.added",
					item_id: completedMessage.id,
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{
					type: "response.output_text.delta",
					item_id: completedMessage.id,
					output_index: 0,
					content_index: 0,
					delta: "ok",
				},
				{ type: "response.output_item.done", output_index: 0, item: completedMessage },
				{
					type: "response.completed",
					response: {
						id: "resp-loopback",
						status: "completed",
						output: [completedMessage],
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					},
				},
			]);
		}
		if (path.endsWith("/messages")) {
			const events = [
				{
					type: "message_start",
					message: {
						id: "msg-loopback",
						type: "message",
						role: "assistant",
						model: "opaque-chat",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 1 },
				},
				{ type: "message_stop" },
			];
			return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		}
		if (path.includes(":streamGenerateContent")) {
			const response = {
				candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
			};
			return sse(["request" in body ? { response, responseId: "cca-loopback" } : response]);
		}
		if (path.endsWith("/api/chat")) {
			return new Response(
				JSON.stringify({
					model: "opaque-chat",
					message: { role: "assistant", content: "ok" },
					done: true,
					done_reason: "stop",
					prompt_eval_count: 1,
					eval_count: 1,
				}) + "\n",
				{ headers: { "content-type": "application/x-ndjson" } },
			);
		}
		return sse([
			{
				id: "chatcmpl-loopback",
				object: "chat.completion.chunk",
				created: 0,
				model: "opaque-chat",
				choices: [{ index: 0, delta: { content: "ok" } }],
			},
			{
				id: "chatcmpl-loopback",
				object: "chat.completion.chunk",
				created: 0,
				model: "opaque-chat",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			},
			"[DONE]",
		]);
	},
});
afterAll(() => server.stop(true));

// This is real HTTP, not a fetch stub; reject every non-loopback destination.
const loopbackFetch: FetchImpl = Object.assign(
	async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== `http://127.0.0.1:${server.port}`)
			throw new Error(`Smoke forbids non-loopback request ${url.origin}`);
		return fetch(input, init);
	},
	{ preconnect: fetch.preconnect },
);

// Vertex owns a fixed native origin; only its final network destination is
// redirected to the loopback socket. The SDK's URL, headers and body are real.
const vertexLoopbackFetch: FetchImpl = Object.assign(
	async (input: string | URL | Request, init?: RequestInit) => {
		const nativeUrl = new URL(input instanceof Request ? input.url : String(input));
		if (nativeUrl.protocol !== "https:" || !/^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/.test(nativeUrl.hostname))
			throw new Error("Unexpected Vertex native destination");
		const target = new URL(nativeUrl.pathname + nativeUrl.search, `http://127.0.0.1:${server.port}`);
		if (input instanceof Request) return fetch(new Request(target.href, input), init);
		return fetch(target.href, init);
	},
	{ preconnect: fetch.preconnect },
);

function unknown<TApi extends Api>(api: TApi, overrides: Partial<ModelSpec<TApi>> = {}) {
	return buildModel({
		id: "opaque-chat",
		name: "Opaque chat",
		api,
		provider: "manual-loopback",
		baseUrl: `http://127.0.0.1:${server.port}${api === "ollama-chat" ? "" : "/v1"}`,
		reasoning: false,
		reasoningEffortSupport: "unknown",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 65_536,
		...overrides,
	});
}

async function capture(api: Api, effort: Effort | undefined, reasoning = false) {
	const model = unknown(api, { reasoning });
	const before = captures.length;
	const snapshot = JSON.stringify(model);
	const apiKey =
		api === "google-gemini-cli"
			? JSON.stringify({ token: "loopback-only", projectId: "loopback-project" })
			: "loopback-only";
	const result = await completeSimple(model, context, {
		apiKey,
		fetch: api === "google-vertex" ? vertexLoopbackFetch : loopbackFetch,
		reasoning: effort,
		maxTokens: 1024,
	});
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(captures.length).toBe(before + 1);
	expect(model.thinking).toBeUndefined();
	expect(model.reasoning).toBe(reasoning);
	expect(getSupportedEfforts(model)).toEqual([]);
	expect(JSON.stringify(model)).toBe(snapshot);
	return captures[before]!.body;
}

describe("explicit unknown efforts reach real provider-native loopback requests", () => {
	for (const reasoning of [false, true]) {
		for (const api of ["openai-completions", "openai-responses"] as const) {
			test(`${api} sends all six manual tiers with reasoning=${reasoning}, without mutating metadata`, async () => {
				for (const effort of STANDARD_EFFORTS) {
					const body = await capture(api, effort, reasoning);
					if (api === "openai-completions") expect(body.reasoning_effort).toBe(effort);
					else expect(body.reasoning).toMatchObject({ effort });
					expect(body.model).toBe("opaque-chat");
				}
			});
		}
	}
	for (const provider of ["meta", "muse-code"] as const) {
		test(`${provider} unverified ladders remain off by default and send every explicitly selected tier`, async () => {
			const model = unknown("openai-responses", {
				provider,
				reasoningEffortSupport: undefined,
			});
			expect(model.thinking).toMatchObject({ efforts: STANDARD_EFFORTS, unverified: true });
			const snapshot = JSON.stringify(model);
			const apiKey =
				provider === "muse-code"
					? JSON.stringify({
							oauthAccessToken: "meta-account-access",
							apiKey: "LLM|loopback-only",
						} satisfies MuseCodeCredential)
					: "loopback-only";
			await using temp = await TempDir.create("@unknown-effort-capability-");
			let verified = false;
			for (const effort of [undefined, ...STANDARD_EFFORTS]) {
				const index = captures.length;
				const result = await completeSimple(model, context, {
					apiKey,
					fetch: loopbackFetch,
					reasoning: effort,
					thinkingCapabilityDbPath: temp.join("models.db"),
				});
				expect(result.stopReason, result.errorMessage).toBe("stop");
				// The first explicit tier verifies the ladder once: every tier plus a neutral
				// control. Its result is cached, so later tiers send only their own request.
				const probes = effort !== undefined && !verified ? STANDARD_EFFORTS.length + 1 : 0;
				if (effort !== undefined) verified = true;
				expect(captures.length).toBe(index + probes + 1);
				const body = captures.at(-1)!.body;
				if (effort === undefined) expect(body.reasoning).toBeUndefined();
				else expect(body.reasoning).toMatchObject({ effort });
				expect(JSON.stringify(model)).toBe(snapshot);
			}
		});
	}

	test("manual efforts retain established native mappings without changing unknown metadata", async () => {
		for (const api of [
			"openai-completions",
			"openai-responses",
			"anthropic-messages",
			"google-generative-ai",
		] as const) {
			const model = unknown(api);
			const snapshot = JSON.stringify(model);
			const before = captures.length;
			const result = await completeSimple(model, context, {
				apiKey: "loopback-only",
				fetch: loopbackFetch,
				reasoning: Effort.High,
			});
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(captures.length).toBe(before + 1);
			const body = captures[before]!.body;
			if (api === "openai-completions") expect(body.reasoning_effort).toBe("high");
			else if (api === "openai-responses") expect(body.reasoning).toMatchObject({ effort: "high" });
			else if (api === "anthropic-messages")
				expect(body.thinking).toMatchObject({ type: "enabled", budget_tokens: 16384 });
			else expect(body.generationConfig).toMatchObject({ thinkingConfig: { thinkingBudget: 16384 } });
			expect(JSON.stringify(model)).toBe(snapshot);
			expect(getSupportedEfforts(model)).toEqual([]);
		}
	});

	test("direct completion/response provider entrypoints honor unknown manual selection too", async () => {
		for (const effort of STANDARD_EFFORTS) {
			let index = captures.length;
			const completion = await streamOpenAICompletions(unknown("openai-completions"), context, {
				apiKey: "loopback-only",
				fetch: loopbackFetch,
				reasoning: effort,
			}).result();
			expect(completion.stopReason, completion.errorMessage).toBe("stop");
			expect(captures[index]!.body.reasoning_effort).toBe(effort);
			index = captures.length;
			const response = await streamOpenAIResponses(unknown("openai-responses"), context, {
				apiKey: "loopback-only",
				fetch: loopbackFetch,
				reasoning: effort,
			}).result();
			expect(response.stopReason, response.errorMessage).toBe("stop");
			expect(captures[index]!.body.reasoning).toMatchObject({ effort });
		}
	});

	test("Anthropic budget and Ollama mappings stay established, rather than guessing model IDs", async () => {
		const anthropicBudgets = [1024, 4096, 8192, 16384, 32768, 32768];
		const ollamaValues = ["low", "low", "medium", "high", "high", "max"];
		for (let index = 0; index < STANDARD_EFFORTS.length; index++) {
			const effort = STANDARD_EFFORTS[index]!;
			const anthropic = await capture("anthropic-messages", effort);
			expect(anthropic.thinking).toMatchObject({ type: "enabled", budget_tokens: anthropicBudgets[index] });
			const ollama = await capture("ollama-chat", effort);
			expect(ollama.think).toBe(ollamaValues[index]);
		}
	});

	test("Google unverified manual tiers send the existing concrete budget ladder, not dynamic -1 for every choice", async () => {
		const budgets = [1024, 4096, 8192, 16384, 24575, 32768];
		for (let index = 0; index < STANDARD_EFFORTS.length; index++) {
			const body = await capture("google-generative-ai", STANDARD_EFFORTS[index]!);
			expect(body.generationConfig).toMatchObject({
				thinkingConfig: { thinkingBudget: budgets[index], includeThoughts: true },
			});
		}
	});

	test("Cloud Code Assist and Vertex native requests retain every selected generic budget", async () => {
		const budgets = [1024, 4096, 8192, 16384, 24575, 32768];
		for (let index = 0; index < STANDARD_EFFORTS.length; index++) {
			const cca = await capture("google-gemini-cli", STANDARD_EFFORTS[index]!);
			expect(cca).toMatchObject({
				project: "loopback-project",
				model: "opaque-chat",
				request: {
					generationConfig: { thinkingConfig: { thinkingBudget: budgets[index], includeThoughts: true } },
				},
			});
			const vertex = await capture("google-vertex", STANDARD_EFFORTS[index]!);
			expect(vertex.generationConfig).toMatchObject({
				thinkingConfig: { thinkingBudget: budgets[index], includeThoughts: true },
			});
		}
	});

	test("authored conditional vetoes and unrepresentable budgets fail before any native request", async () => {
		const before = captures.length;
		for (const conditional of [{ supportsReasoningEffort: false }, { omitReasoningEffort: true }]) {
			const model = unknown("openai-completions", { compat: { whenThinking: conditional } });
			expect(getSelectableEfforts(model)).toEqual([]);
			await expect(
				completeSimple(model, context, { apiKey: "loopback-only", fetch: loopbackFetch, reasoning: Effort.Max }),
			).rejects.toThrow(/cannot be selected/);
		}
		const model = unknown("openai-completions");
		expect(() =>
			resolveOpenAICompatPolicy(model, {
				endpoint: "chat-completions",
				reasoning: Effort.Max,
				compat: { ...model.compat, supportsReasoningEffort: false },
			}),
		).toThrow(/explicit transport compatibility veto/);
		await expect(
			completeSimple(unknown("anthropic-messages", { maxTokens: 512 }), context, {
				apiKey: "loopback-only",
				fetch: loopbackFetch,
				reasoning: Effort.Max,
			}),
		).rejects.toThrow(/Cannot represent unverified thinking effort max.*output cap/);
		for (const api of ["google-generative-ai", "google-gemini-cli"] as const) {
			await expect(
				completeSimple(unknown(api), context, {
					apiKey: "loopback-only",
					fetch: loopbackFetch,
					reasoning: Effort.Max,
					thinkingBudgets: { max: 0 },
				}),
			).rejects.toThrow(/Cannot represent unverified thinking effort max/);
		}
		expect(captures.length).toBe(before);
	});

	test("no effort and disabled/auto requests remain conservative", async () => {
		for (const reasoning of [false, true]) {
			for (const api of ["openai-completions", "openai-responses"] as const) {
				const body = await capture(api, undefined, reasoning);
				expect(body.reasoning_effort).toBeUndefined();
				expect(body.reasoning).toBeUndefined();
				const model = unknown(api, { reasoning });
				const index = captures.length;
				const result = await completeSimple(model, context, {
					apiKey: "loopback-only",
					fetch: loopbackFetch,
					disableReasoning: true,
				});
				expect(result.stopReason).toBe("stop");
				expect(captures[index]!.body.reasoning_effort).toBeUndefined();
				expect(captures[index]!.body.reasoning).toBeUndefined();
			}
		}
	});

	test("retains established effort remaps and Codex wire values without declaring support", async () => {
		const model = unknown("openai-completions", {
			compat: { reasoningEffortMap: { minimal: "low", xhigh: "high", max: "high" } },
		});
		for (const [effort, wire] of [
			[Effort.Minimal, "low"],
			[Effort.XHigh, "high"],
			[Effort.Max, "high"],
		] as const) {
			const policy = resolveOpenAICompatPolicy(model, { endpoint: "chat-completions", reasoning: effort });
			expect(policy.reasoning.wireEffort).toBe(wire);
		}
		const codex = unknown("openai-codex-responses");
		for (const effort of STANDARD_EFFORTS) {
			const body = await transformRequestBody(
				{ model: codex.id, input: [{ role: "user", content: "hello" }] },
				codex,
				{ reasoningEffort: effort },
			);
			expect(body.reasoning?.effort).toBe(effort);
		}
		expect(getSupportedEfforts(codex)).toEqual([]);
		expect(getSelectableEfforts(codex)).toEqual(STANDARD_EFFORTS);
	});

	test("fails clearly before dispatch for unknown transports and authored native wire vetoes", () => {
		const before = captures.length;
		const custom = unknown("opaque-agent-wire");
		expect(() => normalizeManualReasoningModel(custom, Effort.Max)).toThrow(
			/Cannot represent unverified thinking effort max.*opaque-agent-wire/,
		);
		const veto = { ...unknown("openai-completions"), compatConfig: { supportsReasoningEffort: false } };
		expect(() => normalizeManualReasoningModel(veto, Effort.Max)).toThrow(/cannot be selected/);
		const model = unknown("openai-responses");
		expect(() =>
			resolveOpenAICompatPolicy(model, { endpoint: "responses", reasoning: Effort.Max, omitReasoningEffort: true }),
		).toThrow(/Cannot represent unverified thinking effort max/);
		expect(captures.length).toBe(before);
	});
	test("offline materialization with omitted compatConfig preserves unknown manual requests, not resolved-default vetoes", async () => {
		const temp = TempDir.createSync("omp-unknown-effort-cache-");
		try {
			const seed = unknown("openai-completions");
			expect(seed.compatConfig).toBeUndefined();
			expect(JSON.stringify(seed)).not.toContain('"compatConfig"');
			const dbPath = temp.path() + "/models.db";
			writeModelCache("manual-loopback", Date.now(), [seed], true, "", dbPath);
			const cached = readModelCache<"openai-completions">("manual-loopback", 60_000, Date.now, dbPath)?.models[0];
			if (!cached) throw new Error("Unknown cached model missing");
			expect("identity" in cached).toBe(true);
			expect(cached.compatConfig).toBeUndefined();
			expect(cached.compat.supportsReasoningEffort).toBe(false);
			expect(getSupportedEfforts(cached)).toEqual([]);
			expect(getSelectableEfforts(cached)).toEqual(STANDARD_EFFORTS);
			const index = captures.length;
			const result = await streamOpenAICompletions(cached, context, {
				apiKey: "loopback-only",
				fetch: loopbackFetch,
				reasoning: Effort.Max,
			}).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(captures[index]!.body.reasoning_effort).toBe(Effort.Max);
		} finally {
			temp.removeSync();
		}
	});
});
