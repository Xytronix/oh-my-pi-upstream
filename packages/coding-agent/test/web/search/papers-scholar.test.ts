import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { mergePapers } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/merge";
import { googleScholarSource } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/scholar";
import type { PaperQuery } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/types";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// Gateway resolution falls back to the user mcp.json; keep the developer's own out of these tests.
const isolatedAgentDir = TempDir.createSync("@pi-papers-scholar-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

/** One gateway JSON-RPC response carrying a Starlark return value. */
function gatewayReply(value: unknown): Response {
	const transcript = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n\nEnvironment:\n  Note: Starlark.`;
	return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: transcript }] } });
}

/** Gateway stub answering every call with `response`, recording the Starlark code sent. */
function gateway(response: () => Response, codes: string[] = []): FetchImpl {
	return async (input, init) => {
		if (new URL(String(input)).hostname !== "gateway.test") throw new Error(`Unexpected fetch: ${input}`);
		codes.push(JSON.parse(String(init?.body)).params.arguments.code);
		return response();
	};
}

function run(fetch: FetchImpl, query: Partial<PaperQuery> = {}) {
	return googleScholarSource.search(
		{ text: "retrieval augmented generation", limit: 12, ...query },
		{ fetch, signal: new AbortController().signal },
	);
}

describe("Google Scholar papers source", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
	});

	it("maps organic results: PDF links, byline venue and year, DOI or arXiv only when the record names one", async () => {
		const papers = await run(
			gateway(() =>
				gatewayReply({
					error: null,
					results: [
						{
							title: "Retrieval-augmented generation for knowledge-intensive NLP tasks",
							link: "https://proceedings.neurips.cc/paper/2020/hash/6b49-Abstract.html",
							snippet: "… a general-purpose fine-tuning recipe …",
							summary:
								"P Lewis, E Perez - Advances in neural information processing systems, 2020 - proceedings.neurips.cc",
							authors: ["P Lewis", "E Perez"],
							cited_by: 9120,
							pdfs: ["https://proceedings.neurips.cc/paper/2020/file/6b49-Paper.pdf"],
							type: null,
						},
						{
							title: "LightRAG: Simple and Fast Retrieval-Augmented Generation.",
							link: "https://aclanthology.org/2025.findings-emnlp.568.pdf",
							summary: "Z Guo, L Xia - EMNLP (Findings), 2025 - aclanthology.org",
							authors: [],
							pdfs: [],
							type: "Pdf",
						},
						{
							title: "Question Answering System Based on Retrieval-augmented Generation",
							link: "https://dl.acm.org/doi/abs/10.1145/3783669.3783745",
							summary: "Y Lin, W Zhang - … of the 2025 International Conference on …, 2025 - dl.acm.org",
							authors: ["Y Lin", "W Zhang"],
							cited_by: 1,
							pdfs: [],
						},
						{
							title: "Not all attention is all you need",
							link: "https://www.semanticscholar.org/paper/abc",
							summary: "H Wu, H Zhao - arXiv preprint arXiv:2104.04692, 2021 - semanticscholar.org",
							authors: ["H Wu"],
							pdfs: [],
						},
						{ title: null, link: "https://example.org/untitled", pdfs: [] },
					],
				}),
			),
		);

		expect(papers).toEqual([
			{
				title: "Retrieval-augmented generation for knowledge-intensive NLP tasks",
				doi: undefined,
				arxiv: undefined,
				url: "https://proceedings.neurips.cc/paper/2020/hash/6b49-Abstract.html",
				pdfUrl: "https://proceedings.neurips.cc/paper/2020/file/6b49-Paper.pdf",
				abstract: "… a general-purpose fine-tuning recipe …",
				authors: ["P Lewis", "E Perez"],
				venue: "Advances in neural information processing systems",
				published: "2020",
				citations: 9120,
			},
			{
				title: "LightRAG: Simple and Fast Retrieval-Augmented Generation.",
				doi: undefined,
				arxiv: undefined,
				url: "https://aclanthology.org/2025.findings-emnlp.568.pdf",
				// A `Pdf`-typed result with no listed resource: its main link is the PDF.
				pdfUrl: "https://aclanthology.org/2025.findings-emnlp.568.pdf",
				abstract: undefined,
				authors: [],
				venue: "EMNLP (Findings)",
				published: "2025",
				citations: undefined,
			},
			{
				title: "Question Answering System Based on Retrieval-augmented Generation",
				doi: "10.1145/3783669.3783745",
				arxiv: undefined,
				url: "https://dl.acm.org/doi/abs/10.1145/3783669.3783745",
				pdfUrl: undefined,
				abstract: undefined,
				authors: ["Y Lin", "W Zhang"],
				// Scholar truncated the venue; a fragment is worse than none.
				venue: undefined,
				published: "2025",
				citations: 1,
			},
			{
				title: "Not all attention is all you need",
				doi: undefined,
				arxiv: "2104.04692",
				url: "https://www.semanticscholar.org/paper/abc",
				pdfUrl: undefined,
				abstract: undefined,
				authors: ["H Wu"],
				venue: "arXiv preprint arXiv:2104.04692",
				published: "2021",
				citations: undefined,
			},
		]);
	});

	it("merges a DOI-less Scholar entry into the same work from a DOI index on title and year", async () => {
		const [scholar] = await run(
			gateway(() =>
				gatewayReply({
					results: [
						{
							title: "Retrieval-augmented generation for knowledge-intensive nlp tasks",
							link: "https://proceedings.neurips.cc/paper/2020/hash/6b49-Abstract.html",
							summary:
								"P Lewis - Advances in neural information processing systems, 2020 - proceedings.neurips.cc",
							cited_by: 9120,
							pdfs: ["https://proceedings.neurips.cc/paper/2020/file/6b49-Paper.pdf"],
						},
					],
				}),
			),
		);
		const merged = mergePapers([
			{
				source: "openalex",
				papers: [
					{
						title: "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
						doi: "10.48550/arxiv.2005.11401",
						arxiv: "2005.11401",
						authors: ["Patrick Lewis"],
						published: "2020-05-22",
						citations: 4100,
					},
				],
			},
			{ source: "scholar", papers: [scholar] },
		]);
		expect(merged).toHaveLength(1);
		expect(merged[0].sources).toEqual(["openalex", "scholar"]);
		expect(merged[0].paper.doi).toBe("10.48550/arxiv.2005.11401");
		expect(merged[0].paper.pdfUrl).toBe("https://proceedings.neurips.cc/paper/2020/file/6b49-Paper.pdf");
	});

	it("caps the request at SerpApi's 20-result page and widens date bounds to whole years", async () => {
		const codes: string[] = [];
		await run(
			gateway(() => gatewayReply({ results: [] }), codes),
			{ limit: 40, after: "2019-06-01", before: "2023-01-01" },
		);
		expect(codes[0]).toContain('"engine": "google_scholar"');
		expect(codes[0]).toContain('"num": 20');
		expect(codes[0]).toContain('"as_ylo": 2019');
		// `before:` is exclusive: 2023-01-01 means nothing after 2022.
		expect(codes[0]).toContain('"as_yhi": 2022');
	});

	it("answers empty for SerpApi's no-results error and fails on any other", async () => {
		const none = await run(
			gateway(() => gatewayReply({ error: "Google hasn't returned any results for this query.", results: [] })),
		);
		expect(none).toEqual([]);

		const failure = await run(
			gateway(() => gatewayReply({ error: "Your account has run out of searches.", results: [] })),
		).catch((cause: unknown) => cause);
		expect(failure).toBeInstanceOf(SearchProviderError);
		expect((failure as SearchProviderError).provider).toBe("papers");
		expect((failure as SearchProviderError).status).toBe(502);
		expect((failure as SearchProviderError).message).toContain(
			"Google Scholar: SerpApi error: Your account has run out",
		);
	});

	it("maps gateway transport failures to papers errors that keep the HTTP status", async () => {
		const unauthorized = await run(
			gateway(() => new Response(JSON.stringify({ error: { message: "invalid virtual key" } }), { status: 401 })),
		).catch((cause: unknown) => cause);
		expect(unauthorized).toBeInstanceOf(SearchProviderError);
		expect((unauthorized as SearchProviderError).provider).toBe("papers");
		expect((unauthorized as SearchProviderError).status).toBe(401);
		expect((unauthorized as SearchProviderError).message).toStartWith("Google Scholar: ");
		expect((unauthorized as SearchProviderError).message).toContain("invalid virtual key");

		// A sandbox runtime error arrives as HTTP 200 without a return value.
		const runtime = await run(
			gateway(() =>
				Response.json({
					jsonrpc: "2.0",
					id: 1,
					result: { content: [{ type: "text", text: "Execution runtime error:\nkey not found" }] },
				}),
			),
		).catch((cause: unknown) => cause);
		expect(runtime).toBeInstanceOf(SearchProviderError);
		expect((runtime as SearchProviderError).status).toBe(502);
	});

	it("skips lookups and citation hops, and an unconfigured gateway, instead of answering a different question", () => {
		const base: PaperQuery = { text: "", limit: 12 };
		expect(googleScholarSource.unsupported({ ...base, doi: "10.1145/3366423.3380306" })).toBeString();
		expect(googleScholarSource.unsupported({ ...base, text: "rag", cites: { doi: "10.1/x" } })).toBeString();
		expect(googleScholarSource.unsupported({ ...base, text: "rag" })).toBeUndefined();
		delete process.env.BIFROST_MCP_API_KEY;
		expect(googleScholarSource.unsupported({ ...base, text: "rag" })).toContain("not configured");
	});
});
