/**
 * OpenAlex adapter: broadest single index (journals, proceedings, arXiv,
 * PubMed), with citation counts, OA PDF links and cheap citation hops.
 *
 * Keyless calls share a small per-IP daily budget; an `openalex` credential
 * (`OPENALEX_API_KEY`, free) gets its own. Docs: https://developers.openalex.org
 */
import { SearchProviderError } from "../../types";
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
	refDoi,
	type SourceContext,
	type WorkRef,
} from "./types";

const WORKS_URL = "https://api.openalex.org/works";
const SELECT =
	"id,doi,display_name,publication_date,authorships,cited_by_count,abstract_inverted_index,primary_location,best_oa_location";
const MAX_AUTHORS = 10;

interface Location {
	landing_page_url?: string | null;
	pdf_url?: string | null;
	source?: { display_name?: string | null } | null;
}

interface Work {
	id?: string | null;
	doi?: string | null;
	display_name?: string | null;
	publication_date?: string | null;
	authorships?: { author?: { display_name?: string | null } | null }[] | null;
	cited_by_count?: number | null;
	abstract_inverted_index?: Record<string, number[]> | null;
	primary_location?: Location | null;
	best_oa_location?: Location | null;
}

/** OpenAlex ships abstracts as word → positions; rebuild the running text. */
export function rebuildAbstract(index: Record<string, number[]> | null | undefined): string | undefined {
	if (!index) return undefined;
	const words: string[] = [];
	for (const [word, positions] of Object.entries(index)) {
		for (const position of positions) words[position] = word;
	}
	return cleanText(words.filter(Boolean).join(" "));
}

function toPaper(work: Work): Paper | undefined {
	const title = cleanText(work.display_name, 400);
	if (!title) return undefined;
	const doi = normalizeDoi(work.doi);
	const landing = work.primary_location?.landing_page_url ?? undefined;
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi) ?? normalizeArxivId(landing),
		url: landing ?? work.id ?? undefined,
		pdfUrl: work.best_oa_location?.pdf_url ?? undefined,
		abstract: rebuildAbstract(work.abstract_inverted_index),
		authors: (work.authorships ?? [])
			.slice(0, MAX_AUTHORS)
			.flatMap(authorship => cleanText(authorship.author?.display_name, 100) ?? []),
		venue: cleanText(work.primary_location?.source?.display_name, 200),
		published: work.publication_date ?? undefined,
		citations: count(work.cited_by_count),
	};
}

function baseParams(context: SourceContext): URLSearchParams {
	const params = new URLSearchParams({ select: SELECT });
	if (context.apiKey) params.set("api_key", context.apiKey);
	if (context.email) params.set("mailto", context.email);
	return params;
}

function headers(context: SourceContext): Record<string, string> {
	return { "User-Agent": userAgent(context.email) };
}

/** Bare OpenAlex work id (`W123`) for a directive operand, resolving DOIs through one lookup. */
async function workId(ref: WorkRef, context: SourceContext): Promise<string> {
	if (ref.openalex) return ref.openalex;
	const doi = refDoi(ref);
	const params = baseParams(context);
	params.set("select", "id");
	const work = doi
		? await getJson<Work>("OpenAlex", `${WORKS_URL}/doi:${doi}?${params}`, context, headers(context))
		: undefined;
	const id = work?.id?.match(/W\d+$/)?.[0];
	if (!id) throw new SearchProviderError("papers", `OpenAlex has no work for ${doi ?? "that id"}`, 404);
	return id;
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const params = baseParams(context);
	if (query.doi) {
		const work = await getJson<Work>(
			"OpenAlex",
			`${WORKS_URL}/doi:${query.doi}?${params}`,
			context,
			headers(context),
		);
		return work ? [toPaper(work)].filter(paper => paper !== undefined) : [];
	}
	const filters: string[] = [];
	if (query.cites) filters.push(`cites:${await workId(query.cites, context)}`);
	if (query.refs) filters.push(`cited_by:${await workId(query.refs, context)}`);
	if (query.after) filters.push(`from_publication_date:${query.after}`);
	if (query.before) filters.push(`to_publication_date:${dayBefore(query.before)}`);
	if (filters.length > 0) params.set("filter", filters.join(","));
	if (query.text) params.set("search", query.text);
	// A pure citation hop has no relevance score; surface the most-cited works first.
	else params.set("sort", "cited_by_count:desc");
	params.set("per_page", String(query.limit));
	const data = await getJson<{ results?: Work[] | null }>(
		"OpenAlex",
		`${WORKS_URL}?${params}`,
		context,
		headers(context),
	);
	return (data?.results ?? []).flatMap(work => toPaper(work) ?? []);
}

export const openAlexSource: PaperSource = {
	id: "openalex",
	label: "OpenAlex",
	keyProvider: "openalex",
	unsupported: () => undefined,
	search,
};
