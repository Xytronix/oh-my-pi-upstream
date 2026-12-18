import { afterEach, describe, expect, it } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { applyQueryConstraints, parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-provider-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

interface Seen {
	url?: string;
	headers?: Headers;
	body?: Record<string, unknown>;
}

/** Search through `grounding` on a selected `provider` model whose fetch answers `reply`. */
async function run(
	grounding: WebSearchGrounding,
	model: { provider: string; id: string; api: Api; baseUrl: string; headers?: Record<string, string> },
	reply: unknown | (() => Response),
	overrides: Partial<SearchParams> = {},
) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime(model.provider, KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const seen: Seen = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.headers = new Headers(init?.headers);
		seen.body = JSON.parse(String(init?.body));
		return typeof reply === "function" ? (reply as () => Response)() : Response.json(reply);
	};
	const provider = await getGroundedSearchProvider(grounding);
	const selected = buildModel({
		...model,
		name: model.id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
	const result = provider.search({
		query: "bun runtime release",
		systemPrompt: "Use web search.",
		authStorage,
		modelRegistry,
		model: selected,
		fetch,
		...overrides,
	});
	// Settle here so a rejection is never left unobserved between ticks.
	const outcome = await result.then(
		response => ({ response, error: undefined }),
		(error: unknown) => ({ response: undefined, error }),
	);
	return { ...outcome, seen, available: provider.isAvailable(authStorage, selected) };
}

describe("Mistral Conversations web_search grounding", () => {
	const model = {
		provider: "mistral",
		id: "mistral-medium-latest",
		api: "openai-completions" as const,
		baseUrl: "https://api.mistral.example/v1",
	};

	it("sends the web_search tool to /conversations and maps tool_reference chunks", async () => {
		// Output shape from https://docs.mistral.ai/studio/agents/agent-tools/websearch
		const reply = {
			conversation_id: "conv_1",
			outputs: [
				{ type: "tool.execution", name: "web_search", object: "entry", id: "tool_exec_1" },
				{
					type: "message.output",
					model: "mistral-medium-latest",
					role: "assistant",
					content: [
						{ type: "text", text: "Bun 2 shipped" },
						{
							type: "tool_reference",
							tool: "web_search",
							title: "Bun blog",
							url: "https://bun.sh/blog",
							source: "brave",
						},
						{
							type: "tool_reference",
							tool: "web_search",
							title: "Dup",
							url: "https://bun.sh/blog",
							source: "brave",
						},
						{ type: "text", text: "." },
					],
				},
			],
			usage: { prompt_tokens: 188, completion_tokens: 55, total_tokens: 7355, connectors: { web_search: 1 } },
		};
		const { response, seen, available } = await run("mistral", model, reply, {
			query: "bun release site:bun.sh",
			maxOutputTokens: 500,
		});

		expect(available).toBe(true);
		expect(seen.url).toBe("https://api.mistral.example/v1/conversations");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({
			model: "mistral-medium-latest",
			inputs: "bun release site:bun.sh",
			instructions: "Use web search.",
			tools: [{ type: "web_search" }],
			store: false,
			completion_args: { max_tokens: 500 },
		});
		expect(response).toMatchObject({
			provider: "mistral",
			answer: "Bun 2 shipped.",
			sources: [{ title: "Bun blog", url: "https://bun.sh/blog" }],
			citations: [{ title: "Bun blog", url: "https://bun.sh/blog" }],
			usage: { inputTokens: 188, outputTokens: 55, totalTokens: 7355, searchRequests: 1 },
			requestId: "conv_1",
		});
	});

	it("rejects a body without outputs", async () => {
		const { error } = await run("mistral", model, { object: "conversation.response" });
		expect(error).toMatchObject({ provider: "mistral", status: 502 });
	});
});

describe("Groq browser_search grounding", () => {
	const model = {
		provider: "groq",
		id: "openai/gpt-oss-120b",
		api: "openai-completions" as const,
		baseUrl: "https://api.groq.example/openai/v1",
	};

	it("forces browser_search with low effort and maps executed_tools results", async () => {
		// Field names from groq-sdk ChatCompletionMessage.ExecutedTool.
		const reply = {
			id: "chatcmpl-1",
			model: "openai/gpt-oss-120b",
			choices: [
				{
					message: {
						role: "assistant",
						content: "Bun 2 shipped.",
						executed_tools: [
							{
								index: 0,
								type: "browser.search",
								arguments: '{"query":"bun"}',
								search_results: {
									results: [
										{ title: "Bun blog", url: "https://bun.sh/blog", content: "Bun 2 notes", score: 0.9 },
										{ title: "Not http", url: "ftp://bun.sh/x" },
									],
								},
							},
							{
								index: 1,
								type: "browser.open",
								arguments: "{}",
								browser_results: [{ title: "Release", url: "https://github.com/oven-sh/bun/releases" }],
							},
						],
					},
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		};
		const { response, seen } = await run("groq", model, reply);

		expect(seen.url).toBe("https://api.groq.example/openai/v1/chat/completions");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toMatchObject({
			model: "openai/gpt-oss-120b",
			tools: [{ type: "browser_search" }],
			tool_choice: "required",
			reasoning_effort: "low",
			stream: false,
		});
		expect(response?.sources).toEqual([
			{ title: "Bun blog", url: "https://bun.sh/blog", snippet: "Bun 2 notes" },
			{ title: "Release", url: "https://github.com/oven-sh/bun/releases" },
		]);
		expect(response).toMatchObject({ provider: "groq", answer: "Bun 2 shipped.", usage: { searchRequests: 1 } });
	});

	/** A completion whose `executed_tools` are `tools`. */
	const completion = (tools: object[]) => ({
		id: "chatcmpl-2",
		choices: [{ message: { role: "assistant", content: "answer", executed_tools: tools } }],
	});

	it("caps sources after scope so an in-scope hit past the cap survives", async () => {
		const reply = completion([
			{
				type: "browser.search",
				search_results: {
					results: [
						{ title: "Off", url: "https://other.test/a" },
						{ title: "On", url: "https://example.com/b" },
					],
				},
			},
		]);
		const { response } = await run("groq", model, reply, { query: "site:example.com bun", numSearchResults: 1 });
		expect(response?.sources.map(source => source.url)).toEqual(["https://other.test/a", "https://example.com/b"]);
	});

	it("counts only constraint matches toward the cap so a matching intitle:/filetype: hit past it survives", async () => {
		const cases = [
			{
				query: "intitle:release bun",
				results: [
					{ title: "Bun blog", url: "https://bun.sh/a" },
					{ title: "Bun release notes", url: "https://bun.sh/b" },
				],
				expected: "https://bun.sh/b",
			},
			{
				query: "site:bun.sh filetype:pdf bun",
				results: [
					{ title: "Page", url: "https://bun.sh/a.html" },
					{ title: "Paper", url: "https://bun.sh/b.pdf" },
				],
				expected: "https://bun.sh/b.pdf",
			},
		];
		for (const { query, results, expected } of cases) {
			const reply = completion([{ type: "browser.search", search_results: { results } }]);
			const { response } = await run("groq", model, reply, { query, numSearchResults: 1 });
			// The orchestrator's constraint pass over what the provider returned.
			const filtered = applyQueryConstraints(response?.sources ?? [], parseSearchQuery(query));
			expect({ urls: filtered.sources.map(source => source.url), dropped: filtered.dropped }).toEqual({
				urls: [expected],
				dropped: [],
			});
		}
	});

	it("counts executed search actions by name, not by tool category", async () => {
		// Shape from LiteLLM's EXECUTED_TOOLS_THREE_SEARCHES_TWO_OPENS Groq fixture.
		const reply = completion([
			{ name: "browser.search", type: "browser_search" },
			{ name: "browser.open", type: "function" },
			{ name: "browser.search", type: "browser_search" },
			{ type: "browser_search" },
			{ name: "browser.open", type: "browser_search" },
			{ name: "browser.find", type: "browser.find" },
			{ type: "browser.search", search_results: { results: [{ title: "Bun", url: "https://bun.sh/" }] } },
		]);
		const { response } = await run("groq", model, reply);
		expect(response?.usage?.searchRequests).toBe(4);
	});

	it("is unavailable on a regional Groq endpoint and refuses an explicit search there before sending", async () => {
		const reply = completion([]);
		const regional = await run("groq", { ...model, baseUrl: "https://eu.groq.com/openai/v1" }, reply);
		const global = await run("groq", { ...model, baseUrl: "https://api.groq.com/openai/v1" }, reply);
		expect(regional.available).toBe(false);
		expect(regional.seen.url).toBeUndefined();
		expect(regional.error).toMatchObject({ provider: "groq", status: 400 });
		expect(global.available).toBe(true);
	});

	it("keeps the default cap for a zero or fractional result count", async () => {
		const urls = Array.from({ length: 3 }, (_, i) => ({ title: `R${i}`, url: `https://bun.sh/${i}` }));
		const reply = completion([{ type: "browser.search", search_results: { results: urls } }]);
		const zero = await run("groq", model, reply, { numSearchResults: 0 });
		const fractional = await run("groq", model, reply, { numSearchResults: 1.5 });
		expect(zero.response?.sources).toHaveLength(3);
		expect(fractional.response?.sources).toHaveLength(1);
	});

	it("classifies a 401 as an authorization failure", async () => {
		const { error } = await run("groq", model, () => new Response("invalid api key", { status: 401 }));
		expect(error).toMatchObject({ provider: "groq", status: 401 });
	});
});

describe("Venice web search grounding", () => {
	const model = {
		provider: "venice",
		id: "venice-uncensored",
		api: "openai-completions" as const,
		baseUrl: "https://api.venice.example/api/v1",
	};

	it("posts query and clamped limit to /augment/search", async () => {
		// WebSearchRequest/WebSearchResponse from Venice's OpenAPI spec.
		const reply = {
			query: "bun runtime release",
			results: [{ title: "Bun", url: "https://bun.sh/", content: "fast runtime", date: "2026-11-01" }],
		};
		const { response, seen } = await run("venice", { ...model, headers: { "X-Proxy-Token": "proxy" } }, reply, {
			numSearchResults: 50,
		});

		expect(seen.url).toBe("https://api.venice.example/api/v1/augment/search");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.headers?.get("x-proxy-token")).toBe("proxy");
		expect(seen.body).toEqual({ query: "bun runtime release", limit: 20 });
		expect(response?.sources).toEqual([
			{ title: "Bun", url: "https://bun.sh/", snippet: "fast runtime", publishedDate: "2026-11-01" },
		]);
	});

	it("rejects a query over 400 characters before sending it", async () => {
		const query = `${"bun ".repeat(100)}site:bun.sh`;
		const { error, seen } = await run("venice", model, { results: [] }, { query });
		expect(seen.url).toBeUndefined();
		expect(error).toMatchObject({ provider: "venice", status: 400 });
	});

	it("maps a non-OK status to a SearchProviderError with that status", async () => {
		const { error } = await run("venice", model, () => new Response("upstream down", { status: 503 }));
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "venice", status: 503 });
	});

	it("rejects a payload without a results array", async () => {
		const { error } = await run("venice", model, { query: "bun runtime release" });
		expect(error).toMatchObject({ provider: "venice", status: 502 });
	});

	it("strips date bounds from the query text sent to the Brave backend", async () => {
		const reply = { results: [{ title: "Bun", url: "https://bun.sh/" }] };
		const { seen } = await run("venice", model, reply, {
			query: "bun release notes after:2026-11-01 before:2026-12-01",
		});
		expect(seen.body).toMatchObject({ query: "bun release notes" });
	});

	it("sends an integer limit for a fractional result count", async () => {
		const { seen } = await run("venice", model, { results: [] }, { numSearchResults: 2.5 });
		expect(seen.body).toMatchObject({ limit: 2 });
	});
});
