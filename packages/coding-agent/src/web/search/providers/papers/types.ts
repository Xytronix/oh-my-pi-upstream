/**
 * Shared shapes for the academic `papers` provider: the normalized paper
 * record every index adapter produces, the parsed query they consume, and the
 * identifier helpers the merge keys on.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai";

/** Indexes the provider can fan out to, in default ranking-tiebreak order. */
export const PAPER_SOURCE_IDS = ["openalex", "semantic", "europepmc", "crossref", "scholar", "core"] as const;
export type PaperSourceId = (typeof PAPER_SOURCE_IDS)[number];

/** One paper as an index reports it, normalized across indexes. */
export interface Paper {
	title: string;
	/** Lower-cased bare DOI (`10.x/y`). */
	doi?: string;
	/** arXiv identifier without version suffix (`2005.11401`). */
	arxiv?: string;
	/** Landing page, used only when the paper has neither DOI nor arXiv id. */
	url?: string;
	/** Open-access PDF location, when the index knows one. */
	pdfUrl?: string;
	abstract?: string;
	authors: string[];
	venue?: string;
	/** `YYYY-MM-DD`, or `YYYY` when the index only has the year. */
	published?: string;
	citations?: number;
}

/**
 * A work named by a `cites:`/`refs:` directive: a DOI, an OpenAlex work id
 * (`W123`), or an arXiv id. Indexes that cannot resolve the given form skip.
 */
export interface WorkRef {
	doi?: string;
	openalex?: string;
	arxiv?: string;
}

/** Search request after directive extraction. */
export interface PaperQuery {
	/** Keyword query with quoted phrases kept; empty for pure lookups. */
	text: string;
	/** `doi:` lookup: the single paper with this DOI. */
	doi?: string;
	/** `cites:` hop: works citing this one. */
	cites?: WorkRef;
	/** `refs:` hop: works this one references. */
	refs?: WorkRef;
	/** Inclusive lower publication-date bound, `YYYY-MM-DD`. */
	after?: string;
	/** Exclusive upper publication-date bound, `YYYY-MM-DD`. */
	before?: string;
	limit: number;
}

/** Per-request transport and identity an adapter needs. */
export interface SourceContext {
	fetch: FetchImpl;
	signal: AbortSignal;
	/** Contact address for polite pools (Crossref, OpenAlex). */
	email?: string;
	/** Credential for indexes that take one; absent means the keyless tier. */
	apiKey?: string;
}

/** One scholarly index. */
export interface PaperSource {
	id: PaperSourceId;
	label: string;
	/** AuthStorage provider id whose key this index accepts (`OPENALEX_API_KEY`, …). */
	keyProvider?: string;
	/** Why the index cannot answer this query shape, or `undefined` when it can. */
	unsupported(query: PaperQuery): string | undefined;
	search(query: PaperQuery, context: SourceContext): Promise<Paper[]>;
}

const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/;
const ARXIV_PATTERN = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})$/i;
const ARXIV_DOI_PREFIX = "10.48550/arxiv.";

/** Bare lower-cased DOI from a DOI, `doi:` form, or doi.org URL; `undefined` for anything else. */
export function normalizeDoi(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const doi = value
		.trim()
		.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
		.replace(/^doi:/i, "")
		.toLowerCase();
	return DOI_PATTERN.test(doi) ? doi : undefined;
}

/** arXiv id without version from an id, `arXiv:` form, arXiv DOI, or abs/pdf URL. */
export function normalizeArxivId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	let id = value.trim();
	const url = id.match(/arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?(?:[?#].*)?$/i);
	if (url) id = url[1];
	else if (id.toLowerCase().startsWith(ARXIV_DOI_PREFIX)) id = id.slice(ARXIV_DOI_PREFIX.length);
	id = id.replace(/^arxiv:/i, "").replace(/v\d+$/i, "");
	return ARXIV_PATTERN.test(id) ? id.toLowerCase() : undefined;
}

/** The DOI arXiv mints for a preprint, which OpenAlex and Crossref index it under. */
export function arxivDoi(id: string): string {
	return `${ARXIV_DOI_PREFIX}${id}`;
}

/** Parse a `cites:`/`refs:` operand; `undefined` when it names no known identifier form. */
export function parseWorkRef(value: string): WorkRef | undefined {
	const openalex = value.match(/^(?:https?:\/\/openalex\.org\/)?(W\d+)$/i);
	if (openalex) return { openalex: openalex[1].toUpperCase() };
	const arxiv = /^arxiv:/i.test(value) || /arxiv\.org\//i.test(value) ? normalizeArxivId(value) : undefined;
	if (arxiv) return { arxiv };
	const doi = normalizeDoi(value);
	if (doi) {
		const fromDoi = normalizeArxivId(doi);
		return fromDoi ? { doi, arxiv: fromDoi } : { doi };
	}
	const bareArxiv = normalizeArxivId(value);
	return bareArxiv ? { arxiv: bareArxiv } : undefined;
}

/** DOI to query a DOI-keyed index with: the work's own, or the arXiv-minted one. */
export function refDoi(ref: WorkRef): string | undefined {
	return ref.doi ?? (ref.arxiv ? arxivDoi(ref.arxiv) : undefined);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * Plain text from an index field: JATS/HTML tags dropped, common entities
 * decoded, whitespace collapsed, capped at `max` characters. A tag opens only
 * on `<` followed by an optional `/` and a letter, with attributes written as
 * quoted `name="value"` pairs, so mathematical text like `p<0.05` or
 * `k<n and n>1000` survives; entities decode after the strip, so escaped
 * `&lt;` never reaches it.
 */
export function cleanText(value: unknown, max = 1_000): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value
		.replace(/<\/?[A-Za-z][\w:.-]*(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/g, " ")
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
			if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? entity;
			const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
			return Number.isInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
		})
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return undefined;
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Non-negative integer count, or `undefined`. */
export function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** The day before an ISO date: turns an exclusive `before:` bound into an inclusive one. */
export function dayBefore(date: string): string {
	return new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
}
