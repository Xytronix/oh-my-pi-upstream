/**
 * Semantic Scholar adapter: strong relevance ranking over CS/biomed, arXiv
 * ids, OA PDF links, and citation/reference hops by DOI or arXiv id.
 *
 * Keyless calls draw on one pool shared by every anonymous client and often
 * answer 429; a `semantic-scholar` credential (`SEMANTIC_SCHOLAR_API_KEY`)
 * gets a dedicated rate. Docs: https://api.semanticscholar.org/api-docs/graph
 */
import { getJson, userAgent } from "./http";
import {
	cleanText,
	count,
	dayBefore,
	normalizeArxivId,
	normalizeDoi,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type SourceContext,
	type WorkRef,
} from "./types";

const GRAPH_URL = "https://api.semanticscholar.org/graph/v1/paper";
const FIELDS = "title,abstract,publicationDate,year,authors,citationCount,externalIds,openAccessPdf,url,venue";
const MAX_AUTHORS = 10;

interface S2Paper {
	title?: string | null;
	abstract?: string | null;
	publicationDate?: string | null;
	year?: number | null;
	authors?: { name?: string | null }[] | null;
	citationCount?: number | null;
	externalIds?: { DOI?: string | null; ArXiv?: string | null } | null;
	openAccessPdf?: { url?: string | null } | null;
	url?: string | null;
	venue?: string | null;
}

function toPaper(paper: S2Paper | null | undefined): Paper | undefined {
	const title = cleanText(paper?.title, 400);
	if (!paper || !title) return undefined;
	const doi = normalizeDoi(paper.externalIds?.DOI);
	return {
		title,
		doi,
		arxiv: normalizeArxivId(paper.externalIds?.ArXiv) ?? normalizeArxivId(doi),
		url: paper.url ?? undefined,
		pdfUrl: paper.openAccessPdf?.url || undefined,
		abstract: cleanText(paper.abstract),
		authors: (paper.authors ?? []).slice(0, MAX_AUTHORS).flatMap(author => cleanText(author.name, 100) ?? []),
		venue: cleanText(paper.venue, 200),
		published: paper.publicationDate ?? (paper.year ? String(paper.year) : undefined),
		citations: count(paper.citationCount),
	};
}

/** Semantic Scholar paper id for a directive operand; OpenAlex ids have no mapping. */
function paperId(ref: WorkRef): string | undefined {
	if (ref.arxiv) return `ARXIV:${ref.arxiv}`;
	return ref.doi ? `DOI:${ref.doi}` : undefined;
}

function unsupported(query: PaperQuery): string | undefined {
	const hop = query.cites ?? query.refs;
	if (!hop) return undefined;
	if (!paperId(hop)) return "citation hops need a DOI or arXiv id";
	if (query.text) return "citation hops cannot be keyword-filtered";
	return undefined;
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const headers: Record<string, string> = { "User-Agent": userAgent(context.email) };
	if (context.apiKey) headers["x-api-key"] = context.apiKey;
	const params = new URLSearchParams({ fields: FIELDS });
	if (query.doi) {
		const paper = await getJson<S2Paper>(
			"Semantic Scholar",
			`${GRAPH_URL}/DOI:${query.doi}?${params}`,
			context,
			headers,
		);
		const normalized = toPaper(paper);
		return normalized ? [normalized] : [];
	}
	params.set("limit", String(query.limit));
	const hop = query.cites ?? query.refs;
	if (hop) {
		const edge = query.cites ? "citations" : "references";
		const data = await getJson<{ data?: { citingPaper?: S2Paper; citedPaper?: S2Paper }[] | null }>(
			"Semantic Scholar",
			`${GRAPH_URL}/${paperId(hop)}/${edge}?${params}`,
			context,
			headers,
		);
		return (data?.data ?? []).flatMap(link => toPaper(query.cites ? link.citingPaper : link.citedPaper) ?? []);
	}
	// The search endpoint matches no hyphenated terms and takes no operators.
	params.set("query", query.text.replace(/["-]/g, " ").replace(/\s+/g, " ").trim());
	if (query.after || query.before) {
		params.set("publicationDateOrYear", `${query.after ?? ""}:${query.before ? dayBefore(query.before) : ""}`);
	}
	const data = await getJson<{ data?: S2Paper[] | null }>(
		"Semantic Scholar",
		`${GRAPH_URL}/search?${params}`,
		context,
		headers,
	);
	return (data?.data ?? []).flatMap(paper => toPaper(paper) ?? []);
}

export const semanticScholarSource: PaperSource = {
	id: "semantic",
	label: "Semantic Scholar",
	keyProvider: "semantic-scholar",
	unsupported,
	search,
};
