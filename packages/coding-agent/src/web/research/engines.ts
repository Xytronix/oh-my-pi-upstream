/**
 * Deep Research Engines
 *
 * Most engines run behind the Bifrost MCP gateway, so they share one
 * credential and one transport (`../gateway/bifrost-mcp`). An engine is a
 * {@link ResearchEngine}: `start` submits the topic, and asynchronous engines
 * additionally implement `poll` so a run that outlives the caller's budget can
 * be resumed instead of discarded.
 *
 * Verified engine wire shapes (live, 2026-09):
 *   Perplexity  perplexity_research     -> { answer, web_results: [{ name, snippet, url }] }
 *   Parallel    createdeepresearch      -> { run_id: "trun_…", platform_url, status: "queued" }
 *               getstatus               -> { status: "completed", is_active: false }
 *               getresultmarkdown       -> "# Task Run Results … ## Output … ## References …"
 *   Firecrawl   firecrawl_agent         -> { id, success: true, threadId }
 *               firecrawl_agent_status  -> { status: "processing" | "completed", data?, message? }
 *   Jina        search_web_deep         -> "title: …\nurl: …\nsnippet: …\nengine: …" blocks (text, not JSON)
 *   xAI         xai_deep_research       -> prose, or { summary, citations }
 *   Brave       brave_answers           -> markdown answer (research mode; citations are stream-only)
 *
 * Opera is the exception: its research offers ride Opera Neon's composer API,
 * exposed as ordinary chat models (`Opera/deep-research`) by the opera-shim
 * behind the same gateway. It is therefore a chat completion against the
 * user's configured gateway provider rather than an MCP tool call — the
 * `OperaNeon` MCP tool is CDP-driven and needs a live Neon browser on the host.
 */

import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { $env } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { DecisionEntryContext } from "../../decision";
import { evidenceDigestId, rerankEvidence } from "../../decision/rerank";
import {
	asArray,
	asRecord,
	callGatewayTool,
	GatewayError,
	type GatewayToolCall,
	gatewayText,
	httpUrl,
	nonEmpty,
	pushUnique,
} from "../gateway/bifrost-mcp";
import { gatewayChatProviderId, postGatewayChat, resolveGatewayChatRoute } from "../gateway/chat";
import { OPERA_GROUNDED_MODEL } from "../search/providers/opera";
import { parseGatewayHttpError } from "../search/providers/brave";
import type { SearchSource } from "../search/types";
import { withHardTimeout } from "../search/providers/utils";
import { RESEARCH_CALL_TIMEOUT_MS, type ResearchDepth, type ResearchProviderId, ResearchProviderError } from "./types";

const MAX_REPORT_CHARS = 120_000;
const MAX_SOURCES = 60;

export interface ResearchRequest {
	topic: string;
	depth: ResearchDepth;
	/** Whole-run budget as an epoch timestamp; polling stops before crossing it. */
	deadline: number;
	signal?: AbortSignal;
	fetch?: FetchImpl;
	/** Resolves the gateway provider that hosts Opera's research models. */
	modelRegistry?: ModelRegistry;
	onProgress?: (update: { status: string; runId?: string }) => void;
}

/** A finished run, or a handle for one still in flight. */
export type RunState =
	| { done: true; report: string; sources: SearchSource[]; model?: string }
	| { done: false; runId: string; resultUrl?: string };

export interface ResearchEngine {
	readonly id: ResearchProviderId;
	/** True when `poll` must be driven to obtain a report. */
	readonly async: boolean;
	start(request: ResearchRequest): Promise<RunState>;
	poll?(request: ResearchRequest, runId: string): Promise<RunState>;
}

/**
 * Run one gateway tool for a research engine.
 *
 * Errors arrive in three shapes, and all three must become failures: an HTTP
 * error, a sandbox runtime error (HTTP 200, no return value) and — the subtle
 * one — a *successful* return value whose payload is an upstream error report
 * (`{error, status: 400}`, `xAI API error 402: …`).
 */
async function call(
	provider: ResearchProviderId,
	toolCall: GatewayToolCall,
	request: ResearchRequest,
): Promise<unknown> {
	const remaining = request.deadline - Date.now();
	if (remaining <= 0) {
		throw new ResearchProviderError(provider, `${provider}: research budget exhausted before the call was made`);
	}
	let value: unknown;
	try {
		value = await callGatewayTool(toolCall, {
			signal: request.signal,
			timeoutMs: Math.min(remaining, RESEARCH_CALL_TIMEOUT_MS),
			fetch: request.fetch,
		});
	} catch (error) {
		if (!(error instanceof GatewayError)) throw error;
		throw new ResearchProviderError(provider, `${provider}: ${error.message}`, error.status);
	}
	assertUpstreamOk(provider, value);
	return value;
}

/** Upstream error payloads that the gateway reports as a successful result. */
function assertUpstreamOk(provider: ResearchProviderId, value: unknown): void {
	if (typeof value === "string") {
		const apiError = /^xAI API error (\d{3}):\s*(.*)$/s.exec(value.trim());
		if (apiError) {
			const status = Number(apiError[1]);
			const detail = status === 402 ? "credits exhausted" : (gatewayText(apiError[2], 200) ?? "upstream error");
			throw new ResearchProviderError(provider, `${provider}: ${status} ${detail}`, status);
		}
		if (/^could not connect to chrome/i.test(value.trim())) {
			throw new ResearchProviderError(provider, `${provider}: browser is not reachable`, 503);
		}
		return;
	}
	const record = asRecord(value);
	if (!record) return;
	// `status` is numeric only on error payloads; run status is a string ("completed").
	let status = typeof record.status === "number" ? record.status : undefined;
	let error = typeof record.error === "string" ? record.error : undefined;
	// MCP servers that relay an HTTP failure spell it `"<status> <reason>\n<JSON body>"` (Brave_Search).
	if (error && /^\d{3}\b/.test(error.trim())) {
		const relayed = parseGatewayHttpError(error);
		status ??= relayed.status;
		error = `${relayed.status} ${relayed.detail}`;
	}
	if (error || (status !== undefined && status >= 400)) {
		const detail = gatewayText(record.detail ?? record.message, 300);
		const summary = [error ?? `upstream error ${status}`, detail].filter(Boolean).join(" — ");
		throw new ResearchProviderError(provider, `${provider}: ${summary}`, status);
	}
	if (record.success === false) {
		const detail = gatewayText(record.error ?? record.message, 300) ?? "request rejected";
		throw new ResearchProviderError(provider, `${provider}: ${detail}`);
	}
}

function clampReport(text: string): string {
	const trimmed = text.trim();
	return trimmed.length <= MAX_REPORT_CHARS ? trimmed : `${trimmed.slice(0, MAX_REPORT_CHARS - 1)}…`;
}

/**
 * Collect the URLs a report cites. Engines annotate citations inconsistently
 * (markdown links, a `## References` list, bare URLs in prose), so every form
 * is harvested in first-seen order and deduplicated.
 */
function harvestSources(markdown: string, limit = MAX_SOURCES): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();

	const linked = /\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
	for (const match of markdown.matchAll(linked)) {
		const url = httpUrl(match[2]);
		const title = gatewayText(match[1], 200);
		if (url && title) pushUnique(sources, seen, { title, url });
		if (sources.length >= limit) return sources;
	}

	const bare = /https?:\/\/[^\s<>"')\]]+/g;
	for (const match of markdown.matchAll(bare)) {
		const url = httpUrl(match[0].replace(/[.,;:*]+$/, ""));
		if (!url) continue;
		pushUnique(sources, seen, { title: new URL(url).hostname, url });
		if (sources.length >= limit) return sources;
	}
	return sources;
}

/** Apply the shared non-deleting reranker to discrete research sources. */
export async function rerankResearchSources(
	sources: readonly SearchSource[],
	provider: ResearchProviderId,
	runId: string | undefined,
	query: string,
	entry: DecisionEntryContext,
): Promise<SearchSource[]> {
	const evidence = sources.map(source => ({
		id: evidenceDigestId("research", [provider, runId, source.url, source.snippet]),
		sourceKind: "research",
		sourceId: source.url,
		lineRange: source.snippet
			? { kind: "quoted-text" as const, start: 0, end: Buffer.byteLength(source.snippet) }
			: undefined,
		text: [source.title, source.snippet].filter(Boolean).join("\n"),
	}));
	const ranked = await rerankEvidence(evidence, query, entry);
	const byId = new Map(evidence.map((item, index) => [item.id, { source: sources[index], text: item.text }]));
	return ranked
		.map(item => {
			const original = byId.get(item.id);
			if (!original) return undefined;
			return item.text.startsWith("[contradicts] ") && !original.text.startsWith("[contradicts] ")
				? { ...original.source, snippet: `[contradicts] ${original.source.snippet ?? original.source.title}` }
				: original.source;
		})
		.filter((source): source is SearchSource => source !== undefined);
}

// --------------------------------------------------------------------------
// Perplexity — synchronous multi-source research with numbered citations
// --------------------------------------------------------------------------

/** `scholar` is added only for `deep`; it slows the run down noticeably. */
function perplexitySources(depth: ResearchDepth): string[] {
	return depth === "deep" ? ["web", "scholar"] : ["web"];
}

/**
 * The account's own locale otherwise decides the report language — an English
 * topic came back in German — so the documented default is sent explicitly.
 */
const PERPLEXITY_LANGUAGE = "en-US";

export function buildPerplexityCall(request: ResearchRequest): GatewayToolCall {
	return {
		server: "Perplexity_Search",
		tool: "perplexity_research",
		args: { query: request.topic, sources: perplexitySources(request.depth), language: PERPLEXITY_LANGUAGE },
	};
}

export function normalizePerplexityRun(value: unknown): RunState {
	const record = asRecord(value);
	const answer = gatewayText(record?.answer, MAX_REPORT_CHARS);
	if (!answer) {
		throw new ResearchProviderError("perplexity", "perplexity: research returned no answer");
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of asArray(record?.web_results)) {
		const item = asRecord(entry);
		const url = httpUrl(item?.url);
		if (!url) continue;
		const title = gatewayText(item?.name, 300) ?? new URL(url).hostname;
		pushUnique(sources, seen, { title, url, snippet: gatewayText(item?.snippet, 500) });
		if (sources.length >= MAX_SOURCES) break;
	}
	return { done: true, report: clampReport(answer), sources };
}

const perplexityEngine: ResearchEngine = {
	id: "perplexity",
	async: false,
	async start(request) {
		return normalizePerplexityRun(await call("perplexity", buildPerplexityCall(request), request));
	},
};

// --------------------------------------------------------------------------
// Parallel — asynchronous analyst-grade report (submit, poll, fetch)
// --------------------------------------------------------------------------

/**
 * Deep Research rejects the cheap task processors outright; the upstream error
 * enumerates `pro`, `ultra` and their `-fast`/multiplier variants.
 */
const PARALLEL_PROCESSOR: Record<ResearchDepth, string> = {
	quick: "pro-fast",
	standard: "pro",
	deep: "ultra",
};

export function buildParallelStartCall(request: ResearchRequest): GatewayToolCall {
	return {
		server: "Parallel_Tasks",
		tool: "createdeepresearch",
		args: { input: request.topic, processor: PARALLEL_PROCESSOR[request.depth] },
	};
}

const PARALLEL_RUN_ID = /\btrun_[A-Za-z0-9]+/;

/** Accept the documented `run_id` and fall back to any `trun_*` handle present. */
function parallelRunId(record: Record<string, unknown> | null, raw: unknown): string | undefined {
	const direct = typeof record?.run_id === "string" ? record.run_id : undefined;
	if (direct) return direct;
	const id = typeof record?.id === "string" ? record.id : undefined;
	if (id) return id;
	return PARALLEL_RUN_ID.exec(JSON.stringify(raw) ?? "")?.[0];
}

export function normalizeParallelStart(value: unknown): RunState {
	const record = asRecord(value);
	const runId = parallelRunId(record, value);
	if (!runId) {
		throw new ResearchProviderError("parallel", "parallel: deep research did not return a run id");
	}
	return { done: false, runId, resultUrl: httpUrl(record?.platform_url) };
}

/** Terminal states other than success; anything else means "still working". */
const PARALLEL_FAILED = /^(failed|cancelled|canceled|error|expired)$/i;

export function parallelStatus(value: unknown): "complete" | "pending" {
	const record = asRecord(value);
	const status = typeof record?.status === "string" ? record.status.trim() : "";
	if (/^(completed|complete|succeeded|success)$/i.test(status)) return "complete";
	if (PARALLEL_FAILED.test(status)) {
		throw new ResearchProviderError("parallel", `parallel: run ${status.toLowerCase()}`);
	}
	return "pending";
}

export function normalizeParallelReport(value: unknown): RunState {
	const markdown = typeof value === "string" ? value : gatewayText(asRecord(value)?.markdown, MAX_REPORT_CHARS);
	if (!markdown?.trim()) {
		throw new ResearchProviderError("parallel", "parallel: completed run returned an empty report");
	}
	return { done: true, report: clampReport(markdown), sources: harvestSources(markdown) };
}

const parallelEngine: ResearchEngine = {
	id: "parallel",
	async: true,
	async start(request) {
		return normalizeParallelStart(await call("parallel", buildParallelStartCall(request), request));
	},
	async poll(request, runId) {
		const status = parallelStatus(
			await call(
				"parallel",
				{ server: "Parallel_Tasks", tool: "getstatus", args: { taskRunOrGroupId: runId } },
				request,
			),
		);
		if (status === "pending") return { done: false, runId };
		return normalizeParallelReport(
			await call(
				"parallel",
				{ server: "Parallel_Tasks", tool: "getresultmarkdown", args: { taskRunOrGroupId: runId } },
				request,
			),
		);
	},
};

// --------------------------------------------------------------------------
// Firecrawl — asynchronous autonomous browsing agent
// --------------------------------------------------------------------------

export function buildFirecrawlStartCall(request: ResearchRequest): GatewayToolCall {
	return { server: "Firecrawl", tool: "firecrawl_agent", args: { prompt: request.topic } };
}

export function normalizeFirecrawlStart(value: unknown): RunState {
	const record = asRecord(value);
	const runId = typeof record?.id === "string" ? record.id : undefined;
	if (!runId) {
		throw new ResearchProviderError("firecrawl", "firecrawl: agent did not return a job id");
	}
	return { done: false, runId };
}

/** The agent's findings arrive as free-form `data`; `message` carries the prose form. */
function firecrawlFindings(record: Record<string, unknown> | null): string | undefined {
	const message = gatewayText(record?.message, MAX_REPORT_CHARS);
	const data = record?.data;
	if (typeof data === "string") return gatewayText(data, MAX_REPORT_CHARS) ?? message;
	if (data !== undefined && data !== null) {
		const rendered = JSON.stringify(data, null, 2);
		if (rendered && rendered !== "{}" && rendered !== "null") {
			return message && !rendered.includes(message) ? `${message}\n\n\`\`\`json\n${rendered}\n\`\`\`` : rendered;
		}
	}
	return message;
}

export function normalizeFirecrawlPoll(value: unknown, runId: string): RunState {
	const record = asRecord(value);
	const status = typeof record?.status === "string" ? record.status.trim().toLowerCase() : "";
	if (status === "failed" || status === "cancelled" || status === "error") {
		const detail = gatewayText(record?.message, 300) ?? status;
		throw new ResearchProviderError("firecrawl", `firecrawl: agent ${detail}`);
	}
	if (status !== "completed" && status !== "complete") return { done: false, runId };
	const findings = firecrawlFindings(record);
	if (!findings) {
		throw new ResearchProviderError("firecrawl", "firecrawl: agent completed without findings");
	}
	return {
		done: true,
		report: clampReport(findings),
		sources: harvestSources(`${findings}\n${JSON.stringify(record?.data ?? "")}`),
		model: typeof record?.model === "string" ? record.model : undefined,
	};
}

const firecrawlEngine: ResearchEngine = {
	id: "firecrawl",
	async: true,
	async start(request) {
		return normalizeFirecrawlStart(await call("firecrawl", buildFirecrawlStartCall(request), request));
	},
	async poll(request, runId) {
		return normalizeFirecrawlPoll(
			await call("firecrawl", { server: "Firecrawl", tool: "firecrawl_agent_status", args: { id: runId } }, request),
			runId,
		);
	},
};

// --------------------------------------------------------------------------
// xAI — synchronous multi-step research across the web and X
// --------------------------------------------------------------------------

const XAI_DEPTH: Record<ResearchDepth, "low" | "medium" | "high"> = {
	quick: "low",
	standard: "medium",
	deep: "high",
};

export function buildXaiCall(request: ResearchRequest): GatewayToolCall {
	return {
		server: "X_Tools",
		tool: "xai_deep_research",
		args: { topic: request.topic, depth: XAI_DEPTH[request.depth] },
	};
}

export function normalizeXaiRun(value: unknown): RunState {
	const record = asRecord(value);
	const body =
		typeof value === "string"
			? gatewayText(value, MAX_REPORT_CHARS)
			: (gatewayText(record?.summary, MAX_REPORT_CHARS) ??
				gatewayText(record?.report, MAX_REPORT_CHARS) ??
				gatewayText(record?.answer, MAX_REPORT_CHARS) ??
				gatewayText(record?.text, MAX_REPORT_CHARS));
	if (!body) {
		throw new ResearchProviderError("xai", "xai: research returned no summary");
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of [...asArray(record?.citations), ...asArray(record?.sources)]) {
		const item = asRecord(entry);
		const url = httpUrl(typeof entry === "string" ? entry : (item?.url ?? item?.link));
		if (!url) continue;
		pushUnique(sources, seen, { title: gatewayText(item?.title, 300) ?? new URL(url).hostname, url });
	}
	for (const source of harvestSources(body, MAX_SOURCES - sources.length)) {
		pushUnique(sources, seen, source);
	}
	return { done: true, report: clampReport(body), sources };
}

const xaiEngine: ResearchEngine = {
	id: "xai",
	async: false,
	async start(request) {
		return normalizeXaiRun(await call("xai", buildXaiCall(request), request));
	},
};

// --------------------------------------------------------------------------
// Jina — search, then read every hit's page for the passages that answer the topic
// --------------------------------------------------------------------------

const JINA_RESULTS: Record<ResearchDepth, number> = { quick: 5, standard: 8, deep: 10 };
/** `read_url` accepts at most five URLs per call; longer hit lists are read in concurrent batches. */
const JINA_READ_BATCH = 5;

export function buildJinaSearchCall(request: ResearchRequest): GatewayToolCall {
	return { server: "Jina_AI", tool: "search_web", args: { query: request.topic, num: JINA_RESULTS[request.depth] } };
}

/** One gateway call reads up to five URLs; `question` makes Jina return only the answering passages. */
export function buildJinaReadCall(request: ResearchRequest, urls: string[]): GatewayToolCall {
	return { server: "Jina_AI", tool: "read_url", args: { url: urls, question: request.topic } };
}

/** `key: value` blocks, one per hit, separated by the next `title:` line. */
function parseJinaBlocks(text: string): Array<Record<string, string>> {
	const blocks: Array<Record<string, string>> = [];
	let current: Record<string, string> | null = null;
	let key: string | null = null;
	for (const line of text.split("\n")) {
		const field = /^([a-z_]+):\s?(.*)$/.exec(line);
		if (field) {
			if (field[1] === "title") {
				current = {};
				blocks.push(current);
			}
			if (current) {
				key = field[1];
				current[key] = field[2];
			}
			continue;
		}
		if (current && key) current[key] = `${current[key]}\n${line}`.trim();
	}
	return blocks;
}

/** Jina quotes values that span lines: `title: "…"`, `snippet: "…"`. */
function unquoteJina(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

function jinaText(value: unknown): string | undefined {
	return typeof value === "string" ? value : gatewayText(asRecord(value)?.content, MAX_REPORT_CHARS);
}

export interface JinaHit {
	title: string;
	url: string;
	snippet?: string;
}

/** Ranked hits from `search_web`; blocks without a usable URL are dropped. */
export function parseJinaHits(value: unknown): JinaHit[] {
	const text = jinaText(value);
	const hits: JinaHit[] = [];
	for (const block of text ? parseJinaBlocks(text) : []) {
		const url = httpUrl(block.url);
		if (!url) continue;
		hits.push({
			title: gatewayText(unquoteJina(block.title), 300) ?? new URL(url).hostname,
			url,
			snippet: gatewayText(unquoteJina(block.snippet), 4_000),
		});
	}
	return hits;
}

/**
 * Passages from `read_url`: one block per URL, each with a `snippets:` list
 * (items lead with `  - `, continuation lines are indented four spaces).
 * A URL Jina could not read has no items and no entry.
 */
export function parseJinaPages(value: unknown): Map<string, string> {
	const pages = new Map<string, string>();
	let url: string | undefined;
	let items: string[] = [];
	let inSnippets = false;
	const finish = (): void => {
		const passage = gatewayText(items.map(item => unquoteJina(item) ?? "").join("\n\n"), 4_000);
		if (url && passage) pages.set(url, passage);
	};
	for (const line of (jinaText(value) ?? "").split("\n")) {
		const page = /^url:\s*(\S+)/.exec(line);
		if (page) {
			finish();
			url = httpUrl(page[1]);
			items = [];
			inSnippets = false;
		} else if (line.startsWith("snippets:")) {
			inSnippets = true;
		} else if (/^[a-z_]+:/.test(line)) {
			inSnippets = false;
		} else if (inSnippets && line.startsWith("  - ")) {
			items.push(line.slice(4));
		} else if (inSnippets && line.startsWith("    ") && items.length > 0) {
			items[items.length - 1] += `\n${line.slice(4)}`;
		}
	}
	finish();
	return pages;
}

/**
 * Hits paired with their read passages. Deep keeps only hits whose page was
 * read; quick and standard fall back to the search snippet.
 */
export function normalizeJinaRun(hits: JinaHit[], pages: Map<string, string>, depth: ResearchDepth): RunState {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const sections: string[] = [];
	for (const hit of hits) {
		const passage = pages.get(hit.url) ?? (depth === "deep" ? undefined : hit.snippet);
		if (!passage && depth === "deep") continue;
		pushUnique(sources, seen, { title: hit.title, url: hit.url, snippet: passage });
		sections.push([`### ${hit.title}`, hit.url, "", passage ?? "_no readable passage_"].join("\n"));
		if (sources.length >= MAX_SOURCES) break;
	}
	if (sections.length === 0) {
		throw new ResearchProviderError("jina", "jina: deep search returned no readable pages");
	}
	// Jina reads pages but does not synthesize; the passages are the report.
	return { done: true, report: clampReport(sections.join("\n\n")), sources };
}

const jinaEngine: ResearchEngine = {
	id: "jina",
	async: false,
	async start(request) {
		const hits = parseJinaHits(await call("jina", buildJinaSearchCall(request), request));
		const urls = hits.map(hit => hit.url);
		const batches: string[][] = [];
		for (let index = 0; index < urls.length; index += JINA_READ_BATCH) {
			batches.push(urls.slice(index, index + JINA_READ_BATCH));
		}
		const replies = await Promise.all(batches.map(batch => call("jina", buildJinaReadCall(request, batch), request)));
		const pages = new Map<string, string>();
		for (const reply of replies) {
			for (const [url, passage] of parseJinaPages(reply)) {
				pages.set(url, passage);
			}
		}
		return normalizeJinaRun(hits, pages, request.depth);
	},
};

// --------------------------------------------------------------------------
// Chat-model engines — research offers exposed as ordinary chat models
// --------------------------------------------------------------------------

/**
 * One chat completion for a research engine, through the shared gateway chat
 * transport (`../gateway/chat`).
 */
async function gatewayChat(
	provider: ResearchProviderId,
	model: string,
	request: ResearchRequest,
	extraBody: Record<string, unknown> = {},
): Promise<unknown> {
	const route = await resolveGatewayChatRoute(request.modelRegistry);
	if (!route) {
		throw new ResearchProviderError(
			provider,
			`${provider}: no "${gatewayChatProviderId()}" provider configured for its research models`,
		);
	}
	const remaining = request.deadline - Date.now();
	if (remaining <= 0) {
		throw new ResearchProviderError(provider, `${provider}: research budget exhausted before the call was made`);
	}
	try {
		return await postGatewayChat(route, {
			model,
			messages: [{ role: "user", content: request.topic }],
			extraBody,
			signal: request.signal,
			timeoutMs: Math.min(remaining, RESEARCH_CALL_TIMEOUT_MS),
			fetch: request.fetch,
		});
	} catch (error) {
		if (!(error instanceof GatewayError)) throw error;
		throw new ResearchProviderError(provider, `${provider}: ${error.message}`, error.status);
	}
}

/** Read the report out of an OpenAI-shaped completion. */
function normalizeChatRun(provider: ResearchProviderId, value: unknown): RunState {
	const record = asRecord(value);
	const message = asRecord(asRecord(asArray(record?.choices)[0])?.message);
	const report = gatewayText(message?.content, MAX_REPORT_CHARS);
	if (!report) {
		throw new ResearchProviderError(provider, `${provider}: research returned no report`);
	}
	return {
		done: true,
		report: clampReport(report),
		sources: harvestSources(report),
		model: typeof record?.model === "string" ? record.model : undefined,
	};
}

/**
 * Opera — three different backends, not three depths of one API:
 *
 *   quick    - an ordinary Neon chat model. Opera grounds these against the
 *              live web itself, so a sourced answer costs ~10-20s and none of
 *              the 50-runs-a-month research quota. Shared with the `opera`
 *              web_search provider ({@link OPERA_GROUNDED_MODEL}).
 *   standard - the minute-tier research offer (~1.5 min, 15+ sources).
 *   deep     - full ODRA.
 */
const OPERA_MODEL: Record<ResearchDepth, string> = {
	quick: OPERA_GROUNDED_MODEL,
	standard: "Opera/deep-research",
	deep: "Opera/deep-research-max",
};

export function operaModelId(depth: ResearchDepth): string {
	return nonEmpty($env.BIFROST_OPERA_RESEARCH_MODEL) ?? OPERA_MODEL[depth];
}

export function normalizeOperaRun(value: unknown): RunState {
	return normalizeChatRun("opera", value);
}

const operaEngine: ResearchEngine = {
	id: "opera",
	async: false,
	async start(request) {
		return normalizeOperaRun(await gatewayChat("opera", operaModelId(request.depth), request));
	},
};

// --------------------------------------------------------------------------
// Raycast — grounded chat through the Raycast shim
// --------------------------------------------------------------------------

/**
 * Raycast grounds *any* of its models when the request carries `web_search`,
 * which the shim maps onto Raycast's own `web_search_tool`; the gateway
 * forwards that field for custom providers. The defaults stay on the
 * Perplexity-backed `sonar` models because they are purpose-built for search,
 * but BIFROST_RAYCAST_RESEARCH_MODEL can name any Raycast model.
 */
const RAYCAST_MODEL: Record<ResearchDepth, string> = {
	quick: "Raycast/sonar",
	standard: "Raycast/sonar-reasoning-pro",
	deep: "Raycast/sonar-reasoning-pro",
};

export function raycastModelId(depth: ResearchDepth): string {
	return nonEmpty($env.BIFROST_RAYCAST_RESEARCH_MODEL) ?? RAYCAST_MODEL[depth];
}

export function normalizeRaycastRun(value: unknown): RunState {
	return normalizeChatRun("raycast", value);
}

const raycastEngine: ResearchEngine = {
	id: "raycast",
	async: false,
	async start(request) {
		return normalizeRaycastRun(
			await gatewayChat("raycast", raycastModelId(request.depth), request, { web_search: true }),
		);
	},
};

// --------------------------------------------------------------------------
// Gemini — the Deep Research agent on Google's Interactions API
// --------------------------------------------------------------------------

/**
 * The Deep Research agent is reachable *only* through the Interactions API;
 * `generateContent` and therefore every OpenAI-compatible gateway route
 * rejects it with "This model only supports Interactions API". Runs must be
 * submitted with `background: true` and polled, so this is an async engine
 * with its own transport.
 */
const GEMINI_INTERACTIONS_BASE = "https://generativelanguage.googleapis.com/v1beta";

/** A long report cites hundreds of spans; keep the resolved source list usable. */
const GEMINI_MAX_CITATIONS = 24;

const GEMINI_AGENT: Record<ResearchDepth, string> = {
	quick: "deep-research-preview-04-2026",
	standard: "deep-research-preview-04-2026",
	deep: "deep-research-max-preview-04-2026",
};

export function geminiAgentId(depth: ResearchDepth): string {
	return nonEmpty($env.GEMINI_RESEARCH_AGENT) ?? GEMINI_AGENT[depth];
}

/**
 * The Interactions API authenticates with an API key in `x-goog-api-key`.
 * Gemini OAuth (google-gemini-cli, google-antigravity) targets cloudcode-pa
 * and is not accepted here, so only a real API key counts.
 *
 * The developer-API key lives under the `google` provider — the same id
 * `web/search/providers/gemini.ts` calls `DEVELOPER_API_PROVIDER` — not under
 * `gemini`, which holds nothing and would silently resolve to `undefined`.
 */
const GEMINI_DEVELOPER_API_PROVIDER = "google";

async function geminiApiKey(request: ResearchRequest): Promise<string | undefined> {
	const fromEnv = nonEmpty($env.GEMINI_API_KEY) ?? nonEmpty($env.GOOGLE_API_KEY);
	if (fromEnv) return fromEnv;
	const stored = await request.modelRegistry
		?.getApiKeyForProvider(GEMINI_DEVELOPER_API_PROVIDER)
		.catch(() => undefined);
	// OAuth access tokens are not API keys; Google's keys are `AIza…`.
	return stored?.startsWith("AIza") ? stored : undefined;
}

async function geminiCall(
	request: ResearchRequest,
	path: string,
	init: { method: "GET" | "POST"; body?: unknown },
): Promise<unknown> {
	const apiKey = await geminiApiKey(request);
	if (!apiKey) {
		throw new ResearchProviderError(
			"gemini",
			"gemini: the Deep Research agent needs a Gemini API key (GEMINI_API_KEY); OAuth credentials are not accepted by the Interactions API",
		);
	}
	const remaining = request.deadline - Date.now();
	if (remaining <= 0) {
		throw new ResearchProviderError("gemini", "gemini: research budget exhausted before the call was made");
	}
	const base = nonEmpty($env.GEMINI_INTERACTIONS_BASE_URL)?.replace(/\/+$/, "") ?? GEMINI_INTERACTIONS_BASE;
	const doFetch = request.fetch ?? fetch;
	const response = await doFetch(`${base}${path}`, {
		method: init.method,
		headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		signal: withHardTimeout(request.signal, Math.min(remaining, RESEARCH_CALL_TIMEOUT_MS)),
	});
	if (!response.ok) {
		const body = (await response.text()).slice(0, 2_000);
		throw new ResearchProviderError("gemini", `gemini: interactions ${response.status} ${body}`, response.status);
	}
	return response.json();
}

export function normalizeGeminiStart(value: unknown): RunState {
	const record = asRecord(value);
	const runId = typeof record?.id === "string" ? record.id : undefined;
	if (!runId) {
		throw new ResearchProviderError("gemini", "gemini: interaction did not return an id");
	}
	return { done: false, runId };
}

/**
 * A finished interaction is a transcript, not a single answer: the echoed
 * prompt arrives as a `user_input` step, and the report itself is split across
 * several `model_output` steps whose text parts are interleaved with generated
 * images. Only the first of those parts carries the citation annotations, so
 * both the prose and the citations have to be gathered across all of them.
 */
function geminiOutputParts(steps: readonly unknown[]): Array<Record<string, unknown>> {
	const parts: Array<Record<string, unknown>> = [];
	for (const entry of steps) {
		const step = asRecord(entry);
		if (step?.type === "user_input") continue;
		for (const part of asArray(step?.content)) {
			const record = asRecord(part);
			if (record && typeof record.text === "string") parts.push(record);
		}
	}
	return parts;
}

/** Citation URLs in first-seen order. Titles are never provided. */
function geminiAnnotationUrls(parts: ReadonlyArray<Record<string, unknown>>): string[] {
	const urls: string[] = [];
	const seen = new Set<string>();
	for (const part of parts) {
		for (const annotation of asArray(part.annotations)) {
			const url = httpUrl(asRecord(annotation)?.url);
			if (!url || seen.has(url)) continue;
			seen.add(url);
			urls.push(url);
		}
	}
	return urls;
}

export function normalizeGeminiPoll(value: unknown, runId: string): RunState {
	const record = asRecord(value);
	const status = typeof record?.status === "string" ? record.status.trim().toLowerCase() : "";
	if (status === "failed" || status === "cancelled") {
		const detail = gatewayText(asRecord(record?.error)?.message ?? record?.error, 300) ?? status;
		throw new ResearchProviderError("gemini", `gemini: research ${detail}`);
	}
	if (status !== "completed") return { done: false, runId };
	const parts = geminiOutputParts(asArray(record?.steps));
	const report = parts
		.map(part => String(part.text ?? "").trim())
		.filter(Boolean)
		.join("\n\n")
		.trim();
	if (!report) {
		throw new ResearchProviderError("gemini", "gemini: completed interaction carried no report");
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const url of geminiAnnotationUrls(parts)) {
		pushUnique(sources, seen, { title: new URL(url).hostname, url });
		if (sources.length >= GEMINI_MAX_CITATIONS) break;
	}
	return { done: true, report: clampReport(report), sources, model: geminiAgentId("standard") };
}

/**
 * Citations arrive as Vertex grounding redirects, which tell the model nothing
 * about the publisher. Following them (HEAD, best effort) recovers the real
 * URL and hostname; a redirect that does not resolve is kept as-is.
 */
async function resolveGroundingRedirects(sources: SearchSource[], request: ResearchRequest): Promise<SearchSource[]> {
	const doFetch = request.fetch ?? fetch;
	const resolved = await Promise.all(
		sources.map(async source => {
			if (!source.url.includes("grounding-api-redirect")) return source;
			try {
				const response = await doFetch(source.url, {
					method: "HEAD",
					redirect: "follow",
					signal: withHardTimeout(request.signal, 10_000),
				});
				const final = httpUrl(response.url);
				if (!final || final.includes("grounding-api-redirect")) return source;
				return { ...source, title: new URL(final).hostname, url: final };
			} catch {
				return source;
			}
		}),
	);
	const deduped: SearchSource[] = [];
	const seen = new Set<string>();
	for (const source of resolved) pushUnique(deduped, seen, source);
	return deduped;
}

const geminiEngine: ResearchEngine = {
	id: "gemini",
	async: true,
	async start(request) {
		return normalizeGeminiStart(
			await geminiCall(request, "/interactions", {
				method: "POST",
				body: { input: request.topic, agent: geminiAgentId(request.depth), background: true },
			}),
		);
	},
	async poll(request, runId) {
		const state = normalizeGeminiPoll(
			await geminiCall(request, `/interactions/${encodeURIComponent(runId)}`, { method: "GET" }),
			runId,
		);
		if (!state.done) return state;
		return { ...state, sources: await resolveGroundingRedirects(state.sources, request) };
	},
};

// --------------------------------------------------------------------------
// Brave Answers research: synchronous, iterative multi-search synthesis
// --------------------------------------------------------------------------

interface BraveResearchLimits {
	queries: number;
	iterations: number;
	seconds: number;
	resultsPerQuery: number;
}

/**
 * Documented ranges: queries 1-50 (default 20), iterations 1-5 (4), seconds
 * 1-300 (180), results per query 1-60 (30). Standard keeps Brave's defaults;
 * deep stops short of 300s so the reply beats the per-call ceiling.
 */
const BRAVE_RESEARCH_LIMITS: Record<ResearchDepth, BraveResearchLimits> = {
	quick: { queries: 5, iterations: 1, seconds: 60, resultsPerQuery: 10 },
	standard: { queries: 20, iterations: 4, seconds: 180, resultsPerQuery: 30 },
	deep: { queries: 50, iterations: 5, seconds: 270, resultsPerQuery: 60 },
};

/** Seconds of the run budget left for the request round trip after Brave stops researching. */
const BRAVE_RESEARCH_MARGIN_SECONDS = 15;

/**
 * Research mode rejects `enable_citations` (422 "Research mode doesn't support
 * 'enable_citations' option"), so sources come from the links in the answer.
 */
export function buildBraveResearchCall(request: ResearchRequest, now = Date.now()): GatewayToolCall {
	const limits = BRAVE_RESEARCH_LIMITS[request.depth];
	const budget = Math.floor((request.deadline - now) / 1000) - BRAVE_RESEARCH_MARGIN_SECONDS;
	return {
		server: "Brave_Search",
		tool: "brave_answers",
		args: {
			query: request.topic,
			enable_research: true,
			research_maximum_number_of_queries: limits.queries,
			research_maximum_number_of_iterations: limits.iterations,
			research_maximum_number_of_seconds: Math.max(1, Math.min(limits.seconds, budget)),
			research_maximum_number_of_results_per_query: limits.resultsPerQuery,
		},
	};
}

/** The tool answers markdown: research mode returns its final `<answer>` as written. */
export function normalizeBraveResearchRun(value: unknown): RunState {
	const answer = typeof value === "string" ? value.trim() : "";
	if (!answer) throw new ResearchProviderError("brave", "brave: research returned no answer");
	return { done: true, report: clampReport(answer), sources: harvestSources(answer) };
}

const braveEngine: ResearchEngine = {
	id: "brave",
	async: false,
	async start(request) {
		return normalizeBraveResearchRun(await call("brave", buildBraveResearchCall(request), request));
	},
};

export const RESEARCH_ENGINES: Record<ResearchProviderId, ResearchEngine> = {
	perplexity: perplexityEngine,
	opera: operaEngine,
	gemini: geminiEngine,
	parallel: parallelEngine,
	firecrawl: firecrawlEngine,
	raycast: raycastEngine,
	xai: xaiEngine,
	jina: jinaEngine,
	brave: braveEngine,
};

/**
 * Which engine owns a resume handle. Parallel stamps its runs `trun_*`,
 * Gemini's interactions `v1_…`, and Firecrawl uses a bare UUID.
 */
export function inferEngineFromRunId(runId: string): ResearchProviderId | null {
	const id = runId.trim();
	if (/^trun_[A-Za-z0-9]+$/.test(id)) return "parallel";
	if (/^v1_[A-Za-z0-9_-]{8,}$/.test(id)) return "gemini";
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return "firecrawl";
	return null;
}
