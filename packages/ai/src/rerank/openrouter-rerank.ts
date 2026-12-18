import { type } from "@oh-my-pi/omptype";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, FetchImpl, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { type ApiKey, NO_AUTH_SENTINEL, withAuth } from "../auth-retry";
import * as AIError from "../error";
import { createMediaGatewayRequest, type MediaGatewayContext } from "../images/gateway-request";
import { modelHeaders } from "../images/shared";
import type { RerankRequest, RerankResult } from "./types";

export interface RerankOptions extends MediaGatewayContext {
	apiKey: ApiKey;
	fetch?: FetchImpl;
	signal?: AbortSignal;
}

/** Non-2xx response from an OpenRouter-compatible rerank endpoint. */
export class RerankApiError extends AIError.ProviderHttpError {
	override readonly name = "RerankApiError";
}

const upstreamResultSchema = type({
	index: "number",
	relevance_score: "number",
	"document?": "unknown",
}).array();

const upstreamResponseSchema = type({
	// Cohere v2 `/rerank` answers carry no `model` field.
	"model?": "string",
	// Cohere/OpenRouter answer `results`; Voyage's native endpoint answers `data`.
	"results?": upstreamResultSchema,
	"data?": upstreamResultSchema,
	"usage?": "object",
});

interface UpstreamUsage {
	total_tokens?: unknown;
	cost?: unknown;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function decodeUsage(model: Model<Api>, raw: unknown): Usage {
	const upstream = raw && typeof raw === "object" ? (raw as UpstreamUsage) : {};
	const totalTokens = finiteNumber(upstream.total_tokens) ?? 0;
	const reportedCost = finiteNumber(upstream.cost);
	const usage: Usage = {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: reportedCost ?? 0 },
	};
	if (reportedCost === undefined) calculateCost(model, usage);
	return usage;
}

function documentText(document: unknown): string | undefined {
	if (typeof document === "string") return document;
	if (document === null || typeof document !== "object" || !("text" in document)) return undefined;
	return typeof document.text === "string" ? document.text : undefined;
}

async function responseError(response: Response, model: Model<Api>): Promise<RerankApiError> {
	const text = await response.text();
	let detail = text;
	let code: string | undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && "error" in parsed) {
			const error = parsed.error;
			if (error && typeof error === "object") {
				const envelope = error as { message?: unknown; code?: unknown; type?: unknown };
				if (typeof envelope.message === "string") detail = envelope.message;
				if (typeof envelope.code === "string" || typeof envelope.code === "number") code = String(envelope.code);
				else if (typeof envelope.type === "string") code = envelope.type;
			}
		}
	} catch {}
	return new RerankApiError(
		`${model.provider}/${model.id} rerank API error (${response.status}): ${detail || response.statusText}`,
		response.status,
		{ headers: response.headers, code },
	);
}

/**
 * Call an OpenRouter-compatible rerank endpoint.
 *
 * `top_n` is optional on the wire: Voyage's native endpoint (and gateways
 * forwarding to it) reject it with a 400, so a 400 answer to a request that
 * carried it is retried once without it and the ranking is cut locally.
 */
export async function rerankOpenRouter(
	model: Model<Api>,
	request: RerankRequest,
	options: RerankOptions,
): Promise<RerankResult> {
	const gateway = createMediaGatewayRequest(model, options, "rerank");
	const fetchImpl = gateway.fetch;
	const post = (topN: number | undefined) => {
		const body = JSON.stringify({
			model: model.requestModelId ?? model.id,
			query: request.query,
			documents: request.documents,
			...(topN !== undefined && { top_n: topN }),
			...(request.returnDocuments !== undefined && { return_documents: request.returnDocuments }),
		});
		return withAuth(
			options.apiKey,
			async key => {
				// The stored key's bearer replaces a configured Authorization (any case),
				// as on the image transports, and a keyless provider's sentinel is never
				// sent as one.
				const headers = new Headers(await modelHeaders(model, options.signal));
				if (key !== NO_AUTH_SENTINEL) headers.set("Authorization", `Bearer ${key}`);
				headers.set("Accept", "application/json");
				headers.set("Content-Type", "application/json");
				const attempt = await fetchImpl(`${model.baseUrl.replace(/\/+$/, "")}/rerank`, {
					method: "POST",
					headers,
					body,
					signal: options.signal,
				});
				if (!attempt.ok) throw await responseError(attempt, model);
				return attempt;
			},
			{ signal: options.signal },
		);
	};
	let response: Response;
	let cutLocally = false;
	try {
		response = await post(request.topN);
	} catch (error) {
		if (request.topN === undefined || !(error instanceof RerankApiError) || error.status !== 400) throw error;
		response = await post(undefined);
		cutLocally = true;
	}

	const payload: unknown = await response.json();
	const parsed = upstreamResponseSchema(payload);
	const rows = parsed instanceof type.errors ? undefined : (parsed.results ?? parsed.data);
	if (parsed instanceof type.errors || !rows) {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} rerank response is malformed: ${parsed instanceof type.errors ? parsed.summary : "no results"}`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	let results = rows.map(result => {
		const document = documentText(result.document);
		return {
			index: result.index,
			relevanceScore: result.relevance_score,
			...(document !== undefined && { document }),
		};
	});
	if (cutLocally && request.topN !== undefined) {
		results = results.sort((a, b) => b.relevanceScore - a.relevanceScore).slice(0, request.topN);
	}
	return gateway.result({
		model: parsed.model ?? model.id,
		results,
		usage: decodeUsage(model, parsed.usage),
	});
}
