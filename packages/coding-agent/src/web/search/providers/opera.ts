/**
 * Opera Neon web search through the gateway's chat route.
 *
 * Opera grounds its ordinary Neon chat models against the live web, and the
 * opera-shim exposes them as `Opera/<model>` behind the gateway. A search is
 * therefore one chat completion over the shared gateway chat transport
 * (`../../gateway/chat`), the same path the `opera` deep_research engine
 * takes. The shim returns no structured citations, so sources are parsed out
 * of the answer text.
 *
 * Configuration:
 *   BIFROST_RESEARCH_PROVIDER  - gateway provider in models.yml (default: bifrost)
 *   BIFROST_OPERA_SEARCH_MODEL - Opera chat model (default: {@link OPERA_GROUNDED_MODEL})
 */

import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { $env } from "@oh-my-pi/pi-utils";
import { asArray, asRecord, GatewayError, gatewayText, httpUrl, nonEmpty, pushUnique } from "../../gateway/bifrost-mcp";
import { gatewayChatProviderId, postGatewayChat, resolveGatewayChatRoute } from "../../gateway/chat";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, SEARCH_HARD_TIMEOUT_MS } from "./utils";

/**
 * Opera's fastest grounded chat model measured on the gateway (2026-11):
 * claude-opus-5-5 and grok-4.6 answer in ~10-20s with linked sources,
 * gpt-6.1-sol takes ~25s, and gemini-3.8-flash answers empty.
 */
export const OPERA_GROUNDED_MODEL = "Opera/claude-opus-5-5";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const MAX_ANSWER_CHARS = 60_000;

/**
 * Without an explicit format the models list sources as bare `host/path`
 * lines; asking for markdown links gets full URLs back.
 */
const SOURCE_FORMAT_INSTRUCTIONS =
	'End with a "Sources:" list of every page you used, one per line as a markdown link [title](https://full-url).';

export function operaSearchModelId(): string {
	return nonEmpty($env.BIFROST_OPERA_SEARCH_MODEL) ?? OPERA_GROUNDED_MODEL;
}

function hostTitle(url: string): string {
	const parsed = new URL(url);
	return `${parsed.hostname.replace(/^www\./, "")}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 300);
}

/** A scheme-less `host.tld/path` reference, as Opera writes sources when it ignores the link format. */
const SCHEMELESS_URL = /(?:^|[\s(:])((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"')\]]*)?)/gi;

/**
 * Sources cited in an Opera answer, in first-seen order: markdown links,
 * then bare `http(s)` URLs, then scheme-less references inside the trailing
 * `Sources` section.
 */
export function extractOperaSources(answer: string, limit: number): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const add = (rawUrl: string, title?: string) => {
		const url = httpUrl(rawUrl.replace(/[.,;:*]+$/, ""));
		if (!url || sources.length >= limit) return;
		pushUnique(sources, seen, { title: title ?? hostTitle(url), url });
	};

	for (const match of answer.matchAll(/\[([^\]]{1,300})\]\((https?:\/\/[^\s)]+)\)/g)) {
		add(match[2], gatewayText(match[1], 300));
	}
	for (const match of answer.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) add(match[0]);

	const section = /^\s*(?:#+\s*)?\**sources?\**:?\**\s*$/im.exec(answer);
	if (section) {
		for (const line of answer.slice(section.index + section[0].length).split("\n")) {
			if (/https?:\/\//.test(line)) continue;
			const label = /^\s*(?:[-*]|\d+\.)?\s*([^:]+):\s/.exec(line)?.[1]?.trim();
			for (const match of line.matchAll(SCHEMELESS_URL)) add(`https://${match[1]}`, label);
		}
	}
	return sources;
}

/** Read the grounded answer out of an OpenAI-shaped completion. */
export function normalizeOperaSearchResponse(value: unknown, limit: number): SearchResponse {
	const record = asRecord(value);
	const message = asRecord(asRecord(asArray(record?.choices)[0])?.message);
	const answer = gatewayText(message?.content, MAX_ANSWER_CHARS);
	if (!answer) {
		throw new SearchProviderError("opera", "Opera search returned no answer.", 204);
	}
	return {
		provider: "opera",
		answer,
		sources: extractOperaSources(answer, limit),
		model: typeof record?.model === "string" ? record.model : undefined,
		authMode: "bifrost-gateway",
	};
}

export async function searchOpera(params: SearchParams): Promise<SearchResponse> {
	const route = await resolveGatewayChatRoute(params.modelRegistry);
	if (!route) {
		throw new SearchProviderError(
			"opera",
			`Opera search needs a "${gatewayChatProviderId()}" gateway provider configured in models.yml.`,
		);
	}
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	let value: unknown;
	try {
		value = await postGatewayChat(route, {
			model: operaSearchModelId(),
			messages: [
				{ role: "system", content: `${params.systemPrompt}\n\n${SOURCE_FORMAT_INSTRUCTIONS}` },
				{ role: "user", content: params.query },
			],
			signal: params.signal,
			timeoutMs: params.timeoutMs ?? SEARCH_HARD_TIMEOUT_MS,
			fetch: params.fetch,
		});
	} catch (error) {
		if (!(error instanceof GatewayError)) throw error;
		throw (
			(error.status !== undefined && error.body !== undefined
				? classifyProviderHttpError("opera", error.status, error.body)
				: null) ?? new SearchProviderError("opera", `Opera search: ${error.message}`, error.status)
		);
	}
	return normalizeOperaSearchResponse(value, numResults);
}

/**
 * Explicit-only: Opera chat shares a ~300 requests/day quota with every other
 * Opera chat model, and a grounded answer takes ~10-20s, so the auto chain
 * should never spend it on a general query.
 */
export class OperaProvider extends SearchProvider {
	readonly id = "opera";
	readonly label = "Opera Neon";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchOpera(params);
	}
}
