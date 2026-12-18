/**
 * Google Scholar adapter, via SerpApi behind the Bifrost MCP gateway.
 *
 * Fork-only and keyed: it runs on the gateway's virtual key
 * (`BIFROST_MCP_ENDPOINT` / `BIFROST_MCP_API_KEY`), which also holds the
 * SerpApi grant, and is never part of the keyless upstream papers extraction.
 *
 * Scholar's coverage reaches books, theses, and preprint mirrors the other
 * indexes miss, but its records are thin: no DOI field, a byline summary in
 * place of structured venue and date, and a query-biased snippet in place of
 * an abstract. Entries therefore merge on title + year unless the landing
 * link or byline names a DOI or arXiv id.
 *
 * SerpApi's full JSON reply (40-60 KB) exceeds the gateway's 32 KiB
 * `executeToolCode` cap, and its Markdown rendering drops the byline, citation
 * count, and PDF links, so the call projects the JSON inside the gateway
 * sandbox down to the fields mapped here.
 */
import {
	asArray,
	asRecord,
	callGatewayCode,
	GatewayError,
	resolveGatewayConfig,
	toStarlark,
} from "../../../gateway/bifrost-mcp";
import { SearchProviderError } from "../../types";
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

const LABEL = "Google Scholar";
/** SerpApi's `num` ceiling for the `google_scholar` engine. */
const MAX_RESULTS = 20;
const MAX_AUTHORS = 10;
/** Snippets are fragments; capped so one never outweighs an index's real abstract in the merge. */
const MAX_SNIPPET_CHARS = 400;
/** SerpApi's in-band answer for a query with no hits: an empty result, not a failure. */
const NO_RESULTS = /hasn't returned any results/i;

/**
 * Starlark run in the gateway sandbox: the SerpAPI tool's FastMCP envelope
 * (`{"result": "<json>"}`) is decoded and each organic result reduced to the
 * fields {@link toPaper} reads, so the reply stays far below the 32 KiB cap.
 */
function projectionCode(params: Record<string, unknown>): string {
	return `r = SerpAPI.search(mode="compact", params=${toStarlark(params)})
raw = r.get("result", r) if type(r) == "dict" else r
d = json.decode(raw) if type(raw) == "string" and raw.strip().startswith("{") else raw
d = d if type(d) == "dict" else {"error": str(d)[:300]}
result = {
    "error": d.get("error"),
    "results": [{
        "title": o.get("title"),
        "link": o.get("link"),
        "snippet": o.get("snippet"),
        "type": o.get("type"),
        "summary": (o.get("publication_info") or {}).get("summary"),
        "authors": [a.get("name") for a in ((o.get("publication_info") or {}).get("authors") or [])],
        "cited_by": ((o.get("inline_links") or {}).get("cited_by") or {}).get("total"),
        "pdfs": [x.get("link") for x in (o.get("resources") or []) if x.get("file_format") == "PDF" and x.get("link")],
    } for o in (d.get("organic_results") or [])],
}`;
}

/** One organic result as {@link projectionCode} returns it. */
interface ScholarResult {
	title?: unknown;
	link?: unknown;
	snippet?: unknown;
	type?: unknown;
	summary?: unknown;
	authors?: unknown;
	cited_by?: unknown;
	pdfs?: unknown;
}

const YEAR = /(?:^|\D)((?:1[5-9]|20)\d{2})(?!\d)/g;
const BYLINE_ARXIV = /\barXiv:(\d{4}\.\d{4,5})/i;
const HOST = /^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i;
/** DOI in a publisher landing path (`/doi/abs/10.1145/…`) or a doi.org link. */
const LINK_DOI = /(?:\/doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^?#\s]+)/i;

/**
 * Venue and year from Scholar's byline, `Authors - Venue, Year - host`, where
 * venue, year, and host may each be missing. The venue is dropped when
 * Scholar truncated it (`… of the 2025 Conference on …`).
 */
function parseByline(summary: string | undefined): { venue?: string; year?: string } {
	const parts = summary?.split(" - ").map(part => part.trim()) ?? [];
	if (parts.length > 1 && HOST.test(parts[parts.length - 1])) parts.pop();
	if (parts.length < 2) return {};
	const middle = parts.slice(1).join(" - ");
	const year = [...middle.matchAll(YEAR)].at(-1)?.[1];
	const venue = middle.replace(/,?\s*\d{4}$/, "").trim();
	return { year, venue: venue && !venue.includes("…") ? venue : undefined };
}

function linkDoi(link: string | undefined): string | undefined {
	const match = link?.match(LINK_DOI);
	return match ? normalizeDoi(match[1].replace(/\/(?:full|abstract|pdf)$/i, "")) : undefined;
}

function toPaper(value: unknown): Paper | undefined {
	const result = (asRecord(value) ?? {}) as ScholarResult;
	const title = cleanText(result.title, 400);
	if (!title) return undefined;
	const link = typeof result.link === "string" && /^https?:\/\//i.test(result.link) ? result.link : undefined;
	const summary = cleanText(result.summary, 400);
	const { venue, year } = parseByline(summary);
	const doi = linkDoi(link);
	const pdfLinks = asArray(result.pdfs).filter((pdf): pdf is string => typeof pdf === "string");
	// `type: "Pdf"` marks a result whose main link is itself the PDF.
	const pdfUrl = pdfLinks[0] ?? (result.type === "Pdf" ? link : undefined);
	return {
		title,
		doi,
		arxiv: normalizeArxivId(link) ?? normalizeArxivId(doi) ?? normalizeArxivId(summary?.match(BYLINE_ARXIV)?.[1]),
		url: link,
		pdfUrl,
		abstract: cleanText(result.snippet, MAX_SNIPPET_CHARS),
		authors: asArray(result.authors)
			.slice(0, MAX_AUTHORS)
			.flatMap(name => cleanText(name, 100) ?? []),
		venue,
		published: year,
		citations: count(result.cited_by),
	};
}

/**
 * Keyword searches only. Scholar has no DOI or arXiv lookup, and its
 * citation hops key on Scholar cluster ids no directive operand carries; a
 * keyword search standing in for either would answer a different question.
 */
function unsupported(query: PaperQuery): string | undefined {
	if (query.doi) return "DOI lookups need a DOI-keyed index";
	if (query.cites || query.refs) return "citation hops need a Scholar cluster id";
	if (!resolveGatewayConfig())
		return "the Bifrost gateway is not configured (BIFROST_MCP_ENDPOINT, BIFROST_MCP_API_KEY)";
	return undefined;
}

/**
 * # Errors
 * {@link SearchProviderError} tagged `papers`, naming Google Scholar, for a
 * gateway failure (carrying its HTTP status, else 502) or a SerpApi error
 * other than "no results"; aborts propagate.
 */
async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	// Scholar filters by year only, so the bounds widen to whole years.
	const params = {
		engine: "google_scholar",
		q: query.text,
		hl: "en",
		num: Math.min(query.limit, MAX_RESULTS),
		as_ylo: query.after ? Number(query.after.slice(0, 4)) : undefined,
		as_yhi: query.before ? Number(dayBefore(query.before).slice(0, 4)) : undefined,
	};
	let reply: unknown;
	try {
		reply = await callGatewayCode(projectionCode(params), { signal: context.signal, fetch: context.fetch });
	} catch (error) {
		if (!(error instanceof GatewayError)) throw error;
		const detail = error.body?.replace(/\s+/g, " ").trim().slice(0, 200);
		throw new SearchProviderError(
			"papers",
			`${LABEL}: ${error.message}${detail ? `: ${detail}` : ""}`,
			error.status ?? 502,
		);
	}
	const record = asRecord(reply);
	if (!record) throw new SearchProviderError("papers", `${LABEL} returned no structured result`, 502);
	if (typeof record.error === "string" && record.error) {
		if (NO_RESULTS.test(record.error)) return [];
		throw new SearchProviderError("papers", `${LABEL}: SerpApi error: ${record.error.slice(0, 200)}`, 502);
	}
	return asArray(record.results).flatMap(result => toPaper(result) ?? []);
}

export const googleScholarSource: PaperSource = {
	id: "scholar",
	label: LABEL,
	unsupported,
	search,
};
