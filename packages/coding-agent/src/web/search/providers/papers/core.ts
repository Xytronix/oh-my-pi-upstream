/**
 * CORE adapter: aggregated open-access repository content (institutional
 * repositories, arXiv, journals), strongest at finding a hosted full-text PDF.
 *
 * Keyless calls work at a low rate; a `core` credential (`CORE_API_KEY`, free)
 * raises it. Docs: https://api.core.ac.uk/docs/v3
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
} from "./types";

// The slashless path answers 200 with an HTML redirect page instead of JSON.
const SEARCH_URL = "https://api.core.ac.uk/v3/search/works/";
const WORK_URL = "https://core.ac.uk/works";
const MAX_AUTHORS = 10;

interface Work {
	id?: number | null;
	doi?: string | null;
	arxivId?: string | null;
	title?: string | null;
	abstract?: string | null;
	authors?: { name?: string | null }[] | null;
	yearPublished?: number | null;
	publishedDate?: string | null;
	citationCount?: number | null;
	downloadUrl?: string | null;
	links?: { type?: string | null; url?: string | null }[] | null;
	identifiers?: { identifier?: string | null; type?: string | null }[] | null;
	journals?: { title?: string | null }[] | null;
}

function toPaper(work: Work): Paper | undefined {
	const title = cleanText(work.title, 400);
	if (!title) return undefined;
	const ids = new Map(work.identifiers?.map(entry => [entry.type, entry.identifier ?? undefined]));
	const links = new Map(work.links?.map(entry => [entry.type, entry.url || undefined]));
	const doi = normalizeDoi(work.doi) ?? normalizeDoi(ids.get("doi"));
	return {
		title,
		doi,
		arxiv: normalizeArxivId(work.arxivId) ?? normalizeArxivId(ids.get("arxiv_id")) ?? normalizeArxivId(doi),
		url: links.get("display") ?? (work.id ? `${WORK_URL}/${work.id}` : undefined),
		pdfUrl: work.downloadUrl || links.get("download"),
		abstract: cleanText(work.abstract),
		authors: (work.authors ?? []).slice(0, MAX_AUTHORS).flatMap(author => cleanText(author.name, 100) ?? []),
		venue: cleanText(work.journals?.find(journal => journal.title)?.title, 200),
		published:
			work.publishedDate?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ??
			(work.yearPublished ? String(work.yearPublished) : undefined),
		// CORE reports 0 for works it has no citation data on, which is nearly all of them.
		citations: count(work.citationCount) || undefined,
	};
}

/**
 * Keyword text as a CORE query. CORE parses full Lucene syntax and fails the
 * whole request on stray operators (`BERT: pre-training` names a field, an
 * unbalanced `(` is a parse error), so outside quoted phrases operator
 * characters and the boolean keywords become plain spaces.
 */
function keywords(text: string): string {
	return text
		.split(/("[^"]*")/)
		.map((part, index) =>
			index % 2 === 1
				? part.replace(/\\/g, " ")
				: part.replace(/[+\-!(){}[\]^"~*?:\\/&|]/g, " ").replace(/\b(?:AND|OR|NOT)\b/g, " "),
		)
		.join("")
		.replace(/\s+/g, " ")
		.trim();
}

/** CORE filters dates by year only, so `after:`/`before:` widen to whole years. */
function queryString(query: PaperQuery): string {
	if (query.doi) return `doi:"${query.doi}"`;
	const clauses: string[] = [];
	const text = keywords(query.text);
	if (text) clauses.push(text.includes(" ") ? `(${text})` : text);
	if (query.after) clauses.push(`yearPublished>=${query.after.slice(0, 4)}`);
	if (query.before) clauses.push(`yearPublished<=${dayBefore(query.before).slice(0, 4)}`);
	return clauses.join(" AND ");
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const params = new URLSearchParams({ q: queryString(query), limit: String(query.limit) });
	const headers: Record<string, string> = { "User-Agent": userAgent(context.email) };
	if (context.apiKey) headers.Authorization = `Bearer ${context.apiKey}`;
	const data = await getJson<{ results?: Work[] | null }>("CORE", `${SEARCH_URL}?${params}`, context, headers);
	const papers = (data?.results ?? []).flatMap(work => toPaper(work) ?? []);
	// CORE holds one record per hosting repository; a lookup keeps every copy of the DOI so the merge can pick a PDF.
	return query.doi ? papers.filter(paper => paper.doi === query.doi) : papers;
}

export const coreSource: PaperSource = {
	id: "core",
	label: "CORE",
	keyProvider: "core",
	unsupported: query => (query.cites || query.refs ? "no citation hops" : undefined),
	search,
};
