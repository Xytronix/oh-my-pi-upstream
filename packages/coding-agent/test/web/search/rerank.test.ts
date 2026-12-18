/**
 * Result ordering: a single natively ranked provider keeps its engine order, other single providers go through the
 * decision layer's evidence reranker, and a fan-out's merged list is ranked by Jina on the gateway first, then the
 * rerank role or a keyed Voyage rerank model, then the judge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type Api, type AuthStorage, judgmentResponseModelId, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as decisionRerank from "@oh-my-pi/pi-coding-agent/decision/rerank";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchProviderId, SearchSource } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const GATEWAY = "https://gateway.test/mcp";

/**
 * `Jina_AI.sort_by_relevance` as the gateway returned it on 2026-12-06 (three documents, top_n=3): YAML-style
 * blocks, most relevant first, with the document echoed and indented.
 */
const JINA_FIXTURE =
	"index: 0\nrelevance_score: 0.62898842\ndocument:\n  text: Bun is a fast JavaScript runtime written in Zig ngn7wxu\n\nindex: 2\nrelevance_score: 0.15425541\ndocument:\n  text: Node.js is a JavaScript runtime built on V8\n\nindex: 1\nrelevance_score: -0.12139502\ndocument:\n  text: Bananas are yellow fruit rich in potassium";

const JUDGE: Model<Api> = buildModel({
	id: "jev-latest",
	name: "Hosted jev",
	api: "typesafe",
	provider: "rerank-judge",
	baseUrl: "https://jev.example.test",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

function rerankModel(providerId: string, id: string, baseUrl: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openrouter-rerank",
		provider: providerId,
		baseUrl,
		kind: "rerank",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 0,
	});
}

const VOYAGE = rerankModel("voyage-route", "rerank-3-lite", "https://voyage.example.test/v1");
const ROLE = rerankModel("role-route", "rerank-2.5", "https://role.example.test/v1");

const GATEWAY_ENV = ["BIFROST_MCP_ENDPOINT", "BIFROST_MCP_URL", "BIFROST_MCP_API_KEY", "BIFROST_API_KEY"] as const;
let savedEnv: Record<string, string | undefined>;
let sessionSettings: Settings;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let tool: WebSearchTool;

function returning(id: SearchProviderId, sources: SearchSource[]): provider.SearchProvider {
	return {
		id,
		label: id,
		isAvailable: () => true,
		isExplicitlyAvailable: () => true,
		isKeyless: () => false,
		search: vi.fn(async () => ({ provider: id, sources })),
	};
}

function mockProviders(providers: provider.SearchProvider[]) {
	return vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
		const match = providers.find(candidate => candidate.id === id);
		if (!match) throw new Error(`Unexpected provider: ${id}`);
		return match;
	});
}

function urls(result: { details?: { response: { sources: SearchSource[] } } }): string[] {
	return result.details?.response.sources.map(source => source.url) ?? [];
}

function enableGateway() {
	process.env.BIFROST_MCP_ENDPOINT = GATEWAY;
	process.env.BIFROST_MCP_API_KEY = "gateway-key";
}

/** A gateway sandbox reply returning `value` as the Starlark `result`. */
function gatewayReply(value: unknown): Response {
	return Response.json({
		jsonrpc: "2.0",
		id: 1,
		result: {
			content: [{ type: "text", text: `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}` }],
		},
	});
}

interface Routes {
	gateway?: (code: string) => Response;
	/** Relevance per document for a rerank model, keyed by base URL. */
	rerank?: Record<string, (document: string) => number>;
	judge?: (url: string) => number;
}

/** Routes every outbound request: gateway sandbox, rerank `/rerank` endpoints, and the judge. */
function route(routes: Routes) {
	const calls = { gateway: [] as string[], rerank: [] as string[], judge: 0 };
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const target = String(input);
		if (target === GATEWAY && routes.gateway) {
			const body = JSON.parse(String(init?.body)) as { params: { arguments: { code: string } } };
			calls.gateway.push(body.params.arguments.code);
			return routes.gateway(body.params.arguments.code);
		}
		for (const [baseUrl, score] of Object.entries(routes.rerank ?? {})) {
			if (target !== `${baseUrl}/rerank`) continue;
			calls.rerank.push(baseUrl);
			const body = JSON.parse(String(init?.body)) as { documents: string[] };
			return Response.json({
				results: body.documents.map((document, index) => ({ index, relevance_score: score(document) })),
			});
		}
		if (target.startsWith(JUDGE.baseUrl) && routes.judge) {
			calls.judge++;
			const body = JSON.parse(String(init?.body)) as {
				state: { results: Record<string, string> };
				questions: Record<string, unknown>;
			};
			const answers: Record<string, unknown> = {};
			for (const key of Object.keys(body.questions)) {
				const url = body.state.results[key]!.split("\n").at(-1)!;
				answers[key] = { type: "noul", noul: routes.judge(url) };
			}
			return Response.json({
				model: judgmentResponseModelId(JUDGE),
				answers,
				usage: { input_tokens: 10, output_tokens: 1 },
			});
		}
		throw new Error(`Unexpected fetch: ${target}`);
	}) as typeof fetch);
	return calls;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(GATEWAY_ENV.map(name => [name, process.env[name]]));
	for (const name of GATEWAY_ENV) delete process.env[name];
	resetSettingsForTest();
	provider.setExcludedSearchProviders([]);
	sessionSettings = await Settings.init({ inMemory: true });
	sessionSettings.setModelRole("web", "web/brave");
	sessionSettings.setModelRole("judge", `${JUDGE.provider}/${JUDGE.id}`);
	cfgRetryFallbackChains.set(sessionSettings, { web: ["web/mojeek"] });
	authStorage = createInMemoryAuthStorage();
	for (const id of [JUDGE.provider, VOYAGE.provider, ROLE.provider])
		await authStorage.credentials.set(id, { type: "api_key", key: `${id}-key`, source: "login" });
	modelRegistry = new ModelRegistry(authStorage, undefined, {
		settings: sessionSettings,
		ignoreLocalModelConfig: true,
	});
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation((...args) => [
		...getAvailable(...args),
		JUDGE,
		VOYAGE,
		ROLE,
	]);
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: sessionSettings,
		authStorage,
		modelRegistry,
	};
	tool = new WebSearchTool(session);
});

afterEach(() => {
	vi.restoreAllMocks();
	provider.setExcludedSearchProviders([]);
	resetSettingsForTest();
	authStorage.close();
	for (const name of GATEWAY_ENV) {
		const value = savedEnv[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

describe("web_search single-provider ordering", () => {
	const engineOrder = [
		{ title: "First", url: "https://first.example", snippet: "top hit" },
		{ title: "Second", url: "https://second.example", snippet: "next hit" },
		{ title: "Third", url: "https://third.example", snippet: "last hit" },
	];

	it("keeps a natively ranked provider's order without asking the evidence reranker", async () => {
		const reranked = vi
			.spyOn(decisionRerank, "rerankEvidence")
			.mockImplementation(async items => [...items].reverse());
		mockProviders([returning("brave", engineOrder)]);

		const result = await tool.execute("call", { query: "q", provider: "brave" });

		expect(urls(result)).toEqual(["https://first.example", "https://second.example", "https://third.example"]);
		expect(reranked).not.toHaveBeenCalled();
	});

	it("orders a provider without native ranking through the evidence reranker", async () => {
		const reranked = vi
			.spyOn(decisionRerank, "rerankEvidence")
			.mockImplementation(async items => [...items].reverse());
		mockProviders([returning("duckduckgo", engineOrder)]);

		const result = await tool.execute("call", { query: "q", provider: "duckduckgo" });

		expect(urls(result)).toEqual(["https://third.example", "https://second.example", "https://first.example"]);
		expect(reranked).toHaveBeenCalledTimes(1);
	});
});

describe("web_search fan-out rerank stages", () => {
	// Merge order: shared, weak, strong.
	const braveSources = [
		{ title: "Weak", url: "https://weak.example", snippet: "keyword soup" },
		{ title: "Shared", url: "https://shared.example" },
	];
	const kagiSources = [
		{ title: "Shared", url: "https://shared.example" },
		{ title: "Strong", url: "https://strong.example", snippet: "the answer" },
	];
	const byUrl = (scores: Record<string, number>) => (document: string) =>
		scores[Object.keys(scores).find(url => document.includes(url))!]!;
	const judgeScores: Record<string, number> = {
		"https://weak.example": 0.9,
		"https://shared.example": 0.5,
		"https://strong.example": 0.1,
	};

	it("ranks with Jina on the gateway before any rerank model or judge", async () => {
		enableGateway();
		const calls = route({
			gateway: () => gatewayReply(JINA_FIXTURE),
			rerank: { [VOYAGE.baseUrl]: () => 0.5 },
			judge: url => judgeScores[url]!,
		});
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "what is the answer", provider: ["brave", "kagi"] });

		// The fixture ranks document 0, then 2, then 1.
		expect(urls(result)).toEqual(["https://shared.example", "https://strong.example", "https://weak.example"]);
		expect(result.details?.fanout).toMatchObject({ order: "judge", judge: "jina-reranker" });
		expect(calls.gateway).toHaveLength(1);
		expect(calls.gateway[0]).toContain("Jina_AI.sort_by_relevance(");
		expect(calls.rerank).toHaveLength(0);
		expect(calls.judge).toBe(0);
	});

	it("falls through to a keyed Voyage rerank model when Jina's ranking is incomplete", async () => {
		enableGateway();
		const calls = route({
			gateway: () => gatewayReply("index: 0\nrelevance_score: 0.9\ndocument:\n  text: only one"),
			rerank: {
				[VOYAGE.baseUrl]: byUrl({
					"https://weak.example": 0.2,
					"https://shared.example": 0.3,
					"https://strong.example": 0.95,
				}),
			},
			judge: url => judgeScores[url]!,
		});
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });

		expect(urls(result)).toEqual(["https://strong.example", "https://shared.example", "https://weak.example"]);
		expect(result.details?.fanout).toMatchObject({ order: "judge", judge: "voyage-route/rerank-3-lite" });
		expect(calls.judge).toBe(0);
	});

	it("uses the configured rerank role instead of Voyage when the gateway call fails", async () => {
		enableGateway();
		sessionSettings.setModelRole("rerank", `${ROLE.provider}/${ROLE.id}`);
		const calls = route({
			gateway: () => new Response("upstream down", { status: 502 }),
			rerank: {
				[ROLE.baseUrl]: byUrl({
					"https://weak.example": 0.1,
					"https://shared.example": 0.8,
					"https://strong.example": 0.4,
				}),
				[VOYAGE.baseUrl]: () => 0.5,
			},
			judge: url => judgeScores[url]!,
		});
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });

		expect(urls(result)).toEqual(["https://shared.example", "https://strong.example", "https://weak.example"]);
		expect(result.details?.fanout).toMatchObject({ order: "judge", judge: "role-route/rerank-2.5" });
		expect(calls.rerank).toEqual([ROLE.baseUrl]);
		expect(calls.judge).toBe(0);
	});

	it("falls back to the judge when no cross-encoder returns a complete ranking", async () => {
		enableGateway();
		const calls = route({
			gateway: () => gatewayReply("Error: Jina rerank quota exhausted"),
			rerank: { [VOYAGE.baseUrl]: () => Number.NaN },
			judge: url => judgeScores[url]!,
		});
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });

		expect(urls(result)).toEqual(["https://weak.example", "https://shared.example", "https://strong.example"]);
		expect(result.details?.fanout).toMatchObject({ order: "judge", judge: judgmentResponseModelId(JUDGE) });
		expect(calls.gateway).toHaveLength(1);
		expect(calls.rerank).toEqual([VOYAGE.baseUrl]);
		expect(calls.judge).toBe(1);
	});
});
