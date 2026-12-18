import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { coreSource } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/core";
import type { PaperQuery } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/types";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";

type Call = { url: URL; headers: Record<string, string> };

/** Answers every CORE request with `respond`, recording the URL and headers it was sent with. */
function core(respond: () => Response, calls: Call[] = []): FetchImpl {
	return async (input, init) => {
		const url = new URL(String(input));
		if (url.hostname !== "api.core.ac.uk") throw new Error(`Unexpected fetch in CORE test: ${url}`);
		calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
		return respond();
	};
}

function run(query: Partial<PaperQuery>, fetch: FetchImpl, apiKey?: string) {
	return coreSource.search({ text: "", limit: 5, ...query }, { fetch, signal: AbortSignal.timeout(5_000), apiKey });
}

const DPR_DOI = "10.18653/v1/2020.emnlp-main.550";

// Trimmed from live `GET /v3/search/works/` responses.
const dpr = {
	id: 85600549,
	doi: "10.18653/V1/2020.EMNLP-MAIN.550",
	arxivId: null,
	title: "Dense Passage Retrieval for Open-Domain Question Answering",
	abstract: "<p>Open-domain question answering relies on efficient passage retrieval.</p>",
	authors: [{ name: "Vladimir Karpukhin" }, { name: "Barlas Oguz" }],
	yearPublished: 2020,
	publishedDate: "",
	citationCount: 0,
	downloadUrl: "",
	links: [{ type: "display", url: "https://core.ac.uk/works/85600549" }],
	identifiers: [{ identifier: DPR_DOI, type: "doi" }],
	journals: [],
};
const dynamicRag = {
	id: 391605241,
	doi: null,
	arxivId: null,
	title: "Dynamic Retrieval-Augmented Generation",
	yearPublished: 2024,
	publishedDate: "2024-02-20T00:00:00+00:00",
	citationCount: 12,
	downloadUrl: "",
	links: [
		{ type: "download", url: "https://core.ac.uk/download/615376679.pdf" },
		{ type: "display", url: "https://core.ac.uk/works/391605241" },
	],
	identifiers: [
		{ identifier: "615376679", type: "core_id" },
		{ identifier: "2312.08976", type: "arxiv_id" },
	],
	journals: [{ title: null }, { title: "Journal of Retrieval" }],
};

describe("CORE papers source", () => {
	it("maps works to merge-ready papers", async () => {
		const papers = await run(
			{ text: "retrieval" },
			core(() => Response.json({ results: [dpr, dynamicRag] })),
		);
		expect(papers).toEqual([
			{
				title: "Dense Passage Retrieval for Open-Domain Question Answering",
				doi: DPR_DOI,
				arxiv: undefined,
				url: "https://core.ac.uk/works/85600549",
				pdfUrl: undefined,
				abstract: "Open-domain question answering relies on efficient passage retrieval.",
				authors: ["Vladimir Karpukhin", "Barlas Oguz"],
				venue: undefined,
				published: "2020",
				citations: undefined,
			},
			{
				title: "Dynamic Retrieval-Augmented Generation",
				doi: undefined,
				arxiv: "2312.08976",
				url: "https://core.ac.uk/works/391605241",
				pdfUrl: "https://core.ac.uk/download/615376679.pdf",
				abstract: undefined,
				authors: [],
				venue: "Journal of Retrieval",
				published: "2024-02-20",
				citations: 12,
			},
		]);
	});

	it("prefers the direct download URL over the links list", async () => {
		const work = { ...dpr, downloadUrl: "https://example.org/dpr.pdf", links: dynamicRag.links };
		const [paper] = await run(
			{ text: "dpr" },
			core(() => Response.json({ results: [work] })),
		);
		expect(paper.pdfUrl).toBe("https://example.org/dpr.pdf");
	});

	it("neutralizes Lucene operators outside phrases so CORE does not reject the query", async () => {
		const calls: Call[] = [];
		await run(
			{
				text: '"retrieval-augmented generation" BERT: pre-training (deep AND',
				after: "2018-06-01",
				before: "2020-01-01",
			},
			core(() => Response.json({ results: [] }), calls),
		);
		expect(calls[0].url.pathname).toBe("/v3/search/works/");
		expect(calls[0].url.searchParams.get("q")).toBe(
			'("retrieval-augmented generation" BERT pre training deep) AND yearPublished>=2018 AND yearPublished<=2019',
		);
		expect(calls[0].url.searchParams.get("limit")).toBe("5");
	});

	it("looks a DOI up by field and keeps only records carrying it", async () => {
		const calls: Call[] = [];
		const other = { ...dynamicRag, doi: "10.1609/aaai.v39i19.34203" };
		const papers = await run(
			{ doi: DPR_DOI },
			core(() => Response.json({ results: [dpr, other] }), calls),
		);
		expect(calls[0].url.searchParams.get("q")).toBe(`doi:"${DPR_DOI}"`);
		expect(papers.map(paper => paper.doi)).toEqual([DPR_DOI]);
	});

	it("sends the API key as a bearer token only when one resolves", async () => {
		const calls: Call[] = [];
		const fetch = core(() => Response.json({ results: [] }), calls);
		await run({ text: "rag" }, fetch, "core-test-key");
		await run({ text: "rag" }, fetch);
		expect(calls[0].headers.Authorization).toBe("Bearer core-test-key");
		expect(calls[1].headers.Authorization).toBeUndefined();
	});

	it("reports a rejected key as a CORE HTTP 401", async () => {
		const fetch = core(() => Response.json({ message: "The API key you provided is not valid." }, { status: 401 }));
		const error = await run({ text: "rag" }, fetch, "bad").catch(error => error);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error.status).toBe(401);
		expect(error.message).toBe("CORE HTTP 401: The API key you provided is not valid.");
	});

	it("declines citation hops", () => {
		expect(coreSource.unsupported({ text: "", limit: 5, cites: { doi: DPR_DOI } })).toBe("no citation hops");
		expect(coreSource.unsupported({ text: "rag", limit: 5 })).toBeUndefined();
	});
});
