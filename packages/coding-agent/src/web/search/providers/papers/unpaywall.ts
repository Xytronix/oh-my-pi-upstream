/**
 * Unpaywall enrichment: fills the open-access copy of merged works that carry
 * a DOI but no PDF link.
 *
 * Fork-only feature, not part of the keyless upstream extraction: Unpaywall
 * identifies callers by email, so enrichment runs only when `papers.email`
 * is configured. Best-effort: a failed lookup leaves its entry untouched and
 * never fails the search.
 * Docs: https://unpaywall.org/products/api
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { withHardTimeout } from "../utils";
import { getJson, userAgent } from "./http";
import type { MergedPaper } from "./merge";

const API_URL = "https://api.unpaywall.org/v2";
const DEFAULT_MAX_LOOKUPS = 10;
/** Per-lookup cap; Unpaywall answers DOI lookups in well under a second. */
const LOOKUP_TIMEOUT_MS = 5_000;

interface OaLocation {
	url_for_pdf?: string | null;
	url_for_landing_page?: string | null;
}

interface UnpaywallRecord {
	is_oa?: boolean | null;
	best_oa_location?: OaLocation | null;
}

export interface UnpaywallOptions {
	fetch: FetchImpl;
	signal?: AbortSignal;
	/** Contact address Unpaywall requires on every call. */
	email: string;
	/** Lookups per batch, taken in entry order; default 10. */
	maxLookups?: number;
}

/** Best open-access URL Unpaywall knows for `doi`; `undefined` for closed, unknown or failed lookups. */
async function lookup(doi: string, options: UnpaywallOptions): Promise<string | undefined> {
	const path = doi.toLowerCase().split("/").map(encodeURIComponent).join("/");
	const url = `${API_URL}/${path}?email=${encodeURIComponent(options.email)}`;
	const context = { fetch: options.fetch, signal: withHardTimeout(options.signal, LOOKUP_TIMEOUT_MS) };
	const record = await getJson<UnpaywallRecord>("Unpaywall", url, context, { "User-Agent": userAgent(options.email) });
	const location = record?.is_oa ? record.best_oa_location : undefined;
	return location?.url_for_pdf || location?.url_for_landing_page || undefined;
}

/**
 * Set `pdfUrl` on entries with a DOI and no PDF link from Unpaywall's best
 * open-access location, looking up at most `maxLookups` entries in parallel.
 * Never rejects; resolves to the number of entries enriched.
 */
export async function enrichWithUnpaywall(entries: MergedPaper[], options: UnpaywallOptions): Promise<number> {
	const pending = entries
		.filter(entry => entry.paper.doi && !entry.paper.pdfUrl)
		.slice(0, options.maxLookups ?? DEFAULT_MAX_LOOKUPS);
	const outcomes = await Promise.allSettled(
		pending.map(async entry => {
			const pdfUrl = await lookup(entry.paper.doi!, options);
			if (!pdfUrl || entry.paper.pdfUrl) return false;
			entry.paper.pdfUrl = pdfUrl;
			return true;
		}),
	);
	return outcomes.filter(outcome => outcome.status === "fulfilled" && outcome.value).length;
}
