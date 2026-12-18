/**
 * Page readers behind the Bifrost MCP gateway, for a URL the native reader
 * could not read (a transport failure, a refusal, a bot wall).
 *
 * The gateway hosts three readers with their own accounts and proxy pools:
 * Parallel `web_fetch`, Firecrawl `firecrawl_scrape` and Jina `read_url`.
 * They are tried in that order and the first one that returns page text wins.
 * Each runs in the gateway sandbox, which projects the reply down to the page
 * text under the 32 KiB `executeToolCode` return cap. A nested tool failure
 * arrives as a `tool_error` struct value, never as a raised error, so every
 * snippet checks for it before reading the reply.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { asRecord, callGatewayCode, toStarlark } from "./gateway/bifrost-mcp";

/** Bytes of page text a reader hands back; leaves room under the 32 KiB cap for JSON escaping. */
const CONTENT_BYTES = 20_000;
/** Firecrawl serves a cached scrape up to a day old instead of scraping again. */
const FIRECRAWL_MAX_AGE_MS = 86_400_000;

export interface GatewayPage {
	/** `Server.tool` that read the page. */
	tool: string;
	/** Result method name, e.g. `gateway-parallel`. */
	method: string;
	markdown: string;
	title?: string;
	url?: string;
	/** Whether the page text was cut to fit the gateway's return cap. */
	truncated: boolean;
}

export interface GatewayReadResult {
	page?: GatewayPage;
	/** One line per reader that ran and failed, in order. */
	failures: string[];
}

interface GatewayReader {
	tool: string;
	method: string;
	/** Starlark statements reading `url` into `r`, ending in `result = …`. */
	body: (url: string) => string[];
}

/** Starlark helper: `text` cut to `cap` bytes at a line break, so no UTF-8 sequence is split. */
const CUT = [
	"def cut(text, cap):",
	"    if len(text) <= cap:",
	"        return text",
	"    head = text[:cap]",
	'    nl = head.rfind("\\n")',
	"    return head[:nl] if nl > 0 else head",
];

/** Starlark lines turning a nested tool failure or a non-`kind` reply into an `error` result. */
function guard(kind: "dict" | "string"): string[] {
	return [
		'    if type(r) == "struct":',
		'        return {"error": str(r.error)}',
		`    if type(r) != "${kind}":`,
		'        return {"error": "unexpected reply: " + str(r)[:300]}',
	];
}

const READERS: readonly GatewayReader[] = [
	{
		tool: "Parallel.web_fetch",
		method: "gateway-parallel",
		body: url => [
			"def read(url, cap):",
			"    r = Parallel.web_fetch(urls=[url], full_content=True)",
			...guard("dict"),
			'    for e in r.get("errors") or []:',
			'        return {"error": e.get("error_type") or "error", "status": e.get("http_status_code")}',
			'    items = r.get("results") or []',
			"    if not items:",
			'        return {"error": "no result"}',
			"    it = items[0]",
			'    text = it.get("full_content") or "\\n\\n".join([x for x in it.get("excerpts") or [] if x])',
			'    return {"markdown": cut(text, cap), "total": len(text), "title": it.get("title") or "", "url": it.get("url") or url}',
			`result = read(${toStarlark(url)}, ${CONTENT_BYTES})`,
		],
	},
	{
		tool: "Firecrawl.firecrawl_scrape",
		method: "gateway-firecrawl",
		body: url => [
			"def read(url, cap):",
			`    r = Firecrawl.firecrawl_scrape(url=url, formats=["markdown"], onlyMainContent=True, maxAge=${FIRECRAWL_MAX_AGE_MS}, proxy="auto")`,
			...guard("dict"),
			'    meta = r.get("metadata") or {}',
			'    status = meta.get("statusCode")',
			"    if status and status >= 400:",
			'        return {"error": meta.get("error") or "error", "status": status}',
			'    text = r.get("markdown") or ""',
			'    return {"markdown": cut(text, cap), "total": len(text), "title": meta.get("title") or "", "url": meta.get("url") or meta.get("sourceURL") or url}',
			`result = read(${toStarlark(url)}, ${CONTENT_BYTES})`,
		],
	},
	{
		tool: "Jina_AI.read_url",
		method: "gateway-jina",
		// Jina answers a YAML document (`url`, `title`, `content`); it is parsed here, not in the sandbox.
		body: url => [
			"def read(url, cap):",
			"    r = Jina_AI.read_url(url=url)",
			...guard("string"),
			'    return {"yaml": cut(r, cap), "total": len(r)}',
			`result = read(${toStarlark(url)}, ${CONTENT_BYTES})`,
		],
	},
];

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Jina's `url`/`title`/`content` YAML document; the raw text when it does not parse as one. */
function parseJinaYaml(yaml: string): { markdown: string; title?: string; url?: string } {
	let record: Record<string, unknown> | null = null;
	try {
		record = asRecord(Bun.YAML.parse(yaml));
	} catch {
		record = null;
	}
	if (!record) return { markdown: yaml };
	return { markdown: text(record.content) ?? "", title: text(record.title), url: text(record.url) };
}

function parseReply(reader: GatewayReader, value: unknown): GatewayPage {
	const record = asRecord(value);
	if (!record) throw new Error("the gateway returned no page record");
	if (record.error !== undefined) {
		const status = typeof record.status === "number" ? ` (HTTP ${record.status})` : "";
		throw new Error(`${String(record.error).slice(0, 300)}${status}`);
	}
	const total = typeof record.total === "number" ? record.total : 0;
	const page =
		typeof record.yaml === "string"
			? parseJinaYaml(record.yaml)
			: { markdown: text(record.markdown) ?? "", title: text(record.title), url: text(record.url) };
	if (!page.markdown.trim()) throw new Error("no page text");
	const projected = typeof record.yaml === "string" ? record.yaml : String(record.markdown);
	return {
		tool: reader.tool,
		method: reader.method,
		...page,
		truncated: total > Buffer.byteLength(projected),
	};
}

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".corp"];

function privateIPv4(host: string): boolean {
	const parts = host.split(".").map(Number);
	if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
	const [a, b] = parts;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168)
	);
}

/**
 * Whether `url` may go to a third-party reader: a public http(s) host with no
 * credentials in the URL. An intranet, loopback or single-label host stays on
 * this machine.
 */
export function isGatewayReadable(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	if (parsed.username || parsed.password) return false;
	const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
	if (host.startsWith("[")) {
		const ip = host.slice(1, -1);
		// The URL parser writes an IPv4-mapped address in hex: `::ffff:c0a8:1` for 192.168.0.1.
		const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
		if (mapped) {
			const [high, low] = [Number.parseInt(mapped[1], 16), Number.parseInt(mapped[2], 16)];
			return !privateIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
		}
		return !(ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip));
	}
	if (host === "localhost" || !host.includes(".")) return false;
	if (PRIVATE_SUFFIXES.some(suffix => host.endsWith(suffix))) return false;
	return !privateIPv4(host);
}

/**
 * Read `url` through the gateway's readers in order until one returns page
 * text. All readers share `deadlineMs` (epoch milliseconds); a reader that
 * would start past it is skipped. Returns the page (or none) with a line per
 * failed reader. An abort stops the walk; the caller checks its signal.
 */
export async function readViaGateway(
	url: string,
	options: { signal?: AbortSignal; deadlineMs: number; fetch?: FetchImpl },
): Promise<GatewayReadResult> {
	const failures: string[] = [];
	for (const reader of READERS) {
		if (options.signal?.aborted) break;
		const timeoutMs = options.deadlineMs - Date.now();
		if (timeoutMs <= 0) {
			failures.push(`${reader.tool} skipped: the read timeout ran out`);
			break;
		}
		try {
			const value = await callGatewayCode([...CUT, ...reader.body(url)].join("\n"), {
				signal: options.signal,
				timeoutMs,
				fetch: options.fetch,
			});
			return { page: parseReply(reader, value), failures };
		} catch (error) {
			if (options.signal?.aborted) break;
			failures.push(`${reader.tool} failed: ${errorMessage(error)}`);
		}
	}
	return { failures };
}
