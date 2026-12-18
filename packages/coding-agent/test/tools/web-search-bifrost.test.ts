import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { buildToolCode } from "@oh-my-pi/pi-coding-agent/web/gateway/bifrost-mcp";
import {
	buildGrokCall,
	buildSerpApiCall,
	buildSerpApiVerticalCall,
	buildXCall,
	callGatewayTool,
	Context7Provider,
	GrokProvider,
	normalizeContext7Docs,
	normalizeGrokResponse,
	normalizeSerpApiMarkdown,
	normalizeSerpApiResponse,
	normalizeXResponse,
	parseContext7LibraryId,
	SerpApiProvider,
	SerpApiVerticalProvider,
	XProvider,
	YouTubeTranscriptProvider,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/bifrost";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";

const authStorage = { keys: { source: () => undefined } } as unknown as AuthStorage;
const serpApiKeyAuth = {
	keys: { source: () => ({ kind: "env", concrete: true }), resolver: () => async () => "serp-key" },
} as unknown as AuthStorage;

// Gateway resolution falls back to the user mcp.json; keep the developer's own out of these tests.
const isolatedAgentDir = TempDir.createSync("@pi-web-search-bifrost-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

function searchParams(query: string, extra: Record<string, unknown> = {}) {
	return { query, authStorage, systemPrompt: "test", ...extra } as Parameters<typeof buildSerpApiCall>[0];
}

/** One gateway response carrying a Starlark return value. */
function gatewayReply(value: unknown): Response {
	const transcript = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n\nEnvironment:\n  Note: Starlark.`;
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: transcript }] } }),
		{ headers: { "content-type": "application/json" } },
	);
}

describe("Bifrost gateway search providers", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
		delete process.env.BIFROST_SERPAPI_ENGINE;
	});

	it("re-raises transport failures as provider failures the chain can classify", async () => {
		const unauthorized = await callGatewayTool(
			"serpapi",
			{ server: "SerpAPI", tool: "search", args: {} },
			{ fetch: async () => new Response(JSON.stringify({ error: { message: "no key" } }), { status: 401 }) },
		).catch((cause: unknown) => cause);
		expect(unauthorized).toBeInstanceOf(SearchProviderError);
		expect((unauthorized as SearchProviderError).provider).toBe("serpapi");
		expect((unauthorized as SearchProviderError).status).toBe(401);
		expect((unauthorized as SearchProviderError).message).toContain("401 unauthorized");

		// A credit-exhaustion body must keep its classification so the chain advances.
		const broke = await callGatewayTool(
			"serpapi",
			{ server: "SerpAPI", tool: "search", args: {} },
			{ fetch: async () => new Response("insufficient credits", { status: 402 }) },
		).catch((cause: unknown) => cause);
		expect((broke as SearchProviderError).message).toContain("credits exhausted");
	});

	it("refuses to call an unconfigured gateway instead of issuing a request", async () => {
		delete process.env.BIFROST_MCP_API_KEY;
		const failure = await callGatewayTool(
			"serpapi",
			{ server: "SerpAPI", tool: "search", args: {} },
			{
				fetch: async () => {
					throw new Error("must not be called");
				},
			},
		).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(SearchProviderError);
		expect((failure as SearchProviderError).message).toMatch(/BIFROST_MCP_ENDPOINT and BIFROST_MCP_API_KEY/);
	});

	it("gates auto-chain admission on gateway configuration and keeps corpora explicit-only", () => {
		expect(new SerpApiProvider().isAvailable(authStorage)).toBe(true);
		// Specialized corpora must never answer a general query by fallback.
		expect(new XProvider().isAvailable(authStorage)).toBe(false);
		expect(new XProvider().isExplicitlyAvailable(authStorage)).toBe(true);

		delete process.env.BIFROST_MCP_ENDPOINT;
		expect(new SerpApiProvider().isAvailable(authStorage)).toBe(false);
		expect(new XProvider().isExplicitlyAvailable(authStorage)).toBe(false);
	});
});

describe("SerpApi provider", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
		delete process.env.BIFROST_SERPAPI_ENGINE;
	});

	it("switches to the full Google engine for a recency filter, which google_light would drop", () => {
		const { call, numResults } = buildSerpApiCall(searchParams("rust async runtime", { recency: "week", limit: 99 }));
		expect(call.args.params).toMatchObject({
			q: "rust async runtime",
			engine: "google",
			tbs: "qdr:w",
			num: 20,
		});
		// The full engine's reply runs past the gateway's 32 KiB cap without a field projection.
		expect((call.args.params as Record<string, unknown>).json_restrictor).toContain("organic_results[]");
		expect(numResults).toBe(20);

		const plain = buildSerpApiCall(searchParams("rust async runtime"));
		expect(plain.call.args.params).toMatchObject({ engine: "google_light" });
		expect(buildToolCode(plain.call)).not.toContain("json_restrictor");

		process.env.BIFROST_SERPAPI_ENGINE = "google_news";
		const news = buildSerpApiCall(searchParams("rust async runtime"));
		expect(news.call.args.params).toMatchObject({ engine: "google_news", num: 10 });
		// Without a recency filter the tbs parameter must not reach the engine at all.
		expect(buildToolCode(news.call)).not.toContain("tbs");
	});

	it("merges knowledge graph, organic and news results, deduplicating by URL", () => {
		const response = normalizeSerpApiResponse(
			{
				search_metadata: { id: "req-1" },
				answer_box: { answer: "42", list: ["first", "second"] },
				knowledge_graph: { title: "Bifrost", description: "AI gateway", source: { link: "https://kg.test/x" } },
				organic_results: [
					{ title: "One", link: "https://a.test/1", snippet: "snip one", date: "2026-03-01" },
					{ title: "Dup", link: "https://a.test/1", snippet: "duplicate" },
				],
				news_results: [{ title: "Newsy", link: "https://n.test/2", snippet: "breaking", source: "Reuters" }],
				related_questions: [{ question: "What is it?" }, { question: "Why?" }],
			},
			10,
		);

		expect(response.provider).toBe("serpapi");
		expect(response.requestId).toBe("req-1");
		expect(response.answer).toBe("42\n- first\n- second");
		expect(response.sources.map(source => source.url)).toEqual([
			"https://kg.test/x",
			"https://a.test/1",
			"https://n.test/2",
		]);
		expect(response.sources[2]).toMatchObject({ author: "Reuters", title: "Newsy" });
		expect(response.relatedQuestions).toEqual(["What is it?", "Why?"]);
	});

	it("honours the requested result budget", () => {
		const response = normalizeSerpApiResponse(
			{
				organic_results: Array.from({ length: 12 }, (_, index) => ({
					title: `T${index}`,
					link: `https://a.test/${index}`,
				})),
			},
			3,
		);
		expect(response.sources).toHaveLength(3);
	});

	it("surfaces a SerpApi-level error instead of an empty result set", () => {
		expect(() => normalizeSerpApiResponse({ error: "Google hasn't returned any results" }, 10)).toThrow(
			/SerpApi error: Google hasn't returned any results/,
		);
	});

	it("reads the SERP the gateway delivers as JSON text inside its result envelope", async () => {
		const serp = {
			search_metadata: { id: "req-9" },
			organic_results: [{ title: "Bun", link: "https://bun.com/", snippet: "A fast JavaScript runtime" }],
		};
		const response = await new SerpApiProvider().search(
			searchParams("bun runtime", { fetch: async () => gatewayReply({ result: JSON.stringify(serp, null, 2) }) }),
		);
		expect(response.requestId).toBe("req-9");
		expect(response.sources).toEqual([
			expect.objectContaining({ title: "Bun", url: "https://bun.com/", snippet: "A fast JavaScript runtime" }),
		]);
	});

	it("calls SerpApi directly when a SerpApi key is configured, and the gateway only without one", async () => {
		const hosts: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			const url = new URL(String(input));
			hosts.push(url.host);
			return url.host === "serpapi.com"
				? Response.json({ organic_results: [{ title: "Bun", link: "https://bun.com/" }] })
				: gatewayReply({ organic_results: [{ title: "Bun", link: "https://bun.com/" }] });
		};
		const direct = await new SerpApiProvider().search(
			searchParams("bun runtime", { authStorage: serpApiKeyAuth, fetch }),
		);
		expect(direct.authMode).toBe("api_key");
		const gateway = await new SerpApiProvider().search(searchParams("bun runtime", { fetch }));
		expect(gateway.authMode).toBe("bifrost-gateway");
		expect(hosts[0]).toBe("serpapi.com");
		expect(hosts.slice(1)).not.toContain("serpapi.com");

		delete process.env.BIFROST_MCP_ENDPOINT;
		expect(new SerpApiProvider().isAvailable(serpApiKeyAuth)).toBe(true);
	});
});

describe("X provider", () => {
	it("derives the since bound from recency and clamps count to the tool's ceiling", () => {
		const { call } = buildXCall(searchParams("hytale launch", { recency: "day", limit: 50 }));
		expect(call.args.count).toBe(10);
		expect(call.args.since).toBe(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));

		const explicit = buildXCall(searchParams("hytale launch after:2026-01-01 before:2026-02-01"));
		expect(explicit.call.args).toMatchObject({ since: "2026-01-01", until: "2026-02-01" });
	});

	it("raises upstream failures instead of passing the error text off as an answer", () => {
		let thrown: SearchProviderError | undefined;
		try {
			normalizeXResponse('xAI API error 402: {"error":"Grok Build usage balance exhausted"}', 8);
		} catch (cause) {
			if (cause instanceof SearchProviderError) thrown = cause;
		}
		// Quota failures route through the shared classifier: compact message, status preserved
		// so the chain can advance and the summary stays legible.
		expect(thrown?.status).toBe(402);
		expect(thrown?.message).toBe("x: 402 credits exhausted");
	});

	it("keeps the prose summary and collects cited post permalinks in order", () => {
		const summary = [
			"**@dev** shipped it — [post](https://x.com/dev/status/1) with 2k likes.",
			"Follow-up: https://x.com/dev/status/2 and a repeat of https://x.com/dev/status/1.",
		].join("\n");
		const response = normalizeXResponse(summary, 8);
		expect(response.provider).toBe("x");
		expect(response.answer).toBe(summary);
		expect(response.sources.map(source => source.url)).toEqual([
			"https://x.com/dev/status/1",
			"https://x.com/dev/status/2",
		]);
		expect(response.sources[0].title).toBe("post");
		expect(response.sources[1].title).toBe("x.com/dev/status/2");
	});
});

describe("Grok web provider", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
	});

	it("sends the query as natural language and clamps the source budget", () => {
		const planned = buildGrokCall(searchParams("bun 1.4 package manager changes", { limit: 99 }));
		expect(planned.call).toMatchObject({ server: "X_Tools", tool: "xai_web_search" });
		expect(planned.call.args.query).toBe("bun 1.4 package manager changes");
		expect(planned.numResults).toBe(20);
	});

	it("keeps the synthesized answer and harvests its citations", () => {
		const response = normalizeGrokResponse(
			"Bun v1.4.2 shipped on 5 September 2026, see [release notes](https://bun.com/blog/bun-v1.4.2) and https://github.com/oven-sh/bun/releases",
			8,
		);
		expect(response.provider).toBe("grok");
		expect(response.answer).toContain("v1.4.2");
		expect(response.sources.map(source => source.url)).toEqual([
			"https://bun.com/blog/bun-v1.4.2",
			"https://github.com/oven-sh/bun/releases",
		]);
	});

	it("classifies an upstream error delivered as a successful string", () => {
		// The gateway reports xAI failures as prose, so a 402 would otherwise be
		// handed to the model as a research answer.
		expect(() =>
			normalizeGrokResponse('xAI API error 402: {"error":"Grok Build usage balance exhausted"}', 8),
		).toThrow(/credits exhausted/);
		expect(() => normalizeGrokResponse("   ", 8)).toThrow(/no content/);
	});

	it("stays out of the auto chain: same account as the native xai provider", () => {
		// Both pipes spend one metered Grok Build balance, so the chain must not
		// burn two hops discovering that it is empty.
		expect(new GrokProvider().isAvailable(authStorage)).toBe(false);
		expect(new GrokProvider().isExplicitlyAvailable(authStorage)).toBe(true);
		delete process.env.BIFROST_MCP_ENDPOINT;
		expect(new GrokProvider().isExplicitlyAvailable(authStorage)).toBe(false);
	});
});

describe("Context7 library docs provider", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
	});

	it("takes the first library ID the resolver names", () => {
		const resolved = [
			"Available Libraries:",
			"",
			"- Title: React",
			"- Context7-compatible library ID: /reactjs/react.dev",
			"----------",
			"- Title: React",
			"- Context7-compatible library ID: /react/react",
		].join("\n");
		expect(parseContext7LibraryId(resolved)).toBe("/reactjs/react.dev");
		expect(parseContext7LibraryId("No libraries match.")).toBeUndefined();
	});

	it("turns query_docs sections into sources with their own URLs", () => {
		const docs = [
			"### Clean up external connections in an Effect",
			"",
			"Source: https://github.com/reactjs/react.dev/blob/main/src/content/learn/escape-hatches.md",
			"",
			"Return a cleanup function from `useEffect`.",
			"",
			"--------------------------------",
			"",
			"### Effect with cleanup function",
			"",
			"Source: https://github.com/reactjs/react.dev/blob/main/src/content/reference/react/StrictMode.md",
			"",
			"Adds a cleanup function to the Effect.",
		].join("\n");
		const response = normalizeContext7Docs(docs, 5);
		expect(response.provider).toBe("context7");
		expect(response.sources.map(source => source.title)).toEqual([
			"Clean up external connections in an Effect",
			"Effect with cleanup function",
		]);
		expect(response.sources[0].url).toBe(
			"https://github.com/reactjs/react.dev/blob/main/src/content/learn/escape-hatches.md",
		);
		expect(response.sources[0].snippet).toBe("Return a cleanup function from `useEffect`.");
		expect(response.sources[1].snippet).toBe("Adds a cleanup function to the Effect.");
	});

	it("resolves the library first, then queries its docs", async () => {
		const calls: string[] = [];
		const fetch = (async (_url: unknown, init?: RequestInit) => {
			const body = String(init?.body ?? "");
			if (body.includes("Context7.resolve_library_id(")) {
				calls.push("resolve");
				return gatewayReply("Available Libraries:\n\n- Context7-compatible library ID: /reactjs/react.dev");
			}
			calls.push("docs");
			return gatewayReply(
				"### Cleanup\n\nSource: https://react.dev/learn/synchronizing-with-effects\n\nReturn cleanup.",
			);
		}) as unknown as typeof globalThis.fetch;

		const response = await new Context7Provider().search(searchParams("useEffect cleanup", { fetch }));

		expect(calls).toEqual(["resolve", "docs"]);
		expect(response.sources).toEqual([
			{
				title: "Cleanup",
				url: "https://react.dev/learn/synchronizing-with-effects",
				snippet: "Return cleanup.",
			},
		]);
	});

	it("stays out of the auto chain and runs only when named", () => {
		expect(new Context7Provider().isAvailable(authStorage)).toBe(false);
		expect(new Context7Provider().isExplicitlyAvailable(authStorage)).toBe(true);
		delete process.env.BIFROST_MCP_ENDPOINT;
		expect(new Context7Provider().isExplicitlyAvailable(authStorage)).toBe(false);
	});
});

describe("SerpApi verticals and YouTube transcripts", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
	});

	const frontMatter =
		"---\nsearch_metadata:\n  id: 6b0e\n  status: Success\nsearch_parameters:\n  engine: google_scholar\n---\n\n";

	it("asks SerpApi for Markdown so the vertical reply stays under the gateway cap", async () => {
		const bodies: string[] = [];
		const fetch = (async (_input: unknown, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)).params.arguments.code);
			return gatewayReply({
				result: `${frontMatter}## Organic Results\n\n| Position | Title | Snippet |\n| --- | --- | --- |\n| 1 | [Paper](https://example.org/p) | Abstract |\n`,
			});
		}) as unknown as typeof globalThis.fetch;

		await new SerpApiVerticalProvider("serpapi-scholar").search(searchParams("bun runtime", { fetch }));

		expect(bodies[0]).toContain('"engine": "google_scholar"');
		expect(bodies[0]).toContain('"output": "md"');
	});

	it("passes recency to each vertical in the date filter its engine documents", () => {
		setSystemTime(new Date("2026-01-03T12:00:00Z"));
		try {
			const params = (id: Parameters<typeof buildSerpApiVerticalCall>[0]) =>
				buildSerpApiVerticalCall(id, searchParams("bun runtime", { recency: "week", limit: 5 })).call.args
					.params as Record<string, unknown>;
			expect(params("serpapi-news")).toMatchObject({ q: "bun runtime when:7d", engine: "google_news" });
			expect(params("serpapi-scholar")).toMatchObject({ q: "bun runtime", as_ylo: 2025, num: 5 });
			expect(params("serpapi-patents")).toMatchObject({ after: "publication:20251227" });
			expect(params("serpapi-forums")).toMatchObject({ tbs: "qdr:w" });
			const unfiltered = buildSerpApiVerticalCall("serpapi-news", searchParams("bun runtime")).call;
			expect(unfiltered.args.params).toMatchObject({ q: "bun runtime" });
		} finally {
			setSystemTime();
		}
	});

	it("reads each engine's result table by column name", () => {
		const scholar = normalizeSerpApiMarkdown(
			"serpapi-scholar",
			`${frontMatter}## Search Information\n\n- Total Results: 2\n\n## Organic Results\n\n| Position | Title | Result Id | Snippet | Type |\n| --- | --- | --- | --- | --- |\n| 1 | [Exercise \\| lab tests](https://academic.oup.com/a) | Ym | First abstract |  |\n| 2 | Untitled row without a link | bd | skipped | Citation |\n\n## Related Searches\n\n| Query | Link |\n| --- | --- |\n| bun | [bun](https://scholar.google.com/scholar?q=bun) |\n`,
			10,
		);
		expect(scholar.sources).toEqual([
			{ title: "Exercise | lab tests", url: "https://academic.oup.com/a", snippet: "First abstract" },
		]);

		const patents = normalizeSerpApiMarkdown(
			"serpapi-patents",
			`## Organic Results\n\n| Position | Patent Link | Title | Snippet | Publication Date | Assignee |\n| --- | --- | --- | --- | --- | --- |\n| 1 | https://patents.google.com/patent/US1/en | Test runner | A runner. | 2020-11-24 | Acme |\n`,
			10,
		);
		expect(patents.sources[0]).toMatchObject({
			title: "Test runner",
			url: "https://patents.google.com/patent/US1/en",
			publishedDate: "2020-11-24",
			author: "Acme",
		});
	});

	it("surfaces SerpApi's error section instead of reporting no results", () => {
		expect(() =>
			normalizeSerpApiMarkdown(
				"serpapi-forums",
				`${frontMatter}## Search Information\n\n- Organic Results State: Fully empty\n\n## Error\n\nGoogle Forums hasn't returned any results for this query.\n`,
				10,
			),
		).toThrow("SerpApi error: Google Forums hasn't returned any results for this query.");
	});

	it("pages a long transcript under the gateway cap and renders it with chapters", async () => {
		const starts: number[] = [];
		const fetch = (async (input: unknown, init?: RequestInit) => {
			if (String(input).startsWith("https://www.youtube.com/oembed")) {
				return Response.json({ title: "Let's build GPT", author_name: "Andrej Karpathy" });
			}
			const start = Number(/result = page\((\d+),/.exec(JSON.parse(String(init?.body)).params.arguments.code)?.[1]);
			starts.push(start);
			return gatewayReply(
				start === 0
					? {
							total: 3,
							lines: ["0:00 hi everyone", "0:07 so by now"],
							chapters: [{ title: "intro", start: "0:00" }],
						}
					: { total: 3, lines: ["1:52:10 thanks"] },
			);
		}) as unknown as typeof globalThis.fetch;

		const response = await new YouTubeTranscriptProvider().search(
			searchParams("https://youtu.be/kCc8FmEb1nY?t=42", { fetch }),
		);

		expect(starts).toEqual([0, 2]);
		expect(response.sources).toEqual([
			{ title: "Let's build GPT", url: "https://www.youtube.com/watch?v=kCc8FmEb1nY", author: "Andrej Karpathy" },
		]);
		expect(response.answer).toContain("## Chapters\n\n- 0:00 intro");
		expect(response.answer).toContain("## Transcript\n\n0:00 hi everyone\n0:07 so by now\n1:52:10 thanks");
	});

	it("reports a video without captions as a provider failure", async () => {
		const fetch = (async (input: unknown) =>
			String(input).startsWith("https://www.youtube.com/oembed")
				? new Response("", { status: 404 })
				: gatewayReply({
						error: "YouTube Video Transcript hasn't returned any results for this query.",
					})) as unknown as typeof globalThis.fetch;

		await expect(
			new YouTubeTranscriptProvider().search(searchParams("dQw4w9WgXcQ", { fetch })),
		).rejects.toMatchObject({
			provider: "serpapi-transcript",
			message: expect.stringContaining("hasn't returned any results"),
		});
	});
});
