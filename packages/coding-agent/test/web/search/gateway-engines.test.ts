/**
 * Gateway-backed search routing: X-only queries reach the gateway `x` engine
 * without native xAI, the gateway engines are chainable catalog models, and
 * `providers.gatewaySearch` turns any further gateway tool into a provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersGatewaySearch, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WebSearchTool, webSearchSchema } from "@oh-my-pi/pi-coding-agent/web/search";
import { parseGatewaySearchEngines } from "@oh-my-pi/pi-coding-agent/web/search/gateway-engines";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import {
	buildGatewayEngineCall,
	normalizeGatewayEngineResponse,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/gateway-engine";
import { xSearchReachable } from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import type { SearchProviderId } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// Gateway resolution falls back to the user mcp.json; keep the developer's own out of these tests.
const isolatedAgentDir = TempDir.createSync("@pi-gateway-engines-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

const GATEWAY_ENV = ["BIFROST_MCP_ENDPOINT", "BIFROST_MCP_URL", "BIFROST_MCP_API_KEY", "BIFROST_API_KEY"] as const;
const savedEnv = Object.fromEntries(GATEWAY_ENV.map(key => [key, process.env[key]]));

let sessionSettings: Settings;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let tool: WebSearchTool;

function configureGateway(): void {
	process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
	process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
}

function hit(id: SearchProviderId, explicitOnly = false): provider.SearchProvider {
	const url = id === "x" ? "https://x.com/jack/status/1" : `https://example.com/${id}`;
	return {
		id,
		label: id,
		isAvailable: () => !explicitOnly,
		isExplicitlyAvailable: () => true,
		isKeyless: () => false,
		search: vi.fn(async () => ({ provider: id, sources: [{ title: `${id} result`, url }] })),
	};
}

function mockProviders(providers: provider.SearchProvider[]) {
	return vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
		const match = providers.find(candidate => candidate.id === id);
		if (!match) throw new Error(`Unexpected provider: ${id}`);
		return match;
	});
}

function newTool(): WebSearchTool {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: sessionSettings,
		authStorage,
		modelRegistry,
	};
	return new WebSearchTool(session);
}

/** A JSON-RPC reply carrying `text` as the MCP tool output. */
function rpc(text: string, isError = false): Response {
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } }),
	);
}

function returnValue(value: unknown): Response {
	return rpc(`Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n\nEnvironment:\n  Note.`);
}

beforeEach(async () => {
	for (const key of GATEWAY_ENV) delete process.env[key];
	resetSettingsForTest();
	provider.setExcludedSearchProviders([]);
	sessionSettings = await Settings.init({ inMemory: true });
	sessionSettings.setModelRole("web", "web/brave");
	cfgRetryFallbackChains.set(sessionSettings, { web: [] });
	authStorage = createInMemoryAuthStorage();
	modelRegistry = new ModelRegistry(authStorage, undefined, {
		settings: sessionSettings,
		ignoreLocalModelConfig: true,
	});
	tool = newTool();
});

afterEach(() => {
	vi.restoreAllMocks();
	provider.setExcludedSearchProviders([]);
	resetSettingsForTest();
	authStorage.close();
	for (const key of GATEWAY_ENV) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

describe("X-only query routing", () => {
	it("routes from:/site:x.com queries to the gateway x engine when no xAI login exists", async () => {
		configureGateway();
		const lookup = mockProviders([hit("x", true), hit("brave")]);

		const result = await tool.execute("t", { query: "from:jack bitcoin" });

		expect(result.details?.response.provider).toBe("x");
		expect(lookup.mock.calls[0]?.[0]).toBe("x");
	});

	it("leaves the chain alone without a gateway, and when x is excluded", async () => {
		const lookup = mockProviders([hit("x", true), hit("brave")]);
		expect((await tool.execute("t", { query: "site:x.com launch" })).details?.response.provider).toBe("brave");

		configureGateway();
		provider.setExcludedSearchProviders(["x"]);
		expect((await tool.execute("t", { query: "site:x.com launch" })).details?.response.provider).toBe("brave");
		expect(lookup.mock.calls.map(([id]) => id)).not.toContain("x");
	});

	it("advertises the X operators once the gateway can serve them", () => {
		expect(xSearchReachable(modelRegistry)).toBe(false);
		configureGateway();
		expect(xSearchReachable(modelRegistry)).toBe(true);
		provider.setExcludedSearchProviders(["x"]);
		expect(xSearchReachable(modelRegistry)).toBe(false);
	});
});

describe("gateway engines in the catalog", () => {
	it.each(["serpapi", "papers", "x", "grok", "context7", "opera"] as const)(
		"runs web/%s from the configured chain",
		async id => {
			configureGateway();
			sessionSettings.setModelRole("web", `web/${id}`);
			const lookup = mockProviders([hit(id, id !== "serpapi"), hit("brave")]);

			const result = await tool.execute("t", { query: "anything" });

			expect(result.details?.response.provider).toBe(id);
			expect(lookup.mock.calls[0]?.[0]).toBe(id);
		},
	);
});

const ARXIV = {
	server: "Jina_AI",
	tool: "search_arxiv",
	label: "arXiv",
	description: "arXiv preprints",
	args: { query: "{query}", num: "{limit}", tbs: "{recency}" },
	results: { format: "records", date: "date" },
	maxResults: 5,
};

describe("providers.gatewaySearch validation", () => {
	it("admits a well-formed engine with defaults filled in", () => {
		const [engine] = parseGatewaySearchEngines({
			docs: { server: "Google", tool: "search", args: { q: "site:docs.rs {query}" } },
		});
		expect(engine).toMatchObject({
			id: "docs",
			label: "docs",
			maxResults: 10,
			results: { format: "json", title: "title", url: "url", snippet: "snippet" },
		});
	});

	it.each<[string, unknown, RegExp]>([
		["a built-in id", { brave: { ...ARXIV } }, /id is taken by a built-in/],
		[
			"a Starlark-unsafe server",
			{ a: { ...ARXIV, server: "Jina_AI.x(); evil" } },
			/server must be a gateway server name/,
		],
		["an unsafe argument name", { a: { ...ARXIV, args: { "q=1, x": "{query}" } } }, /argument names must match/],
		[
			"an unknown placeholder",
			{ a: { ...ARXIV, args: { query: "{query}", k: "{page}" } } },
			/unknown placeholder \{page\}/,
		],
		["no {query}", { a: { ...ARXIV, args: { num: "{limit}" } } }, /through a \{query\} placeholder/],
		["an embedded {limit}", { a: { ...ARXIV, args: { query: "{query} top {limit}" } } }, /must be the whole value/],
		[
			"a nested {recency}",
			{ a: { ...ARXIV, args: { query: "{query}", o: { t: "{recency}" } } } },
			/top-level argument/,
		],
		[
			"a built-in gateway tool",
			{ a: { ...ARXIV, server: "SerpAPI", tool: "search" } },
			/built-in "serpapi" provider/,
		],
		["an unknown key", { a: { ...ARXIV, endpoint: "https://x" } }, /endpoint is not a known key/],
		["an out-of-range maxResults", { a: { ...ARXIV, maxResults: 500 } }, /maxResults must be an integer/],
		["a dotted result path", { a: { ...ARXIV, results: { path: "data.items" } } }, /path must be a field name/],
	])("rejects %s", (_label, raw, message) => {
		expect(() => parseGatewaySearchEngines(raw)).toThrow(message);
	});

	it("refuses to store an invalid value", () => {
		expect(() => cfgProvidersGatewaySearch.set(sessionSettings, { brave: ARXIV })).toThrow(/taken by a built-in/);
	});
});

describe("configured gateway engine", () => {
	const engineOf = (raw: Record<string, unknown>) => parseGatewaySearchEngines({ arxiv: raw })[0]!;

	it("fills the argument template from the request", () => {
		const engine = engineOf({ ...ARXIV, args: { query: "{query}", num: "{limit}", tbs: "{recency}", hl: "en" } });
		const params = {
			query: "speculative decoding",
			limit: 99,
			authStorage,
			systemPrompt: "",
		} as unknown as SearchParams;
		expect(buildGatewayEngineCall(engine, params)).toEqual({
			numResults: 5,
			call: {
				server: "Jina_AI",
				tool: "search_arxiv",
				args: { query: "speculative decoding", num: 5, tbs: undefined, hl: "en" },
			},
		});
	});

	it("reads a hit array from a top-level field, including one delivered as JSON text", () => {
		const engine = engineOf({ ...ARXIV, results: { path: "items", url: "link", answer: "summary" } });
		const response = normalizeGatewayEngineResponse(
			engine,
			JSON.stringify({
				summary: "two hits",
				items: [{ title: "A", link: "https://a.test/" }, { link: "javascript:1" }],
			}),
			5,
		);
		expect(response).toMatchObject({ provider: "arxiv", answer: "two hits" });
		expect(response.sources).toEqual([expect.objectContaining({ title: "A", url: "https://a.test/" })]);
		expect(() => normalizeGatewayEngineResponse(engine, { error: "quota exceeded" }, 5)).toThrow(
			/arXiv failed: quota exceeded/,
		);
		expect(() => normalizeGatewayEngineResponse(engine, "plain prose", 5)).toThrow(/returned text instead/);
	});

	it("searches end to end through a fake gateway once its tool checks out", async () => {
		configureGateway();
		cfgProvidersGatewaySearch.override(sessionSettings, { arxiv: ARXIV });
		const posted: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
			const { name, arguments: args } = JSON.parse(String(init?.body)).params;
			posted.push(name);
			if (name === "readToolFile") {
				expect(args.fileName).toBe("servers/Jina_AI/search_arxiv.pyi");
				return rpc(
					"```python\n# Total lines: 2 (complete)\ndef search_arxiv(query: Any, num: int = None, tbs: str = None) -> dict:  # Search arXiv\n```",
				);
			}
			expect(args.code).toBe('result = Jina_AI.search_arxiv(query="speculative decoding", num=5)');
			return returnValue(
				'title: Fast Inference via Speculative Decoding\nurl: https://arxiv.org/pdf/2211.17192\nsnippet: We introduce speculative decoding\n  without changing outputs\ndate: "2022"\n\ntitle: no link here',
			);
		}) as typeof fetch);

		const fresh = newTool();
		expect(fresh.parameters({ query: "q", provider: "arxiv" })).not.toBeInstanceOf(type.errors);
		expect(webSearchSchema({ query: "q", provider: "arxiv" })).toBeInstanceOf(type.errors);

		const result = await fresh.execute("t", { query: "speculative decoding", provider: "arxiv" as never });

		expect(posted).toEqual(["readToolFile", "executeToolCode"]);
		expect(result.details?.error).toBeUndefined();
		expect(result.details?.response).toMatchObject({ provider: "arxiv", authMode: "bifrost-gateway" });
		expect(result.details?.response.sources).toEqual([
			expect.objectContaining({
				title: "Fast Inference via Speculative Decoding",
				url: "https://arxiv.org/pdf/2211.17192",
				snippet: "We introduce speculative decoding without changing outputs",
				publishedDate: "2022",
			}),
		]);
	});

	it("rejects an engine whose tool the gateway does not serve before calling it", async () => {
		configureGateway();
		cfgProvidersGatewaySearch.override(sessionSettings, { arxiv: { ...ARXIV, tool: "search_nothing" } });
		const posted: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
			posted.push(JSON.parse(String(init?.body)).params.name);
			return rpc("Tool 'search_nothing' not found in server 'Jina_AI'. Available tools in this server are: …", true);
		}) as typeof fetch);

		const result = await newTool().execute("t", { query: "anything", provider: "arxiv" as never });

		expect(posted).toEqual(["readToolFile"]);
		expect(result.details?.error).toContain("does not serve Jina_AI.search_nothing");
	});
});
