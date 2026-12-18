/**
 * Deep Research Tool
 *
 * A long-running counterpart to `web_search`: one topic, one engine, minutes of
 * work, and a cited report rather than a ranked source list. Engines live
 * behind the Bifrost MCP gateway (see `./engines`), and asynchronous engines are
 * polled to completion — or, when the caller's budget runs out first, handed
 * back as a resumable run so the work already paid for is not thrown away.
 */

import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { retrievalDecisionEntry } from "../../decision/rerank";
import deepResearchDescription from "../../prompts/tools/deep-research.md" with { type: "text" };
import type { ToolSession } from "../../tools";
import { resolveGatewayConfig } from "../gateway/bifrost-mcp";
import {
	inferEngineFromRunId,
	RESEARCH_ENGINES,
	rerankResearchSources,
	type ResearchEngine,
	type ResearchRequest,
} from "./engines";
import {
	DEFAULT_RESEARCH_TIMEOUT_SECONDS,
	getResearchProviderLabel,
	MAX_RESEARCH_TIMEOUT_SECONDS,
	RESEARCH_DEPTHS,
	RESEARCH_POLL_INTERVALS_MS,
	RESEARCH_PROVIDER_ORDER,
	RESEARCH_PROVIDER_PREFERENCES,
	type ResearchDepth,
	type ResearchProviderId,
	ResearchProviderError,
	type ResearchReport,
} from "./types";

export const deepResearchSchema = type({
	topic: "string",
	"provider?": type
		.enumerated(...RESEARCH_PROVIDER_PREFERENCES)
		.describe("research engine for this request (default: auto = cheapest available engine first)"),
	"depth?": type
		.enumerated(...RESEARCH_DEPTHS)
		.describe("thoroughness; deeper runs cost more and take longer (default: standard)"),
	"resume?": type("string").describe(
		"run id from a previous pending result; continues that run instead of starting a new one",
	),
	"timeout_seconds?": type("number").describe(
		`how long to wait before handing back a resumable run id (default: ${DEFAULT_RESEARCH_TIMEOUT_SECONDS}, maximum: ${MAX_RESEARCH_TIMEOUT_SECONDS})`,
	),
});

export type DeepResearchParams = typeof deepResearchSchema.infer;

export interface DeepResearchDetails {
	topic: string;
	provider: ResearchProviderId;
	providerLabel: string;
	depth: ResearchDepth;
	status: "complete" | "pending";
	runId?: string;
	resultUrl?: string;
	sourceCount: number;
	elapsedMs: number;
	/** Engines that failed before this one answered, in chain order. */
	failures?: string[];
}

/** Wait while remaining abortable, mirroring the MCP transport's retry wait. */
async function wait(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw signal.reason;
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(resolve, ms);
	const onAbort = (): void => reject(signal?.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Drive one engine to a report.
 *
 * Polling stops before the deadline rather than after it: a pending result is
 * only useful if it is returned in time to be acted on.
 */
async function driveEngine(
	engine: ResearchEngine,
	request: ResearchRequest,
	startedAt: number,
	resumeId?: string,
): Promise<ResearchReport> {
	let state = resumeId ? await pollOrFail(engine, request, resumeId) : await engine.start(request);
	let runId = resumeId;
	let resultUrl: string | undefined;
	let attempt = 0;

	while (!state.done) {
		runId = state.runId;
		resultUrl ??= state.resultUrl;
		const interval = RESEARCH_POLL_INTERVALS_MS[Math.min(attempt, RESEARCH_POLL_INTERVALS_MS.length - 1)];
		if (Date.now() + interval >= request.deadline) {
			return {
				provider: engine.id,
				status: "pending",
				report: "",
				sources: [],
				runId,
				resultUrl,
				elapsedMs: Date.now() - startedAt,
			};
		}
		request.onProgress?.({ status: "researching", runId });
		await wait(interval, request.signal);
		attempt++;
		state = await pollOrFail(engine, request, runId);
	}

	return {
		provider: engine.id,
		status: "complete",
		report: state.report,
		sources: state.sources,
		runId,
		resultUrl,
		model: state.model,
		elapsedMs: Date.now() - startedAt,
	};
}

async function pollOrFail(engine: ResearchEngine, request: ResearchRequest, runId: string) {
	if (!engine.poll) {
		throw new ResearchProviderError(engine.id, `${engine.id}: runs are not resumable`);
	}
	return engine.poll(request, runId);
}

function formatReport(details: DeepResearchDetails, report: ResearchReport): string {
	const parts: string[] = [];
	for (const failure of details.failures ?? []) {
		parts.push(`Note: ${failure}`);
	}
	const seconds = Math.round(report.elapsedMs / 1000);

	if (report.status === "pending") {
		parts.push(
			`${details.providerLabel} is still researching after ${seconds}s. The run continues server-side; resume it with deep_research(topic: "${details.topic}", resume: "${report.runId}").`,
		);
		if (report.resultUrl) parts.push(`Progress: ${report.resultUrl}`);
		return parts.join("\n");
	}

	parts.push(`Research by ${details.providerLabel} (${details.depth}, ${seconds}s)`);
	parts.push("");
	parts.push(report.report);
	if (report.sources.length > 0) {
		parts.push("");
		parts.push("## Sources");
		for (const [index, source] of report.sources.entries()) {
			parts.push(`[${index + 1}] ${source.title}\n    ${source.url}`);
			if (source.snippet) parts.push(`    ${source.snippet.slice(0, 240)}`);
		}
	}
	if (report.resultUrl) {
		parts.push("");
		parts.push(`Full run: ${report.resultUrl}`);
	}
	return parts.join("\n");
}

export interface DeepResearchOptions {
	signal?: AbortSignal;
	onProgress?: (update: { status: string; runId?: string }) => void;
	/** Transport override; the gateway client uses global `fetch` by default. */
	fetch?: FetchImpl;
	/** Resolves the gateway provider that carries Opera's research models. */
	modelRegistry?: ModelRegistry;
	decisionSettings?: Settings;
	sessionId?: string;
}

/** Resolve the engine chain for this request. */
function resolveCandidates(params: DeepResearchParams): ResearchProviderId[] {
	const explicit = params.provider && params.provider !== "auto" ? params.provider : undefined;
	const resume = params.resume?.trim();
	if (resume) {
		const owner = explicit ?? inferEngineFromRunId(resume);
		if (!owner) {
			throw new ResearchProviderError(
				"parallel",
				`Cannot tell which engine owns run "${resume}". Pass the provider that produced it.`,
			);
		}
		return [owner];
	}
	return explicit ? [explicit] : [...RESEARCH_PROVIDER_ORDER];
}

/** Execute a deep research request, walking the engine chain on failure. */
export async function runDeepResearch(
	params: DeepResearchParams,
	options: DeepResearchOptions = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; details: DeepResearchDetails }> {
	const topic = params.topic.trim();
	if (!topic) {
		throw new ResearchProviderError("perplexity", "A research topic is required.");
	}
	if (!resolveGatewayConfig()) {
		throw new ResearchProviderError(
			"perplexity",
			"Deep research needs the Bifrost MCP gateway. Set BIFROST_MCP_ENDPOINT and BIFROST_MCP_API_KEY, or register the gateway as the `bifrost` server in mcp.json with an `Authorization: Bearer` header.",
		);
	}

	const depth: ResearchDepth = params.depth ?? "standard";
	const requested = params.timeout_seconds ?? DEFAULT_RESEARCH_TIMEOUT_SECONDS;
	const timeoutSeconds = Math.min(Math.max(Math.floor(requested), 1), MAX_RESEARCH_TIMEOUT_SECONDS);
	const resume = params.resume?.trim() || undefined;
	const candidates = resolveCandidates(params);
	const startedAt = Date.now();
	const request: ResearchRequest = {
		topic,
		depth,
		deadline: startedAt + timeoutSeconds * 1000,
		signal: options.signal,
		fetch: options.fetch,
		modelRegistry: options.modelRegistry,
		onProgress: options.onProgress,
	};

	const failures: string[] = [];
	for (const [index, id] of candidates.entries()) {
		const engine = RESEARCH_ENGINES[id];
		try {
			let report = await driveEngine(engine, request, startedAt, resume);
			if (report.sources.length > 1 && options.decisionSettings) {
				report = {
					...report,
					sources: await rerankResearchSources(
						report.sources,
						report.provider,
						report.runId,
						topic,
						retrievalDecisionEntry(options.decisionSettings, options.sessionId ?? "deep-research", {
							signal: options.signal,
							modelRegistry: options.modelRegistry,
						}),
					),
				};
			}
			const details: DeepResearchDetails = {
				topic,
				provider: report.provider,
				providerLabel: getResearchProviderLabel(report.provider),
				depth,
				status: report.status,
				runId: report.runId,
				resultUrl: report.resultUrl,
				sourceCount: report.sources.length,
				elapsedMs: report.elapsedMs,
				failures: failures.length > 0 ? [...failures] : undefined,
			};
			return { content: [{ type: "text", text: formatReport(details, report) }], details };
		} catch (error) {
			const last = index === candidates.length - 1;
			const message = error instanceof Error ? error.message : String(error);
			if (last || !(error instanceof ResearchProviderError)) {
				if (failures.length > 0 && error instanceof ResearchProviderError) {
					throw new ResearchProviderError(id, [...failures, message].join("; "), error.status);
				}
				throw error;
			}
			failures.push(message);
		}
	}
	// Unreachable: the loop either returns or throws on its last candidate.
	throw new ResearchProviderError("perplexity", failures.join("; ") || "No research engine answered.");
}

/**
 * Deep research tool implementation.
 *
 * Long-running by design: progress updates carry the run id so an interrupted
 * session can resume the same run.
 */
export class DeepResearchTool implements AgentTool<typeof deepResearchSchema, DeepResearchDetails> {
	readonly name = "deep_research";
	readonly approval = "read" as const;
	readonly label = "Deep Research";
	readonly description: string;
	readonly parameters = deepResearchSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Commission a multi-source research report on one topic";

	#session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
		this.description = prompt.render(deepResearchDescription);
	}

	async execute(
		_toolCallId: string,
		params: DeepResearchParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<DeepResearchDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<DeepResearchDetails>> {
		return runDeepResearch(params, {
			signal,
			modelRegistry: this.#session.modelRegistry,
			decisionSettings: this.#session.settings,
			sessionId: this.#session.getSessionId?.() ?? undefined,
			onProgress: update => {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: update.runId ? `Researching… (run ${update.runId})` : "Researching…",
						},
					],
				});
			},
		});
	}
}

export {
	getResearchProviderLabel,
	isResearchProviderId,
	isResearchProviderPreference,
	RESEARCH_PROVIDER_OPTIONS,
	RESEARCH_PROVIDER_ORDER,
	type ResearchProviderId,
	ResearchProviderError,
	type ResearchReport,
} from "./types";
