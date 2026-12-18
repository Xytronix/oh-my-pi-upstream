import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import {
	PerplexityProvider,
	type PerplexitySearchParams,
	searchPerplexity,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/perplexity";
import { getAvailableAuthMethods } from "@oh-my-pi/pi-coding-agent/web/search/providers/perplexity-auth";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// Gateway resolution falls back to the user mcp.json; keep the developer's own out of these tests.
const isolatedAgentDir = TempDir.createSync("@pi-perplexity-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

const AGENT_URL = "https://api.perplexity.ai/v1/agent";
const SEARCH_URL = "https://api.perplexity.ai/search";
const ASK_URL = "https://www.perplexity.ai/rest/sse/perplexity_ask";
const ENV_KEYS = [
	"PERPLEXITY_API_KEY",
	"PPLX_API_KEY",
	"OPENROUTER_API_KEY",
	"PERPLEXITY_COOKIES",
	"PI_PERPLEXITY_API_MODEL",
	"PI_PERPLEXITY_MODEL",
	"BIFROST_MCP_ENDPOINT",
	"BIFROST_MCP_URL",
	"BIFROST_MCP_API_KEY",
	"BIFROST_API_KEY",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

type Kind = "env" | "oauth";

/** Auth storage with an optional OAuth bearer, stored keys, and credential origins per provider. */
function auth(
	opts: { oauth?: string; keys?: Record<string, string>; sources?: Record<string, Kind> } = {},
): AuthStorage {
	return {
		oauth: { access: async () => (opts.oauth ? { accessToken: opts.oauth } : undefined) },
		keys: {
			get: async (provider: string) => opts.keys?.[provider],
			source: (provider: string) => {
				const kind = opts.sources?.[provider];
				return kind ? { kind, concrete: true } : undefined;
			},
		},
		limits: { rotate: async () => ({ switched: false }) },
	} as unknown as AuthStorage;
}

// API-key path only: env-backed (not OAuth) keys, so the direct api-key config must be emitted.
function apiKeyAuth(): AuthStorage {
	const keys: Record<string, string> = {};
	if (process.env.PERPLEXITY_API_KEY) keys.perplexity = process.env.PERPLEXITY_API_KEY;
	if (process.env.OPENROUTER_API_KEY) keys.openrouter = process.env.OPENROUTER_API_KEY;
	return auth({ keys, sources: Object.fromEntries(Object.keys(keys).map(provider => [provider, "env" as const])) });
}
// OAuth bearer with no `.`-delimited exp claim: treated as non-expiring.
const oauthAuth = auth({ oauth: "test-oauth-token", sources: { perplexity: "oauth" } });
const anonymousAuth = auth();

function sse(events: unknown[], done = true): Response {
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

interface Seen {
	urls: string[];
	body?: Record<string, unknown>;
	headers?: Headers;
}

/** A fetch routing exact URLs to responders (anything else is a 500), recording requests. */
function route(routes: Record<string, () => Response | Promise<Response>>): { fetch: FetchImpl; seen: Seen } {
	const seen: Seen = { urls: [] };
	const fetch: FetchImpl = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		seen.urls.push(url);
		const respond = routes[url];
		if (!respond) return new Response("not mocked", { status: 500 });
		if (init?.body) seen.body = JSON.parse(init.body as string);
		seen.headers = new Headers(init?.headers);
		return respond();
	};
	return { fetch, seen };
}

/** A non-streaming Agent API response, shaped after the documented `web_search` output. */
function agentResponse(overrides: Record<string, unknown> = {}) {
	return {
		id: "resp_8f2c",
		object: "response",
		created_at: 1_795_000_000,
		status: "completed",
		model: "perplexity/sonar",
		effort: "low@2026-11-18.0",
		output: [
			{
				type: "search_results",
				queries: ["quic vs tcp latency"],
				results: [
					{
						id: 1,
						url: "https://example.com/quic",
						title: "QUIC explained",
						snippet: "QUIC runs over UDP.",
						date: "2026-05-01",
						last_updated: "2026-05-01",
						source: "web",
					},
					{ id: 2, url: "https://example.org/tcp", title: "", snippet: "", date: null, source: "web" },
				],
			},
			{
				type: "message",
				id: "msg_1",
				status: "completed",
				role: "assistant",
				content: [
					{
						type: "output_text",
						text: "QUIC avoids head-of-line blocking [1].",
						annotations: [
							{
								type: "url_citation",
								url: "https://example.com/quic",
								title: "QUIC explained",
								start_index: 0,
								end_index: 37,
							},
						],
					},
				],
			},
		],
		usage: {
			input_tokens: 1200,
			output_tokens: 300,
			total_tokens: 1500,
			tool_calls_details: { search_web: { invocation: 1 } },
		},
		...overrides,
	};
}

/** The ask endpoint's final event: an answer plus web results. */
function askEvent(
	overrides: Record<string, unknown> = {},
	answer = "OAuth answer",
	webResults: unknown[] = [{ name: "T", url: "https://example.com", snippet: "s" }],
) {
	return {
		final: true,
		display_model: "turbo",
		uuid: "req-oauth",
		blocks: [
			{ intended_usage: "ask_text", markdown_block: { answer } },
			...(webResults.length
				? [{ intended_usage: "web_results", web_result_block: { web_results: webResults } }]
				: []),
		],
		...overrides,
	};
}

/** The anonymous ask endpoint's final event, carrying `payload` as its FINAL step's answer. */
function anonymousEvent(payload: Record<string, unknown>) {
	return {
		final: true,
		display_model: "turbo",
		uuid: "req-anon",
		text: JSON.stringify([{ step_type: "FINAL", content: { answer: JSON.stringify(payload) }, uuid: "" }]),
	};
}

describe("Perplexity API-key agent mode request shape", () => {
	beforeEach(() => {
		process.env.PERPLEXITY_API_KEY = "test-key";
	});

	async function apiSearch(params: Partial<PerplexitySearchParams> = {}, body: unknown = agentResponse()) {
		const { fetch, seen } = route({ [AGENT_URL]: () => Response.json(body) });
		const response = await searchPerplexity({
			query: "quic vs tcp",
			authStorage: apiKeyAuth(),
			fetch,
			search_mode: "agent",
			...params,
		});
		return { response, body: seen.body, seen };
	}

	it("posts the default request to the Agent API with the low effort level, never a Sonar model", async () => {
		const { body, seen } = await apiSearch();
		expect(seen.urls).toEqual([AGENT_URL]);
		expect(seen.headers?.get("authorization")).toBe("Bearer test-key");
		expect(body).toEqual({
			effort: "low",
			input: "quic vs tcp",
			tools: [{ type: "web_search", max_results: 20 }],
			max_output_tokens: 8192,
			temperature: 0.2,
			language_preference: "en",
		});
	});

	it("maps a configured legacy Sonar model onto its effort level and caps max_results", async () => {
		process.env.PI_PERPLEXITY_API_MODEL = "sonar-pro";
		const { body } = await apiSearch({ num_search_results: 80 });
		expect(body?.effort).toBe("fast");
		expect(body).not.toHaveProperty("model");
		expect(body?.tools).toEqual([{ type: "web_search", max_results: 50 }]);
	});

	it("sends a provider/model id as model with the web_search tool and the system prompt as instructions", async () => {
		const { body } = await apiSearch({ api_model: "openai/gpt-5.6-terra", system_prompt: "Cite sources." });
		expect(body).toMatchObject({
			model: "openai/gpt-5.6-terra",
			instructions: "Cite sources.",
			tools: [{ type: "web_search" }],
		});
		expect(body).not.toHaveProperty("effort");
	});

	it("rejects an unrecognized model name before calling the API", async () => {
		const { fetch, seen } = route({ [AGENT_URL]: () => Response.json(agentResponse()) });
		await expect(
			searchPerplexity({ query: "q", api_model: "gpt-4o", authStorage: apiKeyAuth(), fetch, search_mode: "agent" }),
		).rejects.toThrow(/Unsupported Perplexity API model "gpt-4o"/);
		expect(seen.urls).toEqual([]);
	});

	it("maps site:/-site:/after: directives onto web_search filters and strips them from the input", async () => {
		const { body } = await apiSearch({
			query: "rust site:docs.rs -site:reddit.com after:2024-06-01",
			search_recency_filter: "month",
		});
		expect(body?.input).toBe("rust");
		// Absolute date bounds take precedence over recency.
		expect(body?.tools).toEqual([
			{
				type: "web_search",
				max_results: 20,
				filters: { search_domain_filter: ["docs.rs", "-reddit.com"], search_after_date_filter: "6/1/2024" },
			},
		]);
	});

	it("parses the answer, search results, citations, queries, and usage from the response", async () => {
		const { response } = await apiSearch();
		expect(response).toEqual({
			provider: "perplexity",
			authMode: "api_key",
			answer: "QUIC avoids head-of-line blocking [1].",
			sources: [
				{
					title: "QUIC explained",
					url: "https://example.com/quic",
					snippet: "QUIC runs over UDP.",
					publishedDate: "2026-05-01",
					ageSeconds: expect.any(Number),
				},
				{ title: "https://example.org/tcp", url: "https://example.org/tcp" },
			],
			citations: [{ url: "https://example.com/quic", title: "QUIC explained" }],
			searchQueries: ["quic vs tcp latency"],
			usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, searchRequests: 1 },
			model: "perplexity/sonar",
			requestId: "resp_8f2c",
		});
	});

	it("fails a response with neither an answer nor sources instead of returning an empty success", async () => {
		await expect(apiSearch({}, agentResponse({ output: [] }))).rejects.toThrow(/no answer and no sources/);
	});

	it("never bills an OpenRouter key when the direct Perplexity call fails", async () => {
		process.env.OPENROUTER_API_KEY = "openrouter-test-key";
		const { fetch, seen } = route({ [AGENT_URL]: () => new Response("direct failed", { status: 400 }) });
		await expect(
			searchPerplexity({ query: "q", authStorage: apiKeyAuth(), fetch, explicit: true, search_mode: "agent" }),
		).rejects.toThrow();
		expect(seen.urls).toEqual([AGENT_URL]);
	});

	it("rejects with the classified upstream error instead of a generic 401 when the only method fails", async () => {
		const { fetch } = route({
			[AGENT_URL]: () => Response.json({ error: { message: "credits exhausted" } }, { status: 402 }),
		});
		await expect(
			searchPerplexity({ query: "q", authStorage: apiKeyAuth(), fetch, search_mode: "agent" }),
		).rejects.toThrow(/credits exhausted/);
	});
});

/** A Search API response shaped after the documented `POST /search` schema. */
function searchApiResponse(overrides: Record<string, unknown> = {}) {
	return {
		id: "f5b2dc0f-0b81-4a70-b8b0-10be52b8ce08",
		results: [
			{
				title: "QUIC explained",
				url: "https://example.com/quic",
				snippet: "QUIC runs over UDP.",
				date: "2026-05-01",
				last_updated: "2026-05-02",
			},
			{ title: "", url: "https://example.org/tcp", snippet: "", last_updated: "2026-04-01" },
			{ title: "Duplicate", url: "https://example.com/quic", snippet: "again" },
			{ title: "No URL", snippet: "dropped" },
		],
		...overrides,
	};
}

describe("Perplexity API-key Search API modes", () => {
	beforeEach(() => {
		process.env.PERPLEXITY_API_KEY = "test-key";
	});

	async function search(params: Partial<PerplexitySearchParams> = {}, body: unknown = searchApiResponse()) {
		const { fetch, seen } = route({ [SEARCH_URL]: () => Response.json(body) });
		const response = await searchPerplexity({ query: "quic vs tcp", authStorage: apiKeyAuth(), fetch, ...params });
		return { response, body: seen.body, seen };
	}

	it("defaults to a fast Search API request and returns ranked sources without a synthesized answer", async () => {
		const { response, body, seen } = await search();
		expect(seen.urls).toEqual([SEARCH_URL]);
		expect(seen.headers?.get("authorization")).toBe("Bearer test-key");
		expect(body).toEqual({ query: "quic vs tcp", max_results: 10, search_type: "fast" });
		expect(response).toEqual({
			provider: "perplexity",
			authMode: "api_key",
			requestId: "f5b2dc0f-0b81-4a70-b8b0-10be52b8ce08",
			sources: [
				{
					title: "QUIC explained",
					url: "https://example.com/quic",
					snippet: "QUIC runs over UDP.",
					publishedDate: "2026-05-01",
					ageSeconds: expect.any(Number),
				},
				{ title: "https://example.org/tcp", url: "https://example.org/tcp", ageSeconds: expect.any(Number) },
			],
		});
	});

	it("sends standard mode as the default web search with directives, recency, language and a capped count", async () => {
		const { body } = await search({
			search_mode: "standard",
			query: "rust lang:de site:docs.rs -site:reddit.com",
			search_recency_filter: "week",
			num_results: 5,
			num_search_results: 40,
		});
		expect(body).toEqual({
			query: "rust",
			max_results: 20,
			search_domain_filter: ["docs.rs", "-reddit.com"],
			search_recency_filter: "week",
			search_language_filter: ["de"],
		});
	});

	it("prefers absolute date bounds over recency and sizes max_results from the result limit", async () => {
		const { body, response } = await search({
			query: "rust after:2024-06-01",
			search_recency_filter: "month",
			num_results: 1,
		});
		expect(body).toEqual({
			query: "rust",
			max_results: 1,
			search_type: "fast",
			search_after_date_filter: "6/1/2024",
		});
		expect(response.sources.map(source => source.url)).toEqual(["https://example.com/quic"]);
	});

	it("fails an empty result list so the chain advances instead of returning an empty success", async () => {
		await expect(search({}, searchApiResponse({ results: [] }))).rejects.toThrow(/no results/);
	});

	it("routes provider searches by the perplexity.searchMode setting", async () => {
		const provider = new PerplexityProvider();
		const searchWith = async (overrides: Record<string, unknown>) => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides });
			const { fetch, seen } = route({
				[SEARCH_URL]: () => Response.json(searchApiResponse()),
				[AGENT_URL]: () => Response.json(agentResponse()),
			});
			const response = await provider.search({
				query: "quic vs tcp",
				systemPrompt: "",
				authStorage: apiKeyAuth(),
				fetch,
			} as unknown as Parameters<PerplexityProvider["search"]>[0]);
			return { response, seen };
		};
		try {
			const fast = await searchWith({});
			expect(fast.seen.urls).toEqual([SEARCH_URL]);
			expect(fast.seen.body?.search_type).toBe("fast");
			expect(fast.response.answer).toBeUndefined();

			const standard = await searchWith({ "perplexity.searchMode": "standard" });
			expect(standard.seen.urls).toEqual([SEARCH_URL]);
			expect(standard.seen.body).not.toHaveProperty("search_type");

			const agent = await searchWith({ "perplexity.searchMode": "agent" });
			expect(agent.seen.urls).toEqual([AGENT_URL]);
			expect(agent.response.answer).toBe("QUIC avoids head-of-line blocking [1].");
		} finally {
			resetSettingsForTest();
		}
	});
});

describe("Perplexity OAuth request shape", () => {
	async function askSearch(params: Partial<PerplexitySearchParams> = {}, event = askEvent()) {
		const { fetch, seen } = route({ [ASK_URL]: () => sse([event], false) });
		const response = await searchPerplexity({ query: "quic vs tcp", authStorage: oauthAuth, fetch, ...params });
		return { response, seen, params: seen.body?.params as Record<string, unknown> };
	}

	it("sends the bare query, never the API-style system prompt, to the ask endpoint", async () => {
		const { response, seen, params } = await askSearch({ system_prompt: "Research assistant with web search." });
		// The consumer ask endpoint has no system slot; prepending the prompt makes the model refuse.
		expect(seen.body?.query_str).toBe("quic vs tcp");
		expect(params).toMatchObject({ query_str: "quic vs tcp", model_preference: "experimental" });
		// The ask endpoint authenticates via the next-auth session cookie; a bearer header is
		// ignored and silently downgrades to the anonymous `turbo` model.
		expect(seen.headers?.get("cookie")).toBe("__Secure-next-auth.session-token=test-oauth-token");
		expect(seen.headers?.has("authorization")).toBe(false);
		// Streams sometimes report only the generic `turbo` alias; keep the requested model.
		expect(response).toMatchObject({ authMode: "oauth", answer: "OAuth answer", model: "experimental" });
	});

	it("accepts a subscription model preference and reports it when the stream returns turbo", async () => {
		const { response, params } = await askSearch({ subscription_model: "pplx_reasoning" });
		expect(params.model_preference).toBe("pplx_reasoning");
		expect(response.model).toBe("pplx_reasoning");
	});

	it("prefers the concrete user-selected model over the generic display alias", async () => {
		const { response } = await askSearch({}, askEvent({ user_selected_model: "pplx_pro_upgraded" }));
		expect(response.model).toBe("pplx_pro_upgraded");
	});

	it("deduplicates equivalent subscription source URLs", async () => {
		const results = [
			{ name: "First", url: "https://EXAMPLE.com/path/" },
			{ name: "Duplicate", url: "https://example.com/path" },
		];
		const { response } = await askSearch({}, askEvent({}, "OAuth answer", results));
		expect(response.sources).toHaveLength(1);
	});

	it("fails a source-less signed-out answer so the chain advances past a stale session", async () => {
		// A session cookie the service no longer honors degrades to the signup wall: HTTP 200, no web_results.
		await expect(askSearch({}, askEvent({}, "Sign up and repeat your request.", []))).rejects.toThrow(
			/stored session is signed out/,
		);
	});

	it("maps directives onto ask-endpoint native filters and rewrites query_str", async () => {
		const { seen, params } = await askSearch({
			query: "rust site:docs.rs -site:reddit.com after:2024-06-01",
			search_recency_filter: "month",
		});
		expect(seen.body?.query_str).toBe("rust");
		expect(params).toMatchObject({
			query_str: "rust",
			search_domain_filter: ["docs.rs", "-reddit.com"],
			search_after_date_filter: "6/1/2024",
			// Absolute date bounds take precedence over recency.
			search_recency_filter: null,
		});
	});
});

describe("Perplexity OAuth transport failure (issue #5315)", () => {
	// Mirrors production: an active OAuth session makes keys.get("perplexity") return the OAuth JWT itself.
	const oauthOriginAuth = auth({
		oauth: "oauth-session-jwt",
		keys: { perplexity: "oauth-session-jwt" },
		sources: { perplexity: "oauth" },
	});

	it("does not emit a direct api-key config from the OAuth session token", async () => {
		const methods = await getAvailableAuthMethods(oauthOriginAuth, undefined, undefined);
		expect(methods.some(m => m.type === "oauth")).toBe(true);
		// The JWT sent as a Bearer to api.perplexity.ai is what got rejected with 401.
		expect(methods.some(m => m.type === "api_key")).toBe(false);
	});

	it("retries the ask endpoint once on transport failure and never falls through to the API-key endpoint", async () => {
		let askCalls = 0;
		const { fetch, seen } = route({
			[ASK_URL]: () => {
				if (++askCalls === 1) throw new TypeError("socket connection closed before an HTTP response");
				return sse([askEvent({ display_model: "pplx_pro" })], false);
			},
			[AGENT_URL]: () => Response.json({ error: { message: "Unauthorized" } }, { status: 401 }),
		});
		const response = await searchPerplexity({
			query: "OpenAI official website",
			authStorage: oauthOriginAuth,
			fetch,
		});
		expect(seen.urls).toEqual([ASK_URL, ASK_URL]);
		expect(response).toMatchObject({ authMode: "oauth", answer: "OAuth answer" });
	});

	it("does not retry once an HTTP response is received", async () => {
		const { fetch, seen } = route({ [ASK_URL]: () => new Response("nope", { status: 401 }) });
		await expect(searchPerplexity({ query: "q", authStorage: oauthOriginAuth, fetch })).rejects.toThrow();
		expect(seen.urls).toEqual([ASK_URL]);
	});
});

describe("Perplexity anonymous fallback", () => {
	it("uses the browser ask endpoint without credential headers when no key is configured", async () => {
		const payload = {
			answer: "Anonymous answer",
			web_results: [{ name: "Example", url: "https://example.com", snippet: "s" }],
			chunks: ["Anonymous ", "answer"],
			structured_answer: [{ type: "markdown", text: "Anonymous answer", chunks: ["Anonymous ", "answer"] }],
		};
		const { fetch, seen } = route({ [ASK_URL]: () => sse([anonymousEvent(payload)], false) });
		const response = await searchPerplexity({
			query: "anonymous search",
			authStorage: anonymousAuth,
			fetch,
			explicit: true,
		});
		expect(seen.headers?.has("authorization")).toBe(false);
		expect(seen.headers?.has("cookie")).toBe(false);
		expect(seen.headers?.get("user-agent")).toContain("Mozilla/5.0");
		expect(seen.body?.params).toMatchObject({
			model_preference: "experimental",
			send_back_text_in_streaming_api: true,
			source: "default",
		});
		expect(response).toMatchObject({ authMode: "anonymous", answer: "Anonymous answer" });
		expect(response.sources).toEqual([{ title: "Example", url: "https://example.com", snippet: "s" }]);
	});

	it("classifies the source-less anonymous signup wall as a provider failure (issue #12756)", async () => {
		// Anonymous quota exhausted: HTTP 200, a (localized) signup-wall answer, no web_results.
		const { fetch } = route({
			[ASK_URL]: () => sse([anonymousEvent({ answer: "Sign up and repeat your request." })]),
		});
		await expect(
			searchPerplexity({ query: "Zen Browser version", authStorage: anonymousAuth, fetch, explicit: true }),
		).rejects.toThrow(/anonymous ask returned no sources \(likely signup wall or exhausted anonymous quota\)/);
	});

	it("rejects an automatic authless request before using the anonymous transport", async () => {
		const fetch = vi.fn<FetchImpl>();
		await expect(searchPerplexity({ query: "automatic search", authStorage: anonymousAuth, fetch })).rejects.toThrow(
			"No authentication method available.",
		);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("Perplexity gateway fallback", () => {
	function gatewayReply(value: unknown): Response {
		const transcript = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}`;
		return new Response(
			JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: transcript }] } }),
		);
	}
	const searchParams = (fetch: FetchImpl, authStorage: AuthStorage) =>
		({
			query: "bun runtime",
			limit: 5,
			authStorage,
			systemPrompt: "",
			fetch,
			explicit: true,
		}) as unknown as Parameters<PerplexityProvider["search"]>[0];

	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	it("searches through the gateway's Perplexity_Search server instead of the anonymous endpoint", async () => {
		const calls: string[] = [];
		const fetch: FetchImpl = async (url, init) => {
			calls.push(String(url));
			const code = JSON.parse(String(init?.body)).params.arguments.code as string;
			expect(code).toStartWith('result = Perplexity_Search.perplexity_search(query="bun runtime"');
			return gatewayReply({
				web_results: [
					{ title: "Bun", url: "https://bun.com/", snippet: "A fast runtime", date: "2026-11-01" },
					{ name: "Dup", url: "https://bun.com/" },
				],
			});
		};
		const provider = new PerplexityProvider();
		expect(provider.isKeyless(anonymousAuth)).toBe(false);
		const response = await provider.search(searchParams(fetch, anonymousAuth));
		expect(calls).toEqual(["https://gateway.test/mcp"]);
		expect(response).toMatchObject({ provider: "perplexity", authMode: "bifrost-gateway" });
		expect(response.sources).toEqual([
			expect.objectContaining({ title: "Bun", url: "https://bun.com/", snippet: "A fast runtime" }),
		]);
	});

	it("fails a signed-out gateway session with an auth error so the chain advances", async () => {
		const fetch: FetchImpl = async () =>
			gatewayReply({ answer: "Sign up and repeat your request.", web_results: [] });
		const failure = await new PerplexityProvider().search(searchParams(fetch, anonymousAuth)).catch(e => e);
		expect(failure).toMatchObject({ provider: "perplexity", status: 401 });
		expect((failure as Error).message).toContain("signed out");
	});

	it("keeps a direct credential on the native API and stays keyless without a gateway", async () => {
		const provider = new PerplexityProvider();
		const fetch = vi.fn<FetchImpl>(async () => new Response("{}"));
		await provider
			.search(searchParams(fetch, auth({ keys: { perplexity: "pplx-key" }, sources: { perplexity: "env" } })))
			.catch(() => undefined);
		expect(fetch.mock.calls.map(([url]) => new URL(String(url)).host)).toContain("api.perplexity.ai");
		expect(fetch.mock.calls.some(([url]) => String(url).includes("gateway.test"))).toBe(false);

		delete process.env.BIFROST_MCP_ENDPOINT;
		expect(provider.isKeyless(anonymousAuth)).toBe(true);
	});
});

describe("Perplexity auto-chain admission (issue #3251)", () => {
	it("keeps Perplexity out of the auto chain when only OpenRouter auth is configured", () => {
		// Auto chain MUST skip Perplexity rather than silently billing OpenRouter's `perplexity/sonar-pro`.
		const openrouterOnly = auth({ sources: { openrouter: "env" } });
		const provider = new PerplexityProvider();
		expect(provider.isAvailable(openrouterOnly)).toBe(false);
		expect(provider.isExplicitlyAvailable(openrouterOnly)).toBe(true);
		expect(provider.isAvailable(auth({ sources: { perplexity: "env" } }))).toBe(true);
	});
});

describe("Perplexity authentication order", () => {
	it("prefers cookies over OAuth in search", async () => {
		process.env.PERPLEXITY_COOKIES = "user-browser-cookies";
		const { fetch, seen } = route({ [ASK_URL]: () => sse([askEvent()], false) });
		const response = await searchPerplexity({ query: "cookies precedence test", authStorage: oauthAuth, fetch });
		expect(seen.headers?.get("cookie")).toBe("user-browser-cookies");
		expect(response.authMode).toBe("oauth");
	});

	it("prefers OAuth over API key in getAvailableAuthMethods (for token command)", async () => {
		const both = auth({ oauth: "oauth-token", keys: { perplexity: "api-key" }, sources: { perplexity: "oauth" } });
		const printable = (await getAvailableAuthMethods(both, undefined, undefined)).find(
			m => m.type === "oauth" || m.type === "api_key",
		);
		expect(printable?.type === "oauth" ? printable.access.accessToken : printable?.type).toBe("oauth-token");
	});
});
