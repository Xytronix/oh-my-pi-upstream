/**
 * Academic papers search provider.
 *
 * Fans one query out to the scholarly indexes in parallel (OpenAlex,
 * Semantic Scholar, Europe PMC, Crossref, Google Scholar via the Bifrost
 * gateway, and CORE by default), merges the answers into
 * one record per work (DOI, arXiv id, or normalized title + year), and ranks
 * by how many indexes agree. Each index failing, timing out, or not
 * supporting the query shape becomes a note in the answer, never a failed
 * call, unless every index fails.
 *
 * Query directives on top of the shared syntax (`after:`/`before:`, quoted
 * phrases): `doi:<doi>` looks one work up; `cites:<id>` lists works citing it
 * and `refs:<id>` the works it references, where `<id>` is a DOI, arXiv id, or
 * OpenAlex work id (`W123`).
 *
 * Results link the DOI (or arXiv abstract) page, which `read` resolves to the
 * work's metadata; snippets carry the index provenance, citation count, venue,
 * open-access PDF link, and abstract. Full text stays with `read`.
 *
 * Configuration: `papers.sources` / `PAPERS_SOURCES`, `papers.email` /
 * `PAPERS_EMAIL`, optional `openalex` (`OPENALEX_API_KEY`),
 * `semantic-scholar` (`SEMANTIC_SCHOLAR_API_KEY`) and `core`
 * (`CORE_API_KEY`) credentials; Google Scholar rides the Bifrost gateway.
 */
import { type AuthStorage, getEnvApiKey } from "@oh-my-pi/pi-ai";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { Setting } from "../../../../config/registry";
import { isSettingsInitialized, settings } from "../../../../config/settings";
import { cfgPapersEmail, cfgPapersSources } from "../../../settings";
import { formatQuery, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../../query";
import { SearchProviderError, type SearchResponse, type SearchSource } from "../../types";
import { clampNumResults, dateToAgeSeconds, recencyAfterDate } from "../../utils";
import type { SearchParams } from "../base";
import { SearchProvider } from "../base";
import { type FanOutDeadlines, fanOutWithDeadlines, withHardTimeout } from "../utils";
import { coreSource } from "./core";
import { crossrefSource } from "./crossref";
import { europePmcSource } from "./europepmc";
import { type MergedPaper, mergePapers } from "./merge";
import { openAlexSource } from "./openalex";
import { googleScholarSource } from "./scholar";
import { semanticScholarSource } from "./semantic";
import { enrichWithUnpaywall } from "./unpaywall";
import {
	normalizeDoi,
	PAPER_SOURCE_IDS,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type PaperSourceId,
	parseWorkRef,
} from "./types";

const SOURCES: Record<PaperSourceId, PaperSource> = {
	openalex: openAlexSource,
	semantic: semanticScholarSource,
	europepmc: europePmcSource,
	crossref: crossrefSource,
	scholar: googleScholarSource,
	core: coreSource,
};

const DEFAULT_NUM_RESULTS = 12;
const MAX_NUM_RESULTS = 40;
const MAX_SNIPPET_ABSTRACT_CHARS = 600;
const MAX_LISTED_AUTHORS = 3;

/**
 * Soft deadline: past it the fan-out returns once one index has answered.
 * OpenAlex and Semantic Scholar answer in 0.1-1s and Crossref in 1-2.5s
 * (measured 2026-12); uncached Europe PMC searches take 20-40s, so it is bonus
 * coverage past this point and this value is the usual latency floor.
 */
const SOFT_DEADLINE_MS = 4_000;
/**
 * Soft deadline for `doi:` lookups: point queries that OpenAlex and Crossref
 * resolve in well under a second, so a slow index never sets their latency.
 */
const LOOKUP_SOFT_DEADLINE_MS = 1_500;
/** Unpaywall enrichment budget after the fan-out; best-effort and inside the overall hard deadline. */
const UNPAYWALL_BUDGET_MS = 2_000;

/** Hard deadline: the fan-out returns whatever it has. */
const HARD_DEADLINE_MS = 30_000;

/**
 * Repeat queries within a session (retries, reformulations) skip the network
 * and the daily index budgets. Answers missing a slow index are cached too:
 * Europe PMC routinely misses the soft deadline, and re-asking would only
 * spend the other indexes' budgets on the same result.
 */
const CACHE_MAX_ENTRIES = 64;
const CACHE_TTL_MS = 15 * 60_000;
const cache = new LRUCache<string, SearchResponse>({ max: CACHE_MAX_ENTRIES, ttl: CACHE_TTL_MS });

/** Indexes match plain terms and quoted phrases; operators would be searched literally. */
const PAPERS_QUERY_SYNTAX: QuerySyntax = { phrases: true };

const DIRECTIVE = /^(doi|cites|refs):(.+)$/i;

/** Overrides for direct callers and tests; production reads settings. */
export interface PapersSearchOptions {
	sources?: readonly PaperSourceId[];
	email?: string;
	deadlines?: Partial<FanOutDeadlines>;
}

function settingValue(handle: Setting<string | undefined>): string | undefined {
	const value = isSettingsInitialized() ? handle.get(settings) : handle.envValue();
	return value?.trim() || undefined;
}

/**
 * Indexes named by `papers.sources`, in the given (ranking-priority) order;
 * all of them when unset.
 *
 * @throws {SearchProviderError} 400 naming an unknown index.
 */
export function configuredSources(value = settingValue(cfgPapersSources)): PaperSourceId[] {
	if (!value) return [...PAPER_SOURCE_IDS];
	const ids = [
		...new Set(
			value
				.split(",")
				.map(id => id.trim().toLowerCase())
				.filter(Boolean),
		),
	];
	for (const id of ids) {
		if (!(PAPER_SOURCE_IDS as readonly string[]).includes(id)) {
			throw new SearchProviderError(
				"papers",
				`Unknown papers source "${id}" in papers.sources (known: ${PAPER_SOURCE_IDS.join(", ")})`,
				400,
			);
		}
	}
	return ids as PaperSourceId[];
}

function directiveError(message: string): SearchProviderError {
	return new SearchProviderError("papers", message, 400);
}

/**
 * Split a parsed query into the keyword text and the paper directives.
 *
 * @throws {SearchProviderError} 400 for a malformed directive operand, or a
 *   query with neither keywords nor a `doi:`/`cites:`/`refs:` directive.
 */
export function buildPaperQuery(parsed: StructuredQuery, recency: SearchParams["recency"], limit: number): PaperQuery {
	const query: PaperQuery = { text: "", limit, after: parsed.after, before: parsed.before };
	if (!query.after && !query.before && recency) query.after = recencyAfterDate(recency);
	const terms = [];
	for (const term of parsed.terms) {
		const directive = !term.phrase && !term.negated ? term.text.match(DIRECTIVE) : null;
		if (!directive) {
			terms.push(term);
			continue;
		}
		const [, name, operand] = directive;
		if (name.toLowerCase() === "doi") {
			query.doi = normalizeDoi(operand);
			if (!query.doi) throw directiveError(`doi: needs a DOI such as 10.1145/3366423.3380306, got "${operand}"`);
			continue;
		}
		const ref = parseWorkRef(operand);
		if (!ref) {
			throw directiveError(`${name}: needs a DOI, arXiv id, or OpenAlex work id (W123), got "${operand}"`);
		}
		if (name.toLowerCase() === "cites") query.cites = ref;
		else query.refs = ref;
	}
	if (query.cites && query.refs) throw directiveError("Use either cites: or refs:, not both");
	// `intitle:`/`intext:` values are keywords to an index matching title and abstract together.
	const scoped = [...parsed.inTitle, ...parsed.inText].map(text => ({ text }));
	query.text = formatQuery({ ...parsed, raw: "", terms: [...terms, ...scoped] }, PAPERS_QUERY_SYNTAX);
	if (!query.text && !query.doi && !query.cites && !query.refs) {
		throw directiveError("Paper search needs keywords or a doi:, cites:, or refs: directive");
	}
	return query;
}

function toSource({ paper, sources }: MergedPaper): SearchSource | undefined {
	// Canonical link: DOI page, then arXiv abstract, then the index's landing page.
	// An arXiv-minted DOI (10.48550/arxiv.*) only redirects to the arXiv abstract
	// page, so link there directly: the redirect is certain, and `site:arxiv.org`
	// scoping keeps the paper instead of filtering out every DOI link.
	const mintedArxiv = paper.doi?.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
	const url = mintedArxiv
		? `https://arxiv.org/abs/${mintedArxiv}`
		: paper.doi
			? `https://doi.org/${paper.doi}`
			: paper.arxiv
				? `https://arxiv.org/abs/${paper.arxiv}`
				: paper.url;
	if (!url) return undefined;
	const meta = [
		sources.map(id => SOURCES[id].label).join(" + "),
		paper.citations !== undefined ? `${paper.citations} citations` : undefined,
		paper.venue,
		paper.arxiv && paper.doi ? `arXiv:${paper.arxiv}` : undefined,
		paper.pdfUrl ? `PDF: ${paper.pdfUrl}` : undefined,
	].filter(Boolean);
	const abstract =
		paper.abstract && paper.abstract.length > MAX_SNIPPET_ABSTRACT_CHARS
			? `${paper.abstract.slice(0, MAX_SNIPPET_ABSTRACT_CHARS - 1)}…`
			: paper.abstract;
	const authors =
		paper.authors.length > MAX_LISTED_AUTHORS
			? `${paper.authors.slice(0, MAX_LISTED_AUTHORS).join(", ")} et al.`
			: paper.authors.join(", ");
	return {
		title: paper.title,
		url,
		snippet: [meta.join(" · "), abstract].filter(Boolean).join("\n"),
		publishedDate: paper.published,
		ageSeconds: dateToAgeSeconds(paper.published),
		author: authors || undefined,
	};
}

/**
 * Search the configured scholarly indexes and merge their answers.
 *
 * # Errors
 * {@link SearchProviderError} 400 for an unusable query or configuration,
 * 503 when no index answered (every one failed, timed out, or was skipped).
 */
export async function searchPapers(params: SearchParams, options: PapersSearchOptions = {}): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const query = buildPaperQuery(parsed, params.recency, numResults);
	const sourceIds = options.sources ?? configuredSources();
	const email = options.email ?? settingValue(cfgPapersEmail);

	const key = JSON.stringify([sourceIds, email ?? "", { ...query, text: query.text.toLowerCase() }]);
	const cached = cache.get(key);
	if (cached) return { ...cached, answer: `${cached.answer} (cached)` };

	const notes: string[] = [];
	const runnable: PaperSource[] = [];
	for (const id of sourceIds) {
		const source = SOURCES[id];
		const reason = source.unsupported(query);
		if (reason) notes.push(`${source.label} skipped: ${reason}`);
		else runnable.push(source);
	}
	if (runnable.length === 0) {
		throw new SearchProviderError("papers", `No configured index supports this query (${notes.join("; ")})`, 400);
	}

	const fetchImpl = params.fetch ?? fetch;
	const elapsed: number[] = [];
	const hardSignal = withHardTimeout(params.signal, params.timeoutMs);
	const started = performance.now();
	const { results, failures } = await fanOutWithDeadlines(
		runnable.map((source, index) => async (signal: AbortSignal) => {
			const apiKey = source.keyProvider
				? await params.authStorage.getApiKey(source.keyProvider, params.sessionId)
				: undefined;
			const papers = await source.search(query, { fetch: fetchImpl, signal, email, apiKey });
			elapsed[index] = performance.now() - started;
			return papers;
		}),
		hardSignal,
		{
			softMs: options.deadlines?.softMs ?? (query.doi ? LOOKUP_SOFT_DEADLINE_MS : SOFT_DEADLINE_MS),
			hardMs: options.deadlines?.hardMs ?? HARD_DEADLINE_MS,
		},
	);
	const waited = performance.now() - started;

	const failed = new Map(failures.map(({ index, error }) => [index, error]));
	const answered: { source: PaperSourceId; papers: Paper[] }[] = [];
	const coverage = runnable.map((source, index) => {
		const papers = results[index];
		if (papers) {
			answered.push({ source: source.id, papers });
			return `${source.label} ${papers.length} (${(elapsed[index] / 1000).toFixed(1)}s)`;
		}
		const error = failed.get(index);
		if (!failed.has(index)) return `${source.label} timed out after ${(waited / 1000).toFixed(1)}s`;
		return `${source.label} failed: ${error instanceof Error ? error.message : String(error)}`;
	});
	const answer = `Indexes: ${[...coverage, ...notes].join("; ")}.`;
	if (answered.length === 0) {
		throw new SearchProviderError("papers", `No paper index answered. ${answer}`, 503);
	}

	const merged = mergePapers(answered);
	if (email) {
		await enrichWithUnpaywall(merged.slice(0, numResults), {
			fetch: fetchImpl,
			signal: withHardTimeout(hardSignal, UNPAYWALL_BUDGET_MS),
			email,
			maxLookups: numResults,
		});
	}
	const sources = merged.flatMap(entry => toSource(entry) ?? []).slice(0, numResults);
	const response: SearchResponse = { provider: "papers", sources, answer };
	cache.set(key, response);
	return response;
}

/** Drop cached searches — test seam. */
export function clearPapersCache(): void {
	cache.clear();
}

/**
 * Scholarly literature across OpenAlex, Semantic Scholar, Europe PMC,
 * Crossref, Google Scholar and CORE. Explicit-only: general web queries must
 * never silently resolve to an academic-only corpus.
 */
export class PapersProvider extends SearchProvider {
	readonly id = "papers";
	readonly label = "Academic Papers";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	/** Keyless unless every configured index runs on a credential the user holds. */
	override isKeyless(authStorage: AuthStorage): boolean {
		return configuredSources().some(id => {
			const keyProvider = SOURCES[id].keyProvider;
			return !keyProvider || (authStorage.keys.source(keyProvider) === undefined && !getEnvApiKey(keyProvider));
		});
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchPapers(params);
	}
}
