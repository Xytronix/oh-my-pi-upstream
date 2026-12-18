import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { isGatewayReadable } from "@oh-my-pi/pi-coding-agent/web/gateway-reader";
import { mockFetch } from "../helpers/fetch-mock";
import { toolSession } from "../helpers/ucodingagen7";

const GATEWAY_ENV = ["BIFROST_MCP_ENDPOINT", "BIFROST_MCP_URL", "BIFROST_MCP_API_KEY", "BIFROST_API_KEY"] as const;

function gatewayReply(value: unknown): Response {
	const text = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}`;
	return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
}

function makeSession(fetch: FetchImpl, settings: Record<string, unknown> = {}): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-gateway-reader-artifacts");
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(artifactsDir, "test.log") }),
		settings: Settings.isolated({ "fetch.enabled": true, "providers.webKeyless": false, ...settings }),
		fetch,
	});
}

type Readers = Partial<Record<"Parallel.web_fetch" | "Firecrawl.firecrawl_scrape" | "Jina_AI.read_url", unknown>>;

/** A transport whose page host answers `pageStatus` and whose gateway answers each reader from `readers`. */
function transport(pageStatus: number, readers: Readers) {
	const codes: string[] = [];
	const fetch = mockFetch((input, init) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		if (url.host === "gateway.test") {
			const code: string = JSON.parse(String(init?.body)).params.arguments.code;
			codes.push(code);
			const tool = (Object.keys(readers) as Array<keyof Readers>).find(name => code.includes(`${name}(`));
			if (!tool) return new Response("no such reader", { status: 500 });
			return gatewayReply(readers[tool]);
		}
		return new Response("refused", { status: pageStatus, headers: { "content-type": "text/plain" } });
	});
	return { fetch, codes };
}

async function read(target: string, fetch: FetchImpl, settings?: Record<string, unknown>) {
	const result = await new ReadTool(makeSession(fetch, settings)).execute("call", { path: target });
	return {
		method: result.details?.method,
		notes: result.details?.notes?.join("\n") ?? "",
		text: result.content.find(block => block.type === "text")?.text ?? "",
	};
}

const ARTICLE = `# Refused post\n\n${"The page text the gateway reader recovered from a refusing site. ".repeat(3)}`;

describe("read URL through the gateway readers after a failed native read", () => {
	beforeEach(() => {
		for (const name of GATEWAY_ENV) delete process.env[name];
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});
	afterEach(() => {
		for (const name of GATEWAY_ENV) delete process.env[name];
	});

	it("returns Parallel's full page text when the site refuses the native fetch", async () => {
		const { fetch, codes } = transport(403, {
			"Parallel.web_fetch": {
				markdown: ARTICLE,
				total: ARTICLE.length,
				title: "Refused post",
				url: "https://news.example/post",
			},
		});

		const result = await read("https://news.example/post", fetch);

		expect(result.method).toBe("gateway-parallel");
		expect(result.text).toContain("The page text the gateway reader recovered");
		expect(result.notes).toContain(
			"Read via Parallel.web_fetch (Bifrost gateway) after the native reader failed (HTTP 403)",
		);
		expect(codes).toHaveLength(1);
		expect(codes[0]).toContain("Parallel.web_fetch(urls=[url], full_content=True)");
		expect(codes[0]).toContain('read("https://news.example/post", ');
	});

	it("falls through failing readers to Jina and unfolds its YAML page", async () => {
		const yaml = [
			"url: https://news.example/post",
			"title: Refused post",
			"content: >-",
			"  # Refused post",
			"",
			"",
			"  The first paragraph wraps",
			"  onto a second line.",
		].join("\n");
		const { fetch, codes } = transport(403, {
			"Parallel.web_fetch": { error: "connect_error", status: null },
			"Firecrawl.firecrawl_scrape": { error: "Forbidden", status: 403 },
			"Jina_AI.read_url": { yaml, total: yaml.length },
		});

		const result = await read("https://news.example/post", fetch);

		expect(result.method).toBe("gateway-jina");
		expect(result.text).toContain("# Refused post\n\nThe first paragraph wraps onto a second line.");
		expect(result.notes).toContain("Parallel.web_fetch failed: connect_error");
		expect(result.notes).toContain("Firecrawl.firecrawl_scrape failed: Forbidden (HTTP 403)");
		expect(codes[1]).toContain('formats=["markdown"], onlyMainContent=True, maxAge=86400000, proxy="auto"');
	});

	it("keeps the failed result, with each reader's failure, when no gateway reader gets the page", async () => {
		const { fetch } = transport(403, {
			"Parallel.web_fetch": { error: "no result" },
			"Firecrawl.firecrawl_scrape": { markdown: "", total: 0 },
			"Jina_AI.read_url": { yaml: 'url: https://news.example/post\ntitle: ""\ncontent: ""', total: 50 },
		});

		const result = await read("https://news.example/post", fetch);

		expect(result.method).toBe("failed");
		expect(result.notes).toContain("Failed to fetch URL (HTTP 403)");
		expect(result.notes).toContain("Parallel.web_fetch failed: no result");
		expect(result.notes).toContain("Firecrawl.firecrawl_scrape failed: no page text");
		expect(result.notes).toContain("Jina_AI.read_url failed: no page text");
	});

	it.each([
		{ name: "a missing page", target: "https://news.example/gone", status: 404, settings: {} },
		{ name: "an intranet host", target: "http://192.168.1.20/admin", status: 403, settings: {} },
		{ name: "a single-label host", target: "http://wiki/page", status: 403, settings: {} },
		{
			name: "local-only fetching",
			target: "https://news.example/post",
			status: 403,
			settings: { "providers.fetch": "local" },
		},
	])("does not send $name to the gateway", async ({ target, status, settings }) => {
		const { fetch, codes } = transport(status, { "Parallel.web_fetch": { markdown: ARTICLE, total: 10 } });

		const result = await read(target, fetch, settings);

		expect(result.method).toBe("failed");
		expect(codes).toEqual([]);
	});
});

describe("gateway reader host policy", () => {
	it.each([
		["https://news.example/post", true],
		["https://93.184.216.34/", true],
		["http://localhost:3000/", false],
		["http://127.0.0.1/", false],
		["http://10.1.2.3/", false],
		["http://172.20.0.5/", false],
		["http://169.254.169.254/latest/meta-data", false],
		["http://[::1]/", false],
		["http://[fd00::1]/", false],
		["http://[::ffff:192.168.0.1]/", false],
		["https://printer.local/", false],
		["https://build.internal/", false],
		["https://user:secret@news.example/", false],
	])("%s readable: %p", (url, readable) => {
		expect(isGatewayReadable(url)).toBe(readable);
	});
});
