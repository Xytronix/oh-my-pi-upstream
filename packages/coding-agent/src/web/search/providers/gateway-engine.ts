/**
 * Generic `web_search` provider over a configured gateway tool
 * (`providers.gatewaySearch`, see `../gateway-engines`). The request fills the
 * engine's argument template, the gateway call goes through the same
 * transport as the built-in gateway providers, and the declared result shape
 * is the only thing read back: a hit array (top level or one top-level field,
 * possibly JSON text) or `key: value` text records.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import {
	asRecord,
	decodeJsonText,
	GatewayError,
	type GatewayToolStub,
	gatewayText as text,
	httpUrl,
	pushUnique,
	readGatewayToolStub,
	resolveGatewayConfig,
} from "../../gateway/bifrost-mcp";
import type { GatewayArgTemplate, GatewaySearchEngine } from "../gateway-engines";
import { formatQuery, parseSearchQuery } from "../query";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { callGatewayTool, type PlannedSearch } from "./bifrost";
import { classifyProviderHttpError } from "./utils";

/** Request values the argument placeholders resolve to. */
interface ArgValues {
	query: string;
	limit: number;
	recency: SearchParams["recency"];
}

function renderArg(template: GatewayArgTemplate, values: ArgValues): unknown {
	if (typeof template === "string") {
		if (template === "{limit}") return values.limit;
		if (template === "{recency}") return values.recency;
		return template.replaceAll("{query}", values.query);
	}
	if (Array.isArray(template)) return template.map(entry => renderArg(entry, values));
	if (template !== null && typeof template === "object") {
		return Object.fromEntries(Object.entries(template).map(([key, entry]) => [key, renderArg(entry, values)]));
	}
	return template;
}

export function buildGatewayEngineCall(engine: GatewaySearchEngine, params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	// The engine's operator syntax is unknown: send terms and phrases, and let the
	// pipeline's constraint pass enforce site:/date/filetype on what comes back.
	const query = parsed.hasDirectives ? formatQuery(parsed, { phrases: true }) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, Math.min(10, engine.maxResults), engine.maxResults),
	);
	const values: ArgValues = { query, limit: numResults, recency: params.recency };
	const args = Object.fromEntries(
		Object.entries(engine.args).map(([name, template]) => [name, renderArg(template, values)]),
	);
	return { numResults, call: { server: engine.server, tool: engine.tool, args } };
}

/**
 * Hits in `key: value` text records: blank lines separate records, and an
 * indented line continues the previous value. Quoted scalars lose their quotes.
 */
export function parseTextRecords(value: string): Record<string, string>[] {
	const records: Record<string, string>[] = [];
	for (const block of value.split(/\n\s*\n/)) {
		const record: Record<string, string> = {};
		let last: string | undefined;
		for (const line of block.split("\n")) {
			if (!line.trim()) continue;
			if (/^\s/.test(line) && last !== undefined) {
				record[last] = `${record[last]} ${line.trim()}`;
				continue;
			}
			const match = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
			if (!match) continue;
			last = match[1];
			record[last] = match[2].trim().replace(/^"(.*)"$/, "$1");
		}
		if (Object.keys(record).length > 0) records.push(record);
	}
	return records;
}

/** The engine's hit list, or the provider error the result's shape amounts to. */
function hitsOf(engine: GatewaySearchEngine, value: unknown): { hits: readonly unknown[]; root: unknown } {
	const failure = (detail: string) => new SearchProviderError(engine.id, `${engine.label} ${detail}`, 502);
	if (engine.results.format === "records") {
		if (typeof value !== "string") throw failure("returned structured data where text records were configured");
		return { hits: parseTextRecords(value), root: value };
	}
	const root = typeof value === "string" ? (decodeJsonText(value) ?? value) : value;
	if (typeof root === "string") throw failure(`returned text instead of a result list: ${root.trim().slice(0, 300)}`);
	const list = engine.results.path === undefined ? root : asRecord(root)?.[engine.results.path];
	if (Array.isArray(list)) return { hits: list, root };
	const record = asRecord(root);
	const upstream = text(record?.error, 300) ?? text(asRecord(record?.error)?.message, 300);
	if (upstream) throw failure(`failed: ${upstream}`);
	throw failure(
		engine.results.path === undefined
			? "returned no result list; set results.path to the field holding it"
			: `returned no result list in field "${engine.results.path}"`,
	);
}

export function normalizeGatewayEngineResponse(
	engine: GatewaySearchEngine,
	value: unknown,
	numResults: number,
): SearchResponse {
	const { hits, root } = hitsOf(engine, value);
	const { title: titleField, url: urlField, snippet: snippetField, date: dateField } = engine.results;
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of hits) {
		if (sources.length >= numResults) break;
		const hit = asRecord(entry);
		if (!hit) continue;
		const url = httpUrl(hit[urlField]);
		if (!url) continue;
		const publishedDate = dateField ? text(hit[dateField], 100) : undefined;
		pushUnique(sources, seen, {
			title: text(hit[titleField], 300) ?? new URL(url).hostname,
			url,
			snippet: text(hit[snippetField], 1_000),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
	}
	const answer = engine.results.answer ? text(asRecord(root)?.[engine.results.answer]) : undefined;
	if (sources.length === 0 && !answer) {
		throw new SearchProviderError(engine.id, `${engine.label} returned no results.`, 204);
	}
	return { provider: engine.id, answer, sources, authMode: "bifrost-gateway" };
}

/**
 * Confirm the gateway serves `Server.tool` and that the tool takes every
 * configured keyword. A gateway that answers but lacks them is a configuration
 * error (404/400); a transport failure keeps its HTTP classification.
 */
export async function verifyGatewayEngine(
	engine: GatewaySearchEngine,
	options: Pick<SearchParams, "signal" | "timeoutMs" | "fetch"> = {},
): Promise<void> {
	let stub: GatewayToolStub;
	try {
		stub = await readGatewayToolStub(engine.server, engine.tool, options);
	} catch (error) {
		if (!(error instanceof GatewayError)) throw error;
		const classified =
			error.status !== undefined && error.body !== undefined
				? classifyProviderHttpError(engine.id, error.status, error.body)
				: null;
		throw classified ?? new SearchProviderError(engine.id, error.message, error.status);
	}
	if (!stub.found) {
		throw new SearchProviderError(
			engine.id,
			`${engine.label}: the gateway does not serve ${engine.server}.${engine.tool}: ${stub.detail}`,
			404,
		);
	}
	const accepted = stub.params;
	if (accepted === null) return;
	const unknown = Object.keys(engine.args).filter(name => !accepted.includes(name));
	if (unknown.length > 0) {
		throw new SearchProviderError(
			engine.id,
			`${engine.label}: ${engine.server}.${engine.tool} takes no ${unknown.join(", ")} argument (it takes: ${accepted.join(", ") || "none"})`,
			400,
		);
	}
}

/** A configured gateway engine as a search provider; eligible wherever the gateway is configured. */
export class GatewayEngineProvider extends SearchProvider {
	readonly id: GatewaySearchEngine["id"];
	readonly label: string;
	readonly #engine: GatewaySearchEngine;

	constructor(engine: GatewaySearchEngine) {
		super();
		this.#engine = engine;
		this.id = engine.id;
		this.label = engine.label;
	}

	isAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	async search(params: SearchParams): Promise<SearchResponse> {
		const { call, numResults } = buildGatewayEngineCall(this.#engine, params);
		return normalizeGatewayEngineResponse(
			this.#engine,
			await callGatewayTool(this.#engine.id, call, params),
			numResults,
		);
	}
}

/** Provider loader: an engine whose tool the gateway does not serve is rejected here, before any search. */
export async function loadGatewayEngineProvider(engine: GatewaySearchEngine): Promise<GatewayEngineProvider> {
	if (resolveGatewayConfig() === null) {
		throw new SearchProviderError(
			engine.id,
			`${engine.label} needs the Bifrost MCP gateway. Set BIFROST_MCP_ENDPOINT and BIFROST_MCP_API_KEY.`,
		);
	}
	await verifyGatewayEngine(engine);
	return new GatewayEngineProvider(engine);
}
