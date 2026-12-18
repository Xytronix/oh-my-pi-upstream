import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import {
	buildBraveResearchCall,
	buildParallelStartCall,
	buildPerplexityCall,
	buildXaiCall,
	geminiAgentId,
	inferEngineFromRunId,
	normalizeBraveResearchRun,
	normalizeFirecrawlPoll,
	normalizeGeminiPoll,
	normalizeGeminiStart,
	normalizeJinaRun,
	normalizeOperaRun,
	normalizeParallelReport,
	normalizeParallelStart,
	normalizePerplexityRun,
	normalizeXaiRun,
	operaModelId,
	parallelStatus,
	parseJinaHits,
	parseJinaPages,
	raycastModelId,
	type ResearchRequest,
} from "@oh-my-pi/pi-coding-agent/web/research/engines";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { deepResearchSchema, runDeepResearch } from "@oh-my-pi/pi-coding-agent/web/research";
import { ResearchProviderError } from "@oh-my-pi/pi-coding-agent/web/research/types";

// Gateway resolution falls back to the user mcp.json; keep the developer's own out of these tests.
const isolatedAgentDir = TempDir.createSync("@pi-deep-research-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

const ENV_EPILOGUE = "\n\nEnvironment:\n  Available server keys: Parallel_Tasks, Perplexity_Search\nNote: Starlark.";

/** One gateway response carrying a Starlark return value. */
function gatewayResult(value: unknown): Response {
	const transcript = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}${ENV_EPILOGUE}`;
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: transcript }] } }),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

/** Scripted transport: one response per gateway call, in order. */
function scriptedFetch(values: unknown[]): { fetch: typeof fetch; codes: string[] } {
	const codes: string[] = [];
	let call = 0;
	const impl = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const body = JSON.parse(String(init?.body ?? "{}")) as { params?: { arguments?: { code?: string } } };
		codes.push(body.params?.arguments?.code ?? "");
		const value = values[Math.min(call, values.length - 1)];
		call++;
		return gatewayResult(value);
	};
	return { fetch: impl as unknown as typeof fetch, codes };
}

function request(overrides: Partial<ResearchRequest> = {}): ResearchRequest {
	return { topic: "topic", depth: "standard", deadline: Date.now() + 60_000, ...overrides };
}

describe("deep research engine wire contracts", () => {
	it("maps depth onto each engine's own dial", () => {
		expect(buildPerplexityCall(request({ depth: "standard" })).args.sources).toEqual(["web"]);
		// Scholarly sources cost significant latency, so they are reserved for `deep`.
		expect(buildPerplexityCall(request({ depth: "deep" })).args.sources).toEqual(["web", "scholar"]);

		// Deep Research rejects the cheap task processors outright.
		expect(buildParallelStartCall(request({ depth: "quick" })).args.processor).toBe("pro-fast");
		expect(buildParallelStartCall(request({ depth: "standard" })).args.processor).toBe("pro");
		expect(buildParallelStartCall(request({ depth: "deep" })).args.processor).toBe("ultra");

		expect(buildXaiCall(request({ depth: "quick" })).args.depth).toBe("low");
		expect(buildXaiCall(request({ depth: "deep" })).args.depth).toBe("high");
	});

	it("reads Perplexity's answer and citation list", () => {
		const state = normalizePerplexityRun({
			answer: "Paris is the capital.",
			web_results: [
				{ name: "Paris - Wikipedia", url: "https://en.wikipedia.org/wiki/Paris", snippet: "Paris is…" },
				{ name: "dupe", url: "https://en.wikipedia.org/wiki/Paris" },
				{ name: "no url" },
			],
		});
		expect(state).toMatchObject({ done: true, report: "Paris is the capital." });
		if (!state.done) throw new Error("expected a finished run");
		expect(state.sources).toEqual([
			{ title: "Paris - Wikipedia", url: "https://en.wikipedia.org/wiki/Paris", snippet: "Paris is…" },
		]);
	});

	it("rejects a Perplexity response with no answer", () => {
		expect(() => normalizePerplexityRun({ web_results: [] })).toThrow(ResearchProviderError);
	});

	it("extracts Parallel's run handle and progress page", () => {
		expect(
			normalizeParallelStart({
				run_id: "trun_abc123",
				platform_url: "https://platform.parallel.ai/view/task-run/trun_abc123",
				status: "queued",
			}),
		).toEqual({
			done: false,
			runId: "trun_abc123",
			resultUrl: "https://platform.parallel.ai/view/task-run/trun_abc123",
		});
		// Handle under an undocumented key: recover it rather than failing the run.
		expect(normalizeParallelStart({ run: { identifier: "trun_zz9" } })).toMatchObject({ runId: "trun_zz9" });
		expect(() => normalizeParallelStart({ status: "queued" })).toThrow(/did not return a run id/);
	});

	it("distinguishes Parallel's terminal states from work in progress", () => {
		expect(parallelStatus({ status: "completed", is_active: false })).toBe("complete");
		expect(parallelStatus({ status: "running", is_active: true })).toBe("pending");
		expect(parallelStatus({ status: "queued" })).toBe("pending");
		expect(() => parallelStatus({ status: "failed" })).toThrow(/run failed/);
		expect(() => parallelStatus({ status: "cancelled" })).toThrow(ResearchProviderError);
	});

	it("keeps Parallel's markdown report and harvests its references", () => {
		const markdown = [
			"# Task Run Results",
			"",
			"## Output",
			"",
			"The capital of France is Paris. [1]",
			"",
			"## References",
			"",
			"1. *http://britannica.com/place/France*. http://britannica.com/place/France",
			"2. [Paris](https://en.wikipedia.org/wiki/Paris)",
		].join("\n");
		const state = normalizeParallelReport(markdown);
		if (!state.done) throw new Error("expected a finished run");
		expect(state.report).toContain("The capital of France is Paris.");
		expect(state.sources.map(source => source.url)).toEqual([
			"https://en.wikipedia.org/wiki/Paris",
			"http://britannica.com/place/France",
		]);
		expect(() => normalizeParallelReport("   ")).toThrow(/empty report/);
	});

	it("treats Firecrawl's processing state as pending and its findings as a report", () => {
		expect(normalizeFirecrawlPoll({ status: "processing" }, "job-1")).toEqual({ done: false, runId: "job-1" });
		const state = normalizeFirecrawlPoll(
			{
				status: "completed",
				message: "Paris is the capital of France.",
				data: { answer: "Paris is the capital of France.", answer_citation: "https://en.wikipedia.org/wiki/Paris" },
				model: "spark-2",
			},
			"job-1",
		);
		if (!state.done) throw new Error("expected a finished run");
		expect(state.report).toContain("Paris is the capital of France.");
		expect(state.model).toBe("spark-2");
		expect(state.sources.map(source => source.url)).toContain("https://en.wikipedia.org/wiki/Paris");
		expect(() => normalizeFirecrawlPoll({ status: "failed", message: "blocked" }, "job-1")).toThrow(/blocked/);
	});

	it("accepts xAI research as prose or as a structured summary", () => {
		const prose = normalizeXaiRun("Grok found https://x.com/a/status/1 and https://example.test/post");
		if (!prose.done) throw new Error("expected a finished run");
		expect(prose.sources.map(source => source.url)).toEqual([
			"https://x.com/a/status/1",
			"https://example.test/post",
		]);

		const structured = normalizeXaiRun({
			summary: "Findings.",
			citations: [{ url: "https://a.test", title: "A" }, "https://b.test"],
		});
		if (!structured.done) throw new Error("expected a finished run");
		expect(structured.sources).toEqual([
			{ title: "A", url: "https://a.test/" },
			{ title: "b.test", url: "https://b.test/" },
		]);
	});

	it("pairs Jina's search hits with read passages; deep keeps only pages that were read", () => {
		// search_web answers `key: value` blocks; read_url answers a snippets list per URL.
		const hitText = [
			'title: "Bun 1.4 | Bun Blog"',
			"url: https://bun.com/blog/bun-v1.4",
			'snippet: "Isolated installs are now the default.',
			'  Catalogs landed too."',
			"engine: google",
			"title: Unreadable",
			"snippet: no url so it is dropped",
			"title: Second hit",
			"url: https://example.test/post",
			"snippet: Another passage.",
		].join("\n");
		const readText = [
			"url: https://bun.com/blog/bun-v1.4",
			"title: Bun 1.4",
			"question: what changed",
			"snippets:",
			'  - "Catalogs are a new workspace feature.',
			'    Isolated installs default on."',
			"snippet_source: content",
			"",
			"url: https://example.test/post",
			"question: what changed",
			"snippets:",
			"snippet_source: content",
		].join("\n");
		const hits = parseJinaHits(hitText);
		const pages = parseJinaPages(readText);
		expect(hits.map(hit => hit.title)).toEqual(["Bun 1.4 | Bun Blog", "Second hit"]);
		expect(pages.get("https://bun.com/blog/bun-v1.4")).toBe(
			"Catalogs are a new workspace feature. Isolated installs default on.",
		);
		expect(pages.has("https://example.test/post")).toBe(false);

		const deep = normalizeJinaRun(hits, pages, "deep");
		if (!deep.done) throw new Error("expected a finished run");
		expect(deep.sources.map(source => source.url)).toEqual(["https://bun.com/blog/bun-v1.4"]);
		expect(deep.report).toContain("Catalogs are a new workspace feature.");

		const standard = normalizeJinaRun(hits, pages, "standard");
		if (!standard.done) throw new Error("expected a finished run");
		expect(standard.sources.map(source => source.url)).toEqual([
			"https://bun.com/blog/bun-v1.4",
			"https://example.test/post",
		]);
		expect(standard.sources[1].snippet).toBe("Another passage.");
		expect(() => normalizeJinaRun([], new Map(), "deep")).toThrow(/no readable pages/);
	});

	it("reads Opera's chat-completion report and picks the tier model by depth", () => {
		// Grounded chat, minute tier and full ODRA are three backends, hence three ids.
		expect(operaModelId("quick")).toBe("Opera/claude-opus-5-5");
		expect(operaModelId("standard")).toBe("Opera/deep-research");
		expect(operaModelId("deep")).toBe("Opera/deep-research-max");

		const state = normalizeOperaRun({
			model: "deep-research",
			choices: [{ message: { role: "assistant", content: "# Report\n\nFindings. https://src.test/a" } }],
		});
		if (!state.done) throw new Error("expected a finished run");
		expect(state.report).toContain("Findings.");
		expect(state.model).toBe("deep-research");
		expect(state.sources.map(source => source.url)).toEqual(["https://src.test/a"]);
		expect(() => normalizeOperaRun({ choices: [] })).toThrow(/no report/);
	});

	it("drives Gemini's Interactions API and keeps its citation urls", () => {
		expect(geminiAgentId("standard")).toBe("deep-research-preview-04-2026");
		expect(geminiAgentId("deep")).toBe("deep-research-max-preview-04-2026");

		expect(normalizeGeminiStart({ id: "v1_Chdrf00", status: "in_progress" })).toEqual({
			done: false,
			runId: "v1_Chdrf00",
		});
		expect(() => normalizeGeminiStart({ status: "in_progress" })).toThrow(/did not return an id/);

		// A research run reports progress long before it has a report.
		expect(
			normalizeGeminiPoll({ status: "in_progress", steps: [{ content: [{ text: "prompt" }] }] }, "v1_x"),
		).toEqual({ done: false, runId: "v1_x" });

		// A finished run is a transcript: the prompt echo, then several
		// model_output steps whose text is interleaved with generated images, and
		// only the first of those carries the citation annotations.
		const state = normalizeGeminiPoll(
			{
				status: "completed",
				steps: [
					{ type: "user_input", content: [{ type: "text", text: "the prompt" }] },
					{
						type: "model_output",
						content: [
							{
								type: "text",
								text: "# Report\n\nPalo Alto paid $3.35B [cite: 1, 2].",
								annotations: [
									{ url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA" },
									{ url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA" },
									{ url: "https://investors.paloaltonetworks.com/news" },
								],
							},
						],
					},
					{
						type: "model_output",
						content: [
							{ type: "image", data: "", mime_type: "image/png" },
							{ type: "text", text: "## Margin compression\n\nThe rest of the report." },
						],
					},
				],
			},
			"v1_x",
		);
		if (!state.done) throw new Error("expected a finished run");
		// The prompt echo must not appear, and no later step may truncate the report.
		expect(state.report).toStartWith("# Report");
		expect(state.report).toContain("$3.35B");
		expect(state.report).toContain("The rest of the report.");
		expect(state.report).not.toContain("the prompt");
		// Duplicate citation spans collapse to one source.
		expect(state.sources.map(source => source.url)).toEqual([
			"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA",
			"https://investors.paloaltonetworks.com/news",
		]);
		expect(() => normalizeGeminiPoll({ status: "failed", error: { message: "quota" } }, "v1_x")).toThrow(/quota/);
	});

	it("routes a resume handle back to the engine that issued it", () => {
		expect(inferEngineFromRunId("trun_40385e568a6f49fb856fcb2f9ddb9eef")).toBe("parallel");
		expect(inferEngineFromRunId("01a0a379-0213-7101-a693-cbfbc1e9d6ac")).toBe("firecrawl");
		expect(inferEngineFromRunId("v1_ChdrZDZvYXNYd0xxN1p4czBQ")).toBe("gemini");
		expect(inferEngineFromRunId("whatever")).toBeNull();
	});

	it("scales Brave research limits by depth within Brave's ranges and the run budget", () => {
		const now = 1_000_000;
		const args = (depth: "quick" | "standard" | "deep", budgetSeconds = 600) =>
			buildBraveResearchCall(request({ depth, deadline: now + budgetSeconds * 1000 }), now).args;
		expect(args("quick")).toMatchObject({
			enable_research: true,
			research_maximum_number_of_queries: 5,
			research_maximum_number_of_iterations: 1,
			research_maximum_number_of_seconds: 60,
			research_maximum_number_of_results_per_query: 10,
		});
		// Research mode rejects enable_citations with a 422 (live, 2026-12-06).
		expect(args("standard")).not.toHaveProperty("enable_citations");
		for (const depth of ["quick", "standard", "deep"] as const) {
			const limits = args(depth);
			expect(limits.research_maximum_number_of_queries).toBeLessThanOrEqual(50);
			expect(limits.research_maximum_number_of_iterations).toBeLessThanOrEqual(5);
			expect(limits.research_maximum_number_of_seconds).toBeLessThanOrEqual(300);
			expect(limits.research_maximum_number_of_results_per_query).toBeLessThanOrEqual(60);
		}
		// Brave must stop researching before the caller's budget runs out.
		expect(args("deep", 60).research_maximum_number_of_seconds).toBe(45);
		expect(args("deep", 5).research_maximum_number_of_seconds).toBe(1);
	});

	it("keeps Brave's markdown answer and the links it cites", () => {
		const state = normalizeBraveResearchRun(
			"## Bun 1.3\n\n- Isolated installs [bun.com](https://bun.com/blog/bun-v1.3)\n- Catalogs [docs](https://bun.com/docs/catalogs)",
		);
		if (!state.done) throw new Error("expected a finished run");
		expect(state.report).toStartWith("## Bun 1.3\n\n- Isolated installs");
		expect(state.sources.map(source => source.url)).toEqual([
			"https://bun.com/blog/bun-v1.3",
			"https://bun.com/docs/catalogs",
		]);
		expect(() => normalizeBraveResearchRun("  ")).toThrow(ResearchProviderError);
	});
});

describe("deep research tool", () => {
	// The host's ~/.omp/agent/.env is visible to `$env`, so anything that would
	// change which engines are configured is pinned here instead of inherited.
	const inherited = { gemini: process.env.GEMINI_API_KEY, google: process.env.GOOGLE_API_KEY };

	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
		delete process.env.GEMINI_API_KEY;
		delete process.env.GOOGLE_API_KEY;
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
		if (inherited.gemini !== undefined) process.env.GEMINI_API_KEY = inherited.gemini;
		if (inherited.google !== undefined) process.env.GOOGLE_API_KEY = inherited.google;
	});

	it("exposes the engine choice to the model and rejects unknown engines", () => {
		expect(deepResearchSchema({ topic: "t", provider: "parallel", depth: "deep" })).toMatchObject({
			provider: "parallel",
			depth: "deep",
		});
		expect(deepResearchSchema({ topic: "t", provider: "auto" })).toMatchObject({ provider: "auto" });
		expect(deepResearchSchema({ topic: "t", provider: "bing" })).toBeInstanceOf(type.errors);
		expect(deepResearchSchema({ topic: "t", depth: "exhaustive" })).toBeInstanceOf(type.errors);
	});

	it("asks Raycast to ground the request, whatever the model", async () => {
		expect(raycastModelId("standard")).toBe("Raycast/sonar-reasoning-pro");
		const seen: Array<Record<string, unknown>> = [];
		const fetch = (async (_url: string | URL, init?: RequestInit) => {
			seen.push(JSON.parse(String(init?.body ?? "{}")));
			return new Response(JSON.stringify({ model: "sonar", choices: [{ message: { content: "Grounded." } }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof globalThis.fetch;
		const modelRegistry = {
			getProviderBaseUrl: () => "https://gw.test/v1",
			getApiKeyForProvider: async () => "sk-bf-inference",
			getProviderHeaders: () => undefined,
		} as unknown as ModelRegistry;

		const result = await runDeepResearch({ topic: "t", provider: "raycast" }, { fetch, modelRegistry });

		// The shim maps this onto Raycast's own web_search_tool.
		expect(seen[0]).toMatchObject({ model: "Raycast/sonar-reasoning-pro", web_search: true });
		expect(result.details).toMatchObject({ provider: "raycast", status: "complete" });
	});

	it("sends Opera's research to the configured gateway provider, not the MCP endpoint", async () => {
		const seen: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
		const fetch = (async (url: string | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers ?? {});
			seen.push({
				url: String(url),
				auth: headers.get("Authorization") ?? "",
				body: JSON.parse(String(init?.body ?? "{}")),
			});
			return new Response(
				JSON.stringify({
					model: "deep-research",
					choices: [{ message: { content: "Findings. https://s.test/a" } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof globalThis.fetch;
		// Stands in for ModelRegistry: only the provider-scoped lookups are used.
		const modelRegistry = {
			getProviderBaseUrl: (provider: string) => (provider === "bifrost" ? "https://gw.test/v1/" : undefined),
			getApiKeyForProvider: async () => "sk-bf-inference",
			getProviderHeaders: () => undefined,
		} as unknown as ModelRegistry;

		const result = await runDeepResearch(
			{ topic: "who ships what", provider: "opera", depth: "deep" },
			{
				fetch,
				modelRegistry,
			},
		);

		expect(seen).toHaveLength(1);
		// The trailing slash from the configured base URL must not double up.
		expect(seen[0].url).toBe("https://gw.test/v1/chat/completions");
		expect(seen[0].auth).toBe("Bearer sk-bf-inference");
		expect(seen[0].body).toMatchObject({
			model: "Opera/deep-research-max",
			messages: [{ role: "user", content: "who ships what" }],
		});
		expect(result.details).toMatchObject({ provider: "opera", status: "complete", sourceCount: 1 });
	});

	it("returns a cited report from the requested engine", async () => {
		const { fetch, codes } = scriptedFetch([
			{ answer: "Report body.", web_results: [{ name: "Src", url: "https://src.test" }] },
		]);
		const result = await runDeepResearch({ topic: "quantum error correction", provider: "perplexity" }, { fetch });

		expect(codes[0]).toContain("Perplexity_Search.perplexity_research");
		expect(codes[0]).toContain("quantum error correction");
		expect(result.details).toMatchObject({ provider: "perplexity", status: "complete", sourceCount: 1 });
		expect(result.content[0].text).toContain("Report body.");
		expect(result.content[0].text).toContain("[1] Src");
	});

	it("hands back a resumable run instead of discarding paid work", async () => {
		const { fetch } = scriptedFetch([
			{ run_id: "trun_pending1", platform_url: "https://platform.test/trun_pending1" },
		]);
		// A 1s budget expires before the first poll interval, forcing the pending path.
		const result = await runDeepResearch(
			{ topic: "landscape review", provider: "parallel", timeout_seconds: 1 },
			{ fetch },
		);

		expect(result.details).toMatchObject({ provider: "parallel", status: "pending", runId: "trun_pending1" });
		expect(result.content[0].text).toContain('resume: "trun_pending1"');
		expect(result.content[0].text).toContain("https://platform.test/trun_pending1");
	});

	it("collects a finished run from its handle without starting a new one", async () => {
		const markdown = "## Output\n\nDone. [1]\n\n## References\n\n1. https://ref.test/a";
		const { fetch, codes } = scriptedFetch([{ status: "completed", is_active: false }, markdown]);
		const result = await runDeepResearch({ topic: "landscape review", resume: "trun_pending1" }, { fetch });

		expect(codes[0]).toContain("Parallel_Tasks.getstatus");
		expect(codes[1]).toContain("Parallel_Tasks.getresultmarkdown");
		expect(codes.some(code => code.includes("createdeepresearch"))).toBe(false);
		expect(result.details).toMatchObject({ provider: "parallel", status: "complete" });
		expect(result.content[0].text).toContain("Done.");
	});

	it("advances past engines whose upstream reports an error as a successful payload", async () => {
		let call = 0;
		const fetch = (async () => {
			call++;
			// Every hop here answers HTTP 200 with an error payload — the shape that
			// would otherwise be handed to the model as a research report.
			if (call === 1) return gatewayResult({ error: "no subscription", status: 402 });
			if (call === 2) return gatewayResult({ error: "Invalid processor", status: 400, detail: "needs pro" });
			if (call === 3) return gatewayResult({ success: false, error: "agent unavailable" });
			return gatewayResult("Grok findings, see https://x.com/a/status/9");
		}) as unknown as typeof globalThis.fetch;

		const result = await runDeepResearch({ topic: "who shipped what" }, { fetch });

		expect(result.details).toMatchObject({ provider: "xai", status: "complete", sourceCount: 1 });
		expect(result.details.failures).toEqual([
			"perplexity: no subscription",
			'opera: no "bifrost" provider configured for its research models',
			"gemini: the Deep Research agent needs a Gemini API key (GEMINI_API_KEY); OAuth credentials are not accepted by the Interactions API",
			"parallel: Invalid processor — needs pro",
			"firecrawl: agent unavailable",
			'raycast: no "bifrost" provider configured for its research models',
		]);
		expect(result.content[0].text).toContain("Note: perplexity: no subscription");
	});

	it("reads Jina's hits in batches of five and keeps every page that was read", async () => {
		const hits = Array.from(
			{ length: 10 },
			(_, index) => `title: Hit ${index}\nurl: https://hits.test/${index}\nsnippet: hit ${index}`,
		).join("\n");
		const readBatches: number[] = [];
		const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { params?: { arguments?: { code?: string } } };
			const code = body.params?.arguments?.code ?? "";
			if (code.includes("search_web(")) return gatewayResult(hits);
			const urls = [...code.matchAll(/https:\/\/hits\.test\/\d+/g)].map(match => match[0]);
			readBatches.push(urls.length);
			return gatewayResult(
				urls.map(url => `url: ${url}\nsnippets:\n  - "passage for ${url}"\nsnippet_source: content`).join("\n\n"),
			);
		}) as unknown as typeof globalThis.fetch;

		const result = await runDeepResearch({ topic: "batching", provider: "jina", depth: "deep" }, { fetch });

		expect(readBatches).toEqual([5, 5]);
		expect(result.details).toMatchObject({ provider: "jina", status: "complete", sourceCount: 10 });
	});

	it("reports every engine failure when the whole chain is exhausted", async () => {
		const fetch = (async () =>
			gatewayResult({ error: "credits exhausted", status: 402 })) as unknown as typeof globalThis.fetch;
		const failure = await runDeepResearch({ topic: "anything" }, { fetch }).catch((cause: unknown) => cause);

		expect(failure).toBeInstanceOf(ResearchProviderError);
		const message = (failure as ResearchProviderError).message;
		for (const provider of ["perplexity", "opera", "gemini", "parallel", "firecrawl", "raycast", "xai", "jina"]) {
			expect(message).toContain(provider);
		}
	});

	it("runs Brave research only when named and reports a missing Answers plan plainly", async () => {
		// How the gateway's Brave_Search relays the upstream 400 (live, 2026-12-06).
		const planError = {
			error: `400 Bad Request\n${JSON.stringify({
				type: "ErrorResponse",
				error: {
					status: 400,
					detail: "Your plan does not include Answers.",
					meta: { component: "authentication" },
					code: "OPTION_NOT_IN_PLAN",
				},
			})}`,
		};
		const { fetch, codes } = scriptedFetch([planError]);
		const failure = await runDeepResearch({ topic: "bun 1.3", provider: "brave", depth: "quick" }, { fetch }).catch(
			(cause: unknown) => cause,
		);

		expect(codes[0]).toContain("Brave_Search.brave_answers(");
		expect(failure).toBeInstanceOf(ResearchProviderError);
		expect((failure as ResearchProviderError).message).toContain("brave: 400 Your plan does not include Answers.");
		expect((failure as ResearchProviderError).status).toBe(400);

		const auto = scriptedFetch([{ error: "credits exhausted", status: 402 }]);
		await runDeepResearch({ topic: "anything" }, { fetch: auto.fetch }).catch(() => undefined);
		expect(auto.codes.some(code => code.includes("brave_answers"))).toBe(false);
	});

	it("refuses to run without gateway configuration", async () => {
		delete process.env.BIFROST_MCP_API_KEY;
		await expect(runDeepResearch({ topic: "anything" })).rejects.toThrow(
			/BIFROST_MCP_ENDPOINT and BIFROST_MCP_API_KEY/,
		);
	});
});
