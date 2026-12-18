import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	buildToolCode,
	callGatewayTool,
	decodeToolResult,
	GatewayError,
	resolveGatewayConfig,
} from "@oh-my-pi/pi-coding-agent/web/gateway/bifrost-mcp";
import { __resetDirsFromEnvForTests, getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// The resolver falls back to the user mcp.json; keep the developer's own out of every test.
const isolatedAgentDir = TempDir.createSync("@pi-bifrost-mcp-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

/** The sandbox appends prose after the return value; decoding must survive it. */
const ENV_EPILOGUE = "\n\nEnvironment:\n  Available server keys: SerpAPI, Research, X_Tools\nNote: This is Starlark.";

function transcript(returnValue: string): string {
	return `Execution completed successfully.\nReturn value: ${returnValue}${ENV_EPILOGUE}`;
}

function rpcResponse(text: string): Response {
	return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

describe("Bifrost MCP gateway transport", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_URL;
		delete process.env.BIFROST_MCP_API_KEY;
	});

	it("keeps untrusted arguments inside the Starlark string literal", () => {
		const code = buildToolCode({
			server: "SerpAPI",
			tool: "search",
			args: {
				params: { q: 'quote " backslash \\ newline \n end' },
				flag: true,
				missing: undefined,
				nothing: null,
			},
		});

		// A raw quote/newline would terminate the literal and turn the rest into code.
		expect(code).toBe(
			'result = SerpAPI.search(params={"q": "quote \\" backslash \\\\ newline \\n end"}, flag=True, nothing=None)',
		);
		expect(code).not.toContain("missing");
	});

	it("decodes the return value and ignores the trailing sandbox prose", () => {
		expect(decodeToolResult(transcript('{"organic_results": [{"link": "https://a.test"}]}'))).toEqual({
			organic_results: [{ link: "https://a.test" }],
		});
		// Braces inside strings must not close the value early.
		expect(decodeToolResult(transcript('{"q": "a } b ] \\" c"}'))).toEqual({ q: 'a } b ] " c' });
		expect(decodeToolResult(transcript('"plain string result"'))).toBe("plain string result");
		expect(decodeToolResult(transcript("0"))).toBe(0);
	});

	it("peels the FastMCP result envelope and decodes JSON carried as text inside it", () => {
		// Research.search_papers: structured output nested one level down.
		expect(decodeToolResult(transcript('{"result": {"errors": {}, "papers": [{"title": "A"}]}}'))).toEqual({
			errors: {},
			papers: [{ title: "A" }],
		});
		// SerpAPI.search: a `str` return, so the JSON document arrives as text inside the envelope.
		const serp = JSON.stringify({
			result: JSON.stringify({ organic_results: [{ link: "https://a.test" }] }, null, 2),
		});
		expect(decodeToolResult(transcript(serp))).toEqual({ organic_results: [{ link: "https://a.test" }] });
		expect(decodeToolResult(transcript('{"result": [1, 2]}'))).toEqual([1, 2]);
		// Prose inside the envelope stays prose; only JSON text is decoded.
		expect(decodeToolResult(transcript('{"result": "Sign up and repeat your request."}'))).toBe(
			"Sign up and repeat your request.",
		);
		expect(decodeToolResult(transcript('{"result": "{not json"}'))).toBe("{not json");
		// A record that merely has a `result` field among others is the tool's own shape.
		expect(decodeToolResult(transcript('{"result": 1, "status": "ok"}'))).toEqual({ result: 1, status: "ok" });
	});

	it("fails loudly on the gateway's 32 KiB truncation wrapper instead of returning its fragment", async () => {
		// The shape the live gateway returns for a 40 KB result: the head of the serialized value as text.
		const wrapper = JSON.stringify({
			original_bytes: 40_013,
			text: '{"result":"{\\n  \\"organic_res',
			truncated: true,
		});
		const failure = await callGatewayTool(
			{ server: "SerpAPI", tool: "search", args: {} },
			{ fetch: async () => rpcResponse(transcript(wrapper)) },
		).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(GatewayError);
		expect((failure as GatewayError).message).toContain("truncated the tool result (40013 bytes");
	});

	it("treats a runtime-error transcript as a failure even though HTTP was 200", async () => {
		const failure = "Execution runtime error:\n\ncode.star:1:10: undefined: Nope\n\nHints:\nVariable not defined.";
		await expect(
			callGatewayTool({ server: "Nope", tool: "search", args: {} }, { fetch: async () => rpcResponse(failure) }),
		).rejects.toThrow(/Bifrost gateway tool failed: Execution runtime error/);
	});

	it("reads a result delivered as an SSE frame", async () => {
		const sse = `event: message\ndata: ${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: transcript('{"total": 3}') }] },
		})}\n\n`;
		const value = await callGatewayTool(
			{ server: "Research", tool: "search_papers", args: {} },
			{ fetch: async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } }) },
		);
		expect(value).toEqual({ total: 3 });
	});

	it("carries the HTTP status and body so callers can classify the failure", async () => {
		const body = JSON.stringify({ error: { message: "virtual key not found" } });
		const failure = await callGatewayTool(
			{ server: "SerpAPI", tool: "search", args: {} },
			{ fetch: async () => new Response(body, { status: 401 }) },
		).catch((cause: unknown) => cause);

		expect(failure).toBeInstanceOf(GatewayError);
		expect((failure as GatewayError).status).toBe(401);
		expect((failure as GatewayError).body).toContain("virtual key not found");
	});

	it("refuses to call an unconfigured gateway instead of issuing a request", async () => {
		delete process.env.BIFROST_MCP_API_KEY;
		await expect(
			callGatewayTool(
				{ server: "SerpAPI", tool: "search", args: {} },
				{
					fetch: async () => {
						throw new Error("must not be called");
					},
				},
			),
		).rejects.toThrow(/BIFROST_MCP_ENDPOINT and BIFROST_MCP_API_KEY/);
	});

	it("rejects an endpoint that is not http(s)", () => {
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://gateway.test/mcp", apiKey: "sk-bf-test" });
		process.env.BIFROST_MCP_ENDPOINT = "file:///etc/passwd";
		expect(resolveGatewayConfig()).toBeNull();
	});
});

describe("Bifrost MCP gateway config from mcp.json", () => {
	function writeMcpJson(servers: Record<string, unknown>): void {
		fs.writeFileSync(path.join(getAgentDir(), "mcp.json"), JSON.stringify({ mcpServers: servers }));
	}

	const GATEWAY_ENV = ["BIFROST_MCP_ENDPOINT", "BIFROST_MCP_URL", "BIFROST_MCP_API_KEY", "BIFROST_API_KEY"];

	// An agent `.env` may have loaded gateway vars at import; each test starts from none.
	beforeEach(() => {
		for (const name of GATEWAY_ENV) delete process.env[name];
	});

	afterEach(() => {
		for (const name of GATEWAY_ENV) delete process.env[name];
		fs.rmSync(path.join(getAgentDir(), "mcp.json"), { force: true });
	});

	it("uses the environment alone when it is set", () => {
		process.env.BIFROST_MCP_URL = "https://env.test/mcp";
		process.env.BIFROST_API_KEY = "sk-env";
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://env.test/mcp", apiKey: "sk-env" });
	});

	it("falls back to the bifrost server entry and strips the Bearer scheme", () => {
		writeMcpJson({
			other: { type: "http", url: "https://other.test/mcp", headers: { Authorization: "Bearer sk-other" } },
			bifrost: { type: "http", url: "https://file.test/mcp", headers: { Authorization: "bearer   sk-file" } },
		});
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://file.test/mcp", apiKey: "sk-file" });
	});

	it("accepts a bare token and a lower-case header name", () => {
		writeMcpJson({ bifrost: { url: "https://file.test/mcp", headers: { authorization: "sk-bare" } } });
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://file.test/mcp", apiKey: "sk-bare" });
	});

	it("prefers the environment per field over the file", () => {
		writeMcpJson({ bifrost: { url: "https://file.test/mcp", headers: { Authorization: "Bearer sk-file" } } });
		process.env.BIFROST_MCP_API_KEY = "sk-env";
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://file.test/mcp", apiKey: "sk-env" });
		process.env.BIFROST_MCP_ENDPOINT = "https://env.test/mcp";
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://env.test/mcp", apiKey: "sk-env" });
	});

	it("without a bifrost entry takes the first server whose URL ends in /mcp", () => {
		writeMcpJson({
			docs: { url: "https://docs.test/sse", headers: { Authorization: "Bearer sk-docs" } },
			gateway: { url: "https://gw.test/mcp/", headers: { Authorization: "Bearer sk-gw" } },
		});
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://gw.test/mcp/", apiKey: "sk-gw" });
	});

	it("is unconfigured without a file or without a gateway entry", () => {
		expect(resolveGatewayConfig()).toBeNull();
		writeMcpJson({ docs: { url: "https://docs.test/sse", headers: { Authorization: "Bearer sk-docs" } } });
		expect(resolveGatewayConfig()).toBeNull();
	});

	it("is unconfigured when the entry carries no Authorization header", () => {
		writeMcpJson({ bifrost: { url: "https://file.test/mcp" } });
		expect(resolveGatewayConfig()).toBeNull();
	});

	it("rejects a non-http(s) endpoint from the file", () => {
		writeMcpJson({ bifrost: { url: "file:///etc/passwd", headers: { Authorization: "Bearer sk-file" } } });
		expect(resolveGatewayConfig()).toBeNull();
	});
});
