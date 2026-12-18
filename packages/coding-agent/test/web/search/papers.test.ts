import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	clearPapersCache,
	configuredSources,
	type PapersSearchOptions,
	searchPapers,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/index";
import type { PaperSourceId } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/types";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const keyedStorage = createInMemoryAuthStorage();
keyedStorage.keys.setRuntime("openalex", "oa-test-key");
keyedStorage.keys.setRuntime("semantic-scholar", "s2-test-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = modelRegistry.find("web", "papers")!;

afterAll(() => {
	authStorage.close();
	keyedStorage.close();
});

beforeEach(() => clearPapersCache());

const HOSTS: Record<string, PaperSourceId> = {
	"api.openalex.org": "openalex",
	"api.crossref.org": "crossref",
	"api.semanticscholar.org": "semantic",
	"www.ebi.ac.uk": "europepmc",
};

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** Routes each index's requests by host, recording every requested URL and its headers. */
function indexes(
	routes: Partial<Record<PaperSourceId, Route>>,
	calls: { url: URL; init?: RequestInit }[] = [],
): FetchImpl {
	return async (input, init) => {
		const url = new URL(String(input));
		calls.push({ url, init });
		const route = routes[HOSTS[url.hostname]];
		if (!route) throw new Error(`Unexpected fetch in papers test: ${url}`);
		return route(url, init);
	};
}

const json = (body: unknown) => () => Response.json(body);
const hang: Route = () => Promise.withResolvers<Response>().promise;
const ALL: PaperSourceId[] = ["openalex", "semantic", "europepmc", "crossref"];

function search(query: string, fetch: FetchImpl, options: PapersSearchOptions = {}, storage = authStorage) {
	return searchPapers(
		{ query, authStorage: storage, model, modelRegistry, systemPrompt: "", fetch },
		{ sources: ALL, deadlines: { softMs: 200, hardMs: 400 }, ...options },
	);
}

const RAG_DOI = "10.48550/arxiv.2005.11401";
const DPR_DOI = "10.18653/v1/2020.emnlp-main.550";

const openalexResults = {
	results: [
		{
			id: "https://openalex.org/W1",
			doi: "https://doi.org/10.18653/V1/2020.EMNLP-MAIN.550",
			display_name: "Dense Passage Retrieval for Open-Domain Question Answering",
			publication_date: "2020-11-01",
			authorships: [{ author: { display_name: "Vladimir Karpukhin" } }],
			cited_by_count: 9000,
			abstract_inverted_index: { Open: [0], retrieval: [2], domain: [1] },
			primary_location: { source: { display_name: "EMNLP" } },
			best_oa_location: { pdf_url: "https://aclanthology.org/2020.emnlp-main.550.pdf" },
		},
		{
			id: "https://openalex.org/W2",
			doi: `https://doi.org/${RAG_DOI}`,
			display_name: "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
			publication_date: "2020-05-22",
			cited_by_count: 100,
		},
	],
};

const semanticResults = {
	data: [
		{
			title: "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
			abstract: "Large pre-trained language models store factual knowledge in their parameters.",
			publicationDate: "2020-05-22",
			authors: [
				{ name: "Patrick Lewis" },
				{ name: "Ethan Perez" },
				{ name: "Aleksandra Piktus" },
				{ name: "F. Petroni" },
			],
			citationCount: 22000,
			externalIds: { ArXiv: "2005.11401" },
			openAccessPdf: { url: "https://arxiv.org/pdf/2005.11401" },
		},
		{
			title: "A Semantic Scholar Only Paper About Retrieval",
			year: 2021,
			url: "https://www.semanticscholar.org/paper/abc",
		},
	],
};

const crossrefResults = {
	message: {
		items: [
			{
				DOI: DPR_DOI,
				title: ["Dense Passage Retrieval for Open-Domain Question Answering"],
				issued: { "date-parts": [[2020]] },
				"is-referenced-by-count": 5000,
				abstract:
					"<jats:title>Abstract</jats:title><jats:p>Open-domain <jats:italic>question answering</jats:italic> relies on efficient passage retrieval.</jats:p>",
			},
		],
	},
};

describe("Academic papers provider", () => {
	it("merges the same work across indexes by DOI and arXiv id and ranks agreement first", async () => {
		const response = await search(
			"retrieval",
			indexes({
				openalex: json(openalexResults),
				semantic: json(semanticResults),
				europepmc: json({
					resultList: {
						result: [
							{
								id: "PMC1",
								source: "PMC",
								doi: "10.18653/V1/2020.EMNLP-MAIN.550",
								title: "Dense Passage Retrieval for Open-Domain Question Answering.",
								authorString: "Karpukhin V, Oguz B.",
								pubYear: "2020",
								citedByCount: 12,
							},
						],
					},
				}),
				crossref: json(crossrefResults),
			}),
		);

		expect(response.sources.map(source => source.url)).toEqual([
			`https://doi.org/${DPR_DOI}`,
			// The arXiv-minted DOI only redirects to the abstract page, so it links there directly.
			"https://arxiv.org/abs/2005.11401",
			"https://www.semanticscholar.org/paper/abc",
		]);
		const [dpr, rag] = response.sources;
		// Longest abstract (Crossref, JATS stripped), max citations, the OA PDF, the full date.
		expect(dpr.snippet).toBe(
			"OpenAlex + Europe PMC + Crossref · 9000 citations · EMNLP · PDF: https://aclanthology.org/2020.emnlp-main.550.pdf\nOpen-domain question answering relies on efficient passage retrieval.",
		);
		expect(dpr.publishedDate).toBe("2020-11-01");
		// The arXiv preprint DOI from OpenAlex and the bare arXiv id from Semantic Scholar are one work.
		expect(rag.snippet?.split("\n")[0]).toBe(
			"OpenAlex + Semantic Scholar · 22000 citations · arXiv:2005.11401 · PDF: https://arxiv.org/pdf/2005.11401",
		);
		expect(rag.author).toBe("Patrick Lewis, Ethan Perez, Aleksandra Piktus et al.");
		expect(response.answer).toMatch(
			/^Indexes: OpenAlex 2 \(\d+\.\ds\); Semantic Scholar 2 .*; Europe PMC 1 .*; Crossref 1 .*\.$/,
		);
	});

	it("keeps an index's results when an abstract carries an out-of-range numeric entity", async () => {
		const [item] = crossrefResults.message.items;
		const response = await search(
			"retrieval",
			indexes({
				crossref: json({ message: { items: [{ ...item, abstract: "Bad &#1114112; and &#x7FFFFFFF; &#233;" }] } }),
			}),
			{ sources: ["crossref"] },
		);
		expect(response.sources.map(source => source.snippet)).toEqual([
			"Crossref · 5000 citations\nBad &#1114112; and &#x7FFFFFFF; é",
		]);
	});

	it("turns failing and slow indexes into notes while the answering ones still return", async () => {
		const response = await search(
			"retrieval",
			indexes({
				openalex: json(openalexResults),
				semantic: () =>
					new Response('{"message":"Too Many Requests"}', { status: 429, headers: { "retry-after": "60" } }),
				europepmc: hang,
				crossref: () => new Response("upstream down", { status: 503 }),
			}),
		);
		expect(response.sources).toHaveLength(2);
		expect(response.answer).toContain("Semantic Scholar failed: Semantic Scholar HTTP 429: Too Many Requests;");
		expect(response.answer).toContain("Crossref failed: Crossref HTTP 503: upstream down");
		expect(response.answer).toMatch(/Europe PMC timed out after \d+\.\ds/);
	});

	it("fails only when no index answers", async () => {
		const down = () => new Response("down", { status: 500 });
		const error = await search(
			"retrieval",
			indexes({ openalex: down, semantic: down, europepmc: down, crossref: down }),
		).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect((error as SearchProviderError).status).toBe(503);
		expect((error as SearchProviderError).message).toContain("OpenAlex failed: OpenAlex HTTP 500");
	});

	it("retries a 429 once when the index asks for a short wait", async () => {
		let attempts = 0;
		const response = await search(
			"retrieval",
			indexes({
				semantic: () =>
					++attempts === 1
						? new Response("slow down", { status: 429, headers: { "retry-after": "0" } })
						: Response.json(semanticResults),
			}),
			{ sources: ["semantic"] },
		);
		expect(attempts).toBe(2);
		expect(response.sources).toHaveLength(2);
	});

	it("retries a transport failure once", async () => {
		let attempts = 0;
		const response = await search(
			"retrieval",
			indexes({
				semantic: () => {
					if (++attempts === 1) throw new TypeError("fetch failed");
					return Response.json(semanticResults);
				},
			}),
			// The retry waits 1s, past the default test deadlines.
			{ sources: ["semantic"], deadlines: { softMs: 3_000, hardMs: 3_000 } },
		);
		expect(attempts).toBe(2);
		expect(response.sources).toHaveLength(2);
	});

	it("looks a doi: directive up directly in every index", async () => {
		const calls: { url: URL }[] = [];
		const response = await search(
			"doi:https://doi.org/10.18653/V1/2020.emnlp-main.550 ignored words",
			indexes(
				{
					openalex: json(openalexResults.results[0]),
					semantic: () => new Response("not found", { status: 404 }),
					europepmc: json({ resultList: { result: [] } }),
					crossref: json({ message: crossrefResults.message.items[0] }),
				},
				calls,
			),
		);
		const requested = calls.map(({ url }) => `${url.hostname}${decodeURIComponent(url.pathname)}`);
		expect(requested).toContain(`api.openalex.org/works/doi:${DPR_DOI}`);
		expect(requested).toContain(`api.crossref.org/works/${DPR_DOI}`);
		expect(requested).toContain(`api.semanticscholar.org/graph/v1/paper/DOI:${DPR_DOI}`);
		const epmc = calls.find(({ url }) => url.hostname === "www.ebi.ac.uk")!.url;
		expect(epmc.searchParams.get("query")).toBe(`DOI:"${DPR_DOI}"`);
		expect(response.sources.map(source => source.url)).toEqual([`https://doi.org/${DPR_DOI}`]);
		expect(response.answer).toContain("Semantic Scholar 0");
	});

	it("resolves cites: through OpenAlex and skips indexes without citation hops", async () => {
		const calls: { url: URL }[] = [];
		const response = await search(
			`cites:${DPR_DOI}`,
			indexes(
				{
					openalex: url =>
						url.pathname.startsWith("/works/doi:")
							? Response.json({ id: "https://openalex.org/W42" })
							: Response.json(openalexResults),
					semantic: json({ data: [{ citingPaper: semanticResults.data[1] }] }),
				},
				calls,
			),
		);
		const list = calls.find(({ url }) => url.hostname === "api.openalex.org" && url.pathname === "/works")!.url;
		expect(list.searchParams.get("filter")).toBe("cites:W42");
		expect(list.searchParams.get("sort")).toBe("cited_by_count:desc");
		const s2 = calls.find(({ url }) => url.hostname === "api.semanticscholar.org")!.url;
		expect(decodeURIComponent(s2.pathname)).toBe(`/graph/v1/paper/DOI:${DPR_DOI}/citations`);
		expect(response.sources).toHaveLength(3);
		expect(response.answer).toContain("Europe PMC skipped: no citation hops by DOI");
		expect(response.answer).toContain("Crossref skipped: no citation hops");
	});

	it("maps refs: on an arXiv id to the references edge and OpenAlex cited_by filter", async () => {
		const calls: { url: URL }[] = [];
		await search(
			"refs:arXiv:2005.11401v2",
			indexes(
				{
					openalex: url =>
						url.pathname.startsWith("/works/doi:")
							? Response.json({ id: "https://openalex.org/W7" })
							: Response.json({ results: [] }),
					semantic: json({ data: [] }),
				},
				calls,
			),
			{ sources: ["openalex", "semantic"] },
		);
		const paths = calls.map(({ url }) => decodeURIComponent(url.pathname));
		expect(paths).toContain(`/works/doi:${RAG_DOI}`);
		expect(paths).toContain("/graph/v1/paper/ARXIV:2005.11401/references");
		const list = calls.find(({ url }) => url.pathname === "/works")!.url;
		expect(list.searchParams.get("filter")).toBe("cited_by:W7");
	});

	it("maps after:/before: onto each index's inclusive date filter", async () => {
		const calls: { url: URL }[] = [];
		const empty = json({});
		await search(
			'"dense retrieval" after:2021-01-01 before:2023-01-01',
			indexes({ openalex: empty, semantic: empty, europepmc: empty, crossref: empty }, calls),
		);
		const params = (host: string) => calls.find(({ url }) => url.hostname === host)!.url.searchParams;
		expect(params("api.openalex.org").get("filter")).toBe(
			"from_publication_date:2021-01-01,to_publication_date:2022-12-31",
		);
		expect(params("api.openalex.org").get("search")).toBe('"dense retrieval"');
		expect(params("api.crossref.org").get("filter")).toBe("from-pub-date:2021-01-01,until-pub-date:2022-12-31");
		expect(params("api.crossref.org").get("query.bibliographic")).toBe("dense retrieval");
		expect(params("api.semanticscholar.org").get("publicationDateOrYear")).toBe("2021-01-01:2022-12-31");
		expect(params("www.ebi.ac.uk").get("query")).toBe(
			'("dense retrieval") AND FIRST_PDATE:[2021-01-01 TO 2022-12-31]',
		);
	});

	it("sends configured credentials and the contact address", async () => {
		const calls: { url: URL; init?: RequestInit }[] = [];
		const empty = json({});
		await search(
			"retrieval",
			indexes({ openalex: empty, semantic: empty, crossref: empty }, calls),
			{ sources: ["openalex", "semantic", "crossref"], email: "me@example.org" },
			keyedStorage,
		);
		const call = (host: string) => calls.find(({ url }) => url.hostname === host)!;
		expect(call("api.openalex.org").url.searchParams.get("api_key")).toBe("oa-test-key");
		expect(call("api.openalex.org").url.searchParams.get("mailto")).toBe("me@example.org");
		expect(new Headers(call("api.semanticscholar.org").init?.headers).get("x-api-key")).toBe("s2-test-key");
		expect(call("api.crossref.org").url.searchParams.get("mailto")).toBe("me@example.org");
	});

	it("serves a repeated search from the cache", async () => {
		const calls: { url: URL }[] = [];
		const fetch = indexes({ openalex: json(openalexResults) }, calls);
		const first = await search("Dense  Retrieval", fetch, { sources: ["openalex"] });
		const second = await search("dense retrieval", fetch, { sources: ["openalex"] });
		expect(calls).toHaveLength(1);
		expect(second.sources).toEqual(first.sources);
		expect(second.answer).toBe(`${first.answer} (cached)`);
	});

	it("rejects malformed directives and queries with nothing to search", async () => {
		const fetch = indexes({});
		for (const query of ["doi:not-a-doi", "cites:nonsense", "after:2020-01-01"]) {
			const error = await search(query, fetch).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(SearchProviderError);
			expect((error as SearchProviderError).status).toBe(400);
		}
	});

	it("reads the index list from settings and refuses unknown indexes", () => {
		expect(configuredSources(undefined)).toEqual([
			"openalex",
			"semantic",
			"europepmc",
			"crossref",
			"scholar",
			"core",
		]);
		expect(configuredSources(" Crossref, openalex ,crossref")).toEqual(["crossref", "openalex"]);
		expect(() => configuredSources("openalex,arxiv")).toThrow(/Unknown papers source "arxiv"/);
	});

	it("leaves web/papers out of the default web chain, so no search reaches it unless a selector names it", async () => {
		const settings = await Settings.init({ inMemory: true });
		try {
			const registry = new ModelRegistry(authStorage, undefined, { settings });
			const pool = roleCandidatePool("web", settings, registry);
			const chain = resolveRoleChain("web", settings, pool);
			const id = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

			// Selectable: the web role's pool resolves it, as a `web/papers` selector does.
			expect(pool.map(id)).toContain("web/papers");
			// The chain a search without a selector walks (default role, default fallbacks) never names it.
			expect(chain.map(({ model }) => id(model))).not.toContain("web/papers");
		} finally {
			resetSettingsForTest();
		}
	});
});
