/**
 * Deep Research Types
 *
 * Deep research is deliberately *not* a `web_search` variant: a run takes
 * minutes rather than seconds, some engines are asynchronous (submit, poll,
 * fetch), and the answer is a cited report rather than a ranked source list.
 */

import type { SearchSource } from "../search/types";

export const RESEARCH_PROVIDER_OPTIONS = [
	{
		value: "auto",
		label: "Auto",
		description: "Uses the first available research engine, subscription-backed engines before metered ones",
	},
	{
		value: "perplexity",
		label: "Perplexity",
		description: "Multi-source research with numbered citations (~15s, subscription-backed)",
	},
	{
		value: "opera",
		label: "Opera Neon",
		description: "Opera Neon research: grounded chat at quick, minute tier at standard, full ODRA at deep",
	},
	{
		value: "gemini",
		label: "Gemini Deep Research",
		description: "Google's Deep Research agent on the Interactions API (asynchronous, cited, 2-10 min)",
	},
	{
		value: "parallel",
		label: "Parallel",
		description: "Analyst-grade cited report via Parallel deep research (30s-15 min, metered, asynchronous)",
	},
	{
		value: "firecrawl",
		label: "Firecrawl",
		description: "Autonomous browsing agent that follows links and extracts findings (1-5 min, asynchronous)",
	},
	{
		value: "raycast",
		label: "Raycast",
		description: "Grounded chat through Raycast; any model grounds once the gateway forwards web_search",
	},
	{
		value: "xai",
		label: "xAI (Grok)",
		description: "Multi-step research across the web and X with high reasoning effort",
	},
	{
		value: "jina",
		label: "Jina",
		description: "Reads every search hit and returns the best passage from each — raw material, no synthesis",
	},
	{
		value: "brave",
		label: "Brave Answers",
		description:
			"Iterative Brave Search research synthesized into one answer (needs a Brave Answers plan); explicit selection only",
	},
] as const;

export type ResearchProviderPreference = (typeof RESEARCH_PROVIDER_OPTIONS)[number]["value"];
export type ResearchProviderId = Exclude<ResearchProviderPreference, "auto">;

export const RESEARCH_PROVIDER_PREFERENCES = RESEARCH_PROVIDER_OPTIONS.map(option => option.value) as [
	ResearchProviderPreference,
	...ResearchProviderPreference[],
];

/** Engines that run only when named: auto never spends them. */
const EXPLICIT_RESEARCH_PROVIDERS: Partial<Record<ResearchProviderId, true>> = { brave: true };

const RESEARCH_PROVIDER_IDS = RESEARCH_PROVIDER_PREFERENCES.filter(
	(value): value is ResearchProviderId => value !== "auto",
);

/** Chain order for `auto`: cheapest engine that still produces a cited report first. */
export const RESEARCH_PROVIDER_ORDER = RESEARCH_PROVIDER_IDS.filter(id => !EXPLICIT_RESEARCH_PROVIDERS[id]);

export function isResearchProviderId(value: string): value is ResearchProviderId {
	return (RESEARCH_PROVIDER_IDS as readonly string[]).includes(value);
}

export function isResearchProviderPreference(value: string): value is ResearchProviderPreference {
	return value === "auto" || isResearchProviderId(value);
}

export function getResearchProviderLabel(id: ResearchProviderId): string {
	return RESEARCH_PROVIDER_OPTIONS.find(option => option.value === id)?.label ?? id;
}

/** Requested thoroughness. Each engine maps this onto its own dial. */
export type ResearchDepth = "quick" | "standard" | "deep";

export const RESEARCH_DEPTHS = ["quick", "standard", "deep"] as const;

/**
 * A finished or still-running report.
 *
 * `status: "pending"` is a success, not a failure: an asynchronous engine kept
 * working past the caller's budget and `runId` resumes it. Discarding the run
 * would throw away work that has already been paid for.
 */
export interface ResearchReport {
	provider: ResearchProviderId;
	status: "complete" | "pending";
	/** Markdown report. Empty while a run is still pending. */
	report: string;
	sources: SearchSource[];
	/** Handle for resuming an asynchronous run. */
	runId?: string;
	/** Human-visitable progress/result page, when the engine publishes one. */
	resultUrl?: string;
	model?: string;
	elapsedMs: number;
}

export class ResearchProviderError extends Error {
	constructor(
		readonly provider: ResearchProviderId,
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "ResearchProviderError";
	}
}

/** Deep research runs for minutes; the ceiling is its own, not the search one. */
export const DEFAULT_RESEARCH_TIMEOUT_SECONDS = 300;
export const MAX_RESEARCH_TIMEOUT_SECONDS = 1_800;

/** Per-HTTP-call ceiling. Synchronous engines block for the whole run. */
export const RESEARCH_CALL_TIMEOUT_MS = 300_000;

/** Poll cadence for asynchronous engines: quick first look, then settle down. */
export const RESEARCH_POLL_INTERVALS_MS = [5_000, 10_000, 15_000] as const;
