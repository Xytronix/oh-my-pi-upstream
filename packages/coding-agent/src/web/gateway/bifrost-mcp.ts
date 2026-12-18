/**
 * Bifrost MCP Gateway Transport
 *
 * Shared client for every backend that lives behind a self-hosted Bifrost MCP
 * gateway (https://github.com/maximhq/bifrost). Bifrost registers its MCP
 * clients in *code mode*, so `tools/list` exposes only the four meta-tools
 * (`executeToolCode`, `listToolFiles`, `readToolFile`, `getToolDocs`) and the
 * real tools are callable only from the gateway's Starlark sandbox. Each call
 * therefore ships a one-line Starlark snippet through
 * `tools/call executeToolCode` and decodes the printed return value.
 *
 * The call is stateless — no `initialize` handshake, no session id — so one
 * tool invocation is exactly one POST. Consumers (web search providers, deep
 * research providers) supply a {@link GatewayToolCall} plus a normalizer and
 * map {@link GatewayError} onto their own domain error.
 *
 * Configuration (env):
 *   BIFROST_MCP_ENDPOINT / BIFROST_MCP_URL  - gateway MCP URL (e.g. https://gateway.example/mcp)
 *   BIFROST_MCP_API_KEY / BIFROST_API_KEY   - virtual key with MCP grants for the backing clients
 *
 * Fallback for whatever the env leaves unset: the gateway's own server entry in
 * the user `mcp.json` (`mcpServers.bifrost`, else the first server whose URL
 * path ends in `/mcp`) — its `url`, and its `Authorization: Bearer` token.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { $env, getMCPConfigPath, isRecord } from "@oh-my-pi/pi-utils";
import { expandEnvVarsDeep } from "../../discovery/helpers";
// Generic AbortSignal composition; it happens to live beside the search providers.
import { withHardTimeout } from "../search/providers/utils";

/** Error bodies only feed a message; keep them short enough to stay legible in a chain summary. */
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_TEXT_CHARS = 4_000;

/**
 * Transport-level failure. `status` and `body` are carried verbatim so callers
 * can run their own HTTP classification (credit exhaustion, auth) before
 * falling back to a generic message.
 */
export class GatewayError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly body?: string,
	) {
		super(message);
		this.name = "GatewayError";
	}
}

/**
 * The gateway cut the return value at its `executeToolCode` cap (32 KiB) and
 * wrapped the head as `{"truncated": true, "original_bytes": N, "text": "…"}`.
 * The head is a fragment of serialized output, so it is never parsed: the
 * caller has to narrow the request (fewer results, `output: "md"`, a
 * gateway-side projection) to fit.
 */
export class GatewayResultTruncatedError extends GatewayError {
	constructor(readonly originalBytes: number) {
		super(
			`Bifrost gateway truncated the tool result (${originalBytes} bytes, over its 32 KiB executeToolCode cap); the partial output was discarded instead of parsed. Narrow the request so the result fits.`,
			502,
		);
		this.name = "GatewayResultTruncatedError";
	}
}

/** A single gateway tool invocation: `Server.tool(kwarg=..., …)`. */
export interface GatewayToolCall {
	server: string;
	tool: string;
	args: Record<string, unknown>;
}

export interface GatewayConfig {
	endpoint: string;
	apiKey: string;
}

export interface GatewayCallOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

/** Starlark literal for a JSON-ish value. Starlark spells the singletons `True`/`False`/`None`. */
export function toStarlark(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (typeof value === "boolean") return value ? "True" : "False";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("non-finite number in Starlark literal");
		return String(value);
	}
	if (typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(toStarlark).join(", ")}]`;
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${toStarlark(v)}`).join(", ")}}`;
	}
	throw new TypeError(`unsupported Starlark value: ${typeof value}`);
}

/** Render the Starlark snippet the gateway sandbox runs. `result` is what it returns. */
export function buildToolCode(call: GatewayToolCall): string {
	const kwargs = Object.entries(call.args)
		.filter(([, value]) => value !== undefined)
		.map(([name, value]) => `${name}=${toStarlark(value)}`)
		.join(", ");
	return `result = ${call.server}.${call.tool}(${kwargs})`;
}

/** Trim a possibly-unset env value down to `undefined` when it carries nothing. */
export function nonEmpty(value: string | undefined): string | undefined {
	const text = value?.trim();
	return text ? text : undefined;
}

/** The `mcp.json` server entry that registers the gateway itself. */
const GATEWAY_SERVER = "bifrost";

interface McpGatewayEntry {
	endpoint?: string;
	apiKey?: string;
}

/**
 * Parsed gateway entry per `mcp.json` path, keyed by the file's raw content
 * (`null` when the file is absent). Stat data is not a safe key: a rewrite
 * within one timestamp tick keeps the same mtime and would return a stale entry.
 */
const mcpEntryCache = new Map<string, { content: string | null; entry: McpGatewayEntry | null }>();

/** `Authorization` header value → bare token: drops a `Bearer ` scheme, keeps a bare token as is. */
export function bearerToken(value: string | undefined): string | undefined {
	return nonEmpty(value?.replace(/^\s*bearer\s+/i, ""));
}

/**
 * Pick the gateway out of `mcpServers`: the `bifrost` entry, else the first
 * entry whose URL path ends in `/mcp`.
 */
export function selectGatewayEntry(servers: unknown): McpGatewayEntry | null {
	if (!isRecord(servers)) return null;
	const isGateway = (server: unknown): boolean => {
		if (!isRecord(server) || typeof server.url !== "string") return false;
		try {
			return new URL(expandEnvVarsDeep(server.url)).pathname.replace(/\/+$/, "").endsWith("/mcp");
		} catch {
			return false;
		}
	};
	const server = isRecord(servers[GATEWAY_SERVER]) ? servers[GATEWAY_SERVER] : Object.values(servers).find(isGateway);
	if (!isRecord(server)) return null;
	const { url, headers } = expandEnvVarsDeep({ url: server.url, headers: server.headers });
	let authorization: string | undefined;
	if (isRecord(headers)) {
		for (const [name, value] of Object.entries(headers)) {
			if (name.toLowerCase() === "authorization" && typeof value === "string") authorization = value;
		}
	}
	return { endpoint: typeof url === "string" ? nonEmpty(url) : undefined, apiKey: bearerToken(authorization) };
}

function readGatewayEntry(filePath: string): McpGatewayEntry | null {
	let content: string | null;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		content = null;
	}
	const cached = mcpEntryCache.get(filePath);
	if (cached && cached.content === content) return cached.entry;
	let entry: McpGatewayEntry | null = null;
	if (content !== null) {
		try {
			const data: unknown = JSON.parse(content);
			entry = isRecord(data) ? selectGatewayEntry(data.mcpServers) : null;
		} catch {
			entry = null;
		}
	}
	mcpEntryCache.set(filePath, { content, entry });
	return entry;
}

/**
 * The gateway entry in the user `mcp.json` (then `.mcp.json`), the files MCP
 * discovery reads for the active profile. Project files are not consulted: a
 * repository could otherwise point the gateway at its own host and collect the
 * key from the environment.
 */
function userGatewayEntry(): McpGatewayEntry | null {
	const primary = getMCPConfigPath("user");
	return readGatewayEntry(primary) ?? readGatewayEntry(path.join(path.dirname(primary), ".mcp.json"));
}

/**
 * Resolve gateway coordinates, or `null` when unconfigured. The environment
 * wins; whatever it leaves unset comes from the gateway's own server entry in
 * the user `mcp.json` (`url`, and the `Authorization` header's bearer token).
 */
export function resolveGatewayConfig(): GatewayConfig | null {
	let endpoint = nonEmpty($env.BIFROST_MCP_ENDPOINT) ?? nonEmpty($env.BIFROST_MCP_URL);
	let apiKey = nonEmpty($env.BIFROST_MCP_API_KEY) ?? nonEmpty($env.BIFROST_API_KEY);
	if (!endpoint || !apiKey) {
		const entry = userGatewayEntry();
		endpoint ??= entry?.endpoint;
		apiKey ??= entry?.apiKey;
	}
	if (!endpoint || !apiKey) return null;
	try {
		const url = new URL(endpoint);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	} catch {
		return null;
	}
	return { endpoint, apiKey };
}

const RETURN_MARKER = "Return value:";

/**
 * Scan exactly one JSON value starting at `start`, honouring string escapes so
 * a brace inside a string never closes the value. The sandbox appends
 * `Environment:`/`Note:` prose after the return value, so a plain
 * `JSON.parse()` of the remainder would fail.
 */
function scanJsonValue(text: string, start: number): string | null {
	let i = start;
	while (i < text.length && /\s/.test(text[i])) i++;
	if (i >= text.length) return null;
	const first = text[i];
	if (first === "{" || first === "[") {
		const open = first;
		const close = open === "{" ? "}" : "]";
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let j = i; j < text.length; j++) {
			const ch = text[j];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === open) depth++;
			else if (ch === close) {
				depth--;
				if (depth === 0) return text.slice(i, j + 1);
			}
		}
		return null;
	}
	if (first === '"') {
		let escaped = false;
		for (let j = i + 1; j < text.length; j++) {
			const ch = text[j];
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') return text.slice(i, j + 1);
		}
		return null;
	}
	const token = text.slice(i).match(/^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/);
	return token ? token[1] : null;
}

/**
 * Peel the envelope FastMCP servers (SerpAPI, Research) put around a tool's
 * output: `{"result": <value>}`. A `str` return arrives as text inside it, so
 * text holding a JSON document is decoded too; prose stays a string. A record
 * with any key besides `result` is the tool's own shape and passes through.
 */
function unwrapResultEnvelope(value: unknown): unknown {
	const record = asRecord(value);
	if (!record) return value;
	const keys = Object.keys(record);
	if (keys.length !== 1 || keys[0] !== "result") return value;
	const inner = record.result;
	if (typeof inner !== "string") return inner;
	return decodeJsonText(inner) ?? inner;
}

/** The gateway's oversize wrapper carries exactly these keys; a tool's own record never matches all three. */
function truncatedBytes(value: unknown): number | undefined {
	const record = asRecord(value);
	if (record?.truncated !== true || typeof record.text !== "string") return undefined;
	return typeof record.original_bytes === "number" ? record.original_bytes : undefined;
}

/** The JSON object or array `text` holds, or `undefined` when it is anything else (prose included). */
export function decodeJsonText(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * Decode the sandbox transcript into the Starlark `result` value, without the
 * FastMCP result envelope (see {@link unwrapResultEnvelope}).
 *
 * Success looks like `Execution completed successfully.\nReturn value: <json>`;
 * failures surface as HTTP 200 with an `Execution runtime error:` transcript
 * (the gateway does not set the MCP `isError` flag), so the absence of a
 * return-value marker is itself the error signal.
 */
export function decodeToolResult(transcript: string): unknown {
	const marker = transcript.indexOf(RETURN_MARKER);
	if (marker < 0) {
		const detail =
			transcript
				.trim()
				.split(/\n\s*\n/)[0]
				?.trim() || "gateway returned no result";
		throw new GatewayError(`Bifrost gateway tool failed: ${detail.slice(0, 500)}`, 502);
	}
	const raw = scanJsonValue(transcript, marker + RETURN_MARKER.length);
	if (raw === null) {
		throw new GatewayError("Bifrost gateway returned an unparseable result.", 502);
	}
	let value: unknown;
	try {
		value = JSON.parse(raw) as unknown;
	} catch {
		throw new GatewayError("Bifrost gateway returned malformed JSON.", 502);
	}
	const bytes = truncatedBytes(value);
	if (bytes !== undefined) throw new GatewayResultTruncatedError(bytes);
	return unwrapResultEnvelope(value);
}

interface McpToolCallResponse {
	result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
	error?: { message?: string; code?: number };
}

/** The text an MCP `tools/call` answered with, and whether the server flagged it as an error. */
interface McpToolText {
	text: string;
	isError: boolean;
}

/** POST one MCP `tools/call` to the gateway and collect its text parts. */
async function postMcpToolCall(
	name: string,
	args: Record<string, unknown>,
	options: GatewayCallOptions,
): Promise<McpToolText> {
	const config = resolveGatewayConfig();
	if (!config) {
		throw new GatewayError(
			"Bifrost MCP gateway is not configured. Set BIFROST_MCP_ENDPOINT and BIFROST_MCP_API_KEY, or register the gateway as the `bifrost` server in mcp.json with an `Authorization: Bearer` header.",
		);
	}

	const doFetch = options.fetch ?? fetch;
	const response = await doFetch(config.endpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			// The gateway answers either as JSON or as a single SSE frame.
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${config.apiKey}`,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
		signal: withHardTimeout(options.signal, options.timeoutMs),
	});

	if (!response.ok) {
		const body = (await response.text()).slice(0, MAX_ERROR_BYTES);
		throw new GatewayError(`Bifrost MCP gateway error (${response.status})`, response.status, body);
	}

	const body = await response.text();
	const payload = parseRpcBody(body);
	if (payload.error) {
		throw new GatewayError(`Bifrost MCP gateway error: ${payload.error.message ?? "unknown"}`, 502);
	}
	const text = (payload.result?.content ?? [])
		.filter(part => part.type === undefined || part.type === "text")
		.map(part => part.text ?? "")
		.join("\n");
	return { text, isError: payload.result?.isError === true };
}

/** Execute one gateway tool call and return its decoded Starlark `result`. */
export function callGatewayTool(call: GatewayToolCall, options: GatewayCallOptions = {}): Promise<unknown> {
	return callGatewayCode(buildToolCode(call), options);
}

/**
 * Run a Starlark snippet in the gateway sandbox and return its decoded
 * `result`. For callers that project a large tool reply down inside the
 * sandbox (the return value is capped at 32 KiB); values spliced into `code`
 * MUST go through {@link toStarlark}.
 */
export async function callGatewayCode(code: string, options: GatewayCallOptions = {}): Promise<unknown> {
	const { text, isError } = await postMcpToolCall("executeToolCode", { code }, options);
	if (isError) {
		throw new GatewayError(`Bifrost gateway tool failed: ${text.slice(0, 500)}`, 502);
	}
	return decodeToolResult(text);
}

/**
 * What the gateway declares for `Server.tool`: its keyword parameters (`null`
 * when the stub takes `**kwargs`), or why the gateway has no such tool.
 */
export type GatewayToolStub = { found: true; params: readonly string[] | null } | { found: false; detail: string };

/** Split a Python parameter list on its top-level commas; annotations such as `dict[str, Any]` hold their own. */
function splitParams(list: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < list.length; i++) {
		const ch = list[i];
		if (ch === "[" || ch === "(" || ch === "{") depth++;
		else if (ch === "]" || ch === ")" || ch === "}") depth--;
		else if (ch === "," && depth === 0) {
			parts.push(list.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(list.slice(start));
	return parts.map(part => part.trim()).filter(Boolean);
}

/** Parameter names of `def <tool>(…)` in a gateway stub, `null` for `**kwargs`, `undefined` when absent. */
export function parseToolStubParams(stub: string, tool: string): readonly string[] | null | undefined {
	const prefix = `def ${tool}(`;
	const line = stub.split("\n").find(entry => entry.startsWith(prefix));
	if (!line) return undefined;
	const close = line.lastIndexOf(") ->");
	const list = line.slice(prefix.length, close < 0 ? line.lastIndexOf(")") : close);
	const names: string[] = [];
	for (const param of splitParams(list)) {
		if (param.startsWith("**")) return null;
		const name = /^([A-Za-z_]\w*)/.exec(param)?.[1];
		if (name) names.push(name);
	}
	return names;
}

/**
 * Read the gateway's stub for `Server.tool` (`servers/<Server>/<tool>.pyi`
 * through the `readToolFile` meta-tool). The gateway answers a server or tool
 * it does not have with an MCP error naming what it does have.
 */
export async function readGatewayToolStub(
	server: string,
	tool: string,
	options: GatewayCallOptions = {},
): Promise<GatewayToolStub> {
	const { text, isError } = await postMcpToolCall(
		"readToolFile",
		{ fileName: `servers/${server}/${tool}.pyi` },
		options,
	);
	if (isError) return { found: false, detail: text.trim().slice(0, 500) || "unknown tool" };
	const params = parseToolStubParams(text, tool);
	if (params === undefined) return { found: false, detail: `the stub for ${server}.${tool} declares no such tool` };
	return { found: true, params };
}

/** Streamable-HTTP MCP answers with either a JSON body or `data:`-prefixed SSE frames. */
function parseRpcBody(body: string): McpToolCallResponse {
	const text = body.trim();
	const payload = text.startsWith("{")
		? text
		: (text
				.split("\n")
				.map(line => line.trim())
				.filter(line => line.startsWith("data:"))
				.map(line => line.slice("data:".length).trim())
				.findLast(line => line.startsWith("{")) ?? "");
	if (!payload) {
		throw new GatewayError("Bifrost MCP gateway returned an empty response.", 502);
	}
	try {
		return JSON.parse(payload) as McpToolCallResponse;
	} catch {
		throw new GatewayError("Bifrost MCP gateway returned a malformed JSON-RPC body.", 502);
	}
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function asArray(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * Normalize a gateway text field. Scholarly indexes hand back JATS/HTML markup
 * inside titles and abstracts (`<jats:p>`, `<p data-…>`), which would otherwise
 * reach the model verbatim, so tags are stripped before whitespace collapse.
 */
export function gatewayText(value: unknown, maxLength = MAX_TEXT_CHARS): string | undefined {
	if (typeof value !== "string") return undefined;
	const collapsed = value
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!collapsed) return undefined;
	return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`;
}

export function httpUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 2048) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

/** Append an item unless its URL was already collected. */
export function pushUnique<T extends { url: string }>(items: T[], seen: Set<string>, item: T): void {
	if (seen.has(item.url)) return;
	seen.add(item.url);
	items.push(item);
}
