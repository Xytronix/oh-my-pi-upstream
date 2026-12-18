/**
 * `web_search` with an array-valued `provider`: every listed provider is queried in parallel, results merge by
 * canonical URL, failures become notes, and the merged list is judge-ranked through the rank endpoint's
 * `search-results` purpose unless reranking is off or unavailable.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type Api, type AuthStorage, judgmentResponseModelId, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type } from "@oh-my-pi/omptype";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgProvidersSearchRerankEnabled,
	cfgProvidersSearchRerankTokenFile,
	cfgProvidersSearchRerankUrl,
	cfgProvidersWebSearchTimeoutSeconds,
	cfgRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WebSearchTool, webSearchSchema } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import type { SearchProviderId, SearchResponse, SearchSource } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

// Gateway resolution falls back to the user mcp.json, and an agent `.env` may have loaded gateway
// vars at import; keep the developer's own gateway out of these tests.
const GATEWAY_ENV = ["BIFROST_MCP_ENDPOINT", "BIFROST_MCP_URL", "BIFROST_MCP_API_KEY", "BIFROST_API_KEY"] as const;
const savedGatewayEnv = Object.fromEntries(GATEWAY_ENV.map(key => [key, process.env[key]]));
const isolatedAgentDir = TempDir.createSync("@pi-search-fanout-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => {
	setAgentDir(isolatedAgentDir.path());
	for (const key of GATEWAY_ENV) delete process.env[key];
});
afterAll(async () => {
	for (const key of GATEWAY_ENV) {
		if (savedGatewayEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedGatewayEnv[key];
	}
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

const JUDGE: Model<Api> = buildModel({
	id: "jev-latest",
	name: "Hosted jev",
	api: "typesafe",
	provider: "fanout-judge",
	baseUrl: "https://jev.example.test",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

let sessionSettings: Settings;
let authStorage: AuthStorage;
let tool: WebSearchTool;
let modelRegistry: ModelRegistry;

function fakeProvider(
	id: SearchProviderId,
	behaviour: (params: SearchParams) => Promise<SearchResponse>,
): provider.SearchProvider {
	return {
		id,
		label: id,
		isAvailable: () => true,
		isExplicitlyAvailable: () => true,
		isKeyless: () => false,
		search: vi.fn(behaviour),
	};
}

function returning(id: SearchProviderId, sources: SearchSource[]): provider.SearchProvider {
	return fakeProvider(id, async () => ({ provider: id, sources }));
}

function mockProviders(providers: provider.SearchProvider[]) {
	return vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
		const match = providers.find(candidate => candidate.id === id);
		if (!match) throw new Error(`Unexpected provider: ${id}`);
		return match;
	});
}

function text(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map(part => part.text ?? "").join("");
}

/** Registers the fake judge as this session's `judge` role and answers its requests with `score(url)` per result. */
function judgeScoring(score: (url: string) => number, status = 200) {
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation((...args) => [...getAvailable(...args), JUDGE]);
	sessionSettings.setModelRole("judge", `${JUDGE.provider}/${JUDGE.id}`);
	const requests: Record<string, unknown>[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		if (!String(input).startsWith(JUDGE.baseUrl)) throw new Error(`Unexpected fetch: ${input}`);
		const body = JSON.parse(String(init?.body)) as {
			state: { results: Record<string, string> };
			questions: Record<string, unknown>;
		};
		requests.push(body);
		if (status !== 200) return new Response("judge down", { status });
		const answers: Record<string, unknown> = {};
		for (const key of Object.keys(body.questions)) {
			const url = body.state.results[key]!.split("\n").at(-1)!;
			answers[key] = { type: "noul", noul: score(url) };
		}
		return Response.json({
			model: judgmentResponseModelId(JUDGE),
			answers,
			usage: { input_tokens: 10, output_tokens: 1 },
		});
	}) as typeof fetch);
	return requests;
}

beforeEach(async () => {
	resetSettingsForTest();
	provider.setExcludedSearchProviders([]);
	sessionSettings = await Settings.init({ inMemory: true });
	sessionSettings.setModelRole("web", "web/brave");
	cfgRetryFallbackChains.set(sessionSettings, { web: ["web/mojeek"] });
	authStorage = createInMemoryAuthStorage();
	await authStorage.credentials.set(JUDGE.provider, { type: "api_key", key: "judge-key", source: "login" });
	modelRegistry = new ModelRegistry(authStorage, undefined, {
		settings: sessionSettings,
		ignoreLocalModelConfig: true,
	});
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
});

describe("web_search provider array schema", () => {
	it("accepts a provider array and a rerank flag, and refuses auto, unknown ids, and an empty array", () => {
		expect(webSearchSchema({ query: "q", provider: ["brave", "exa"], rerank: false })).toMatchObject({
			provider: ["brave", "exa"],
			rerank: false,
		});
		expect(webSearchSchema({ query: "q", provider: "brave" })).toMatchObject({ provider: "brave" });
		for (const invalid of [["brave", "auto"], ["brave", "not-a-provider"], []])
			expect(webSearchSchema({ query: "q", provider: invalid })).toBeInstanceOf(type.errors);
	});
});

describe("web_search provider fan-out", () => {
	it("queries every provider concurrently and merges duplicates across canonical URL variants", async () => {
		const kagiStarted = Promise.withResolvers<void>();
		// Brave answers only once Kagi's search has started: a sequential walk would deadlock here.
		const brave = fakeProvider("brave", async () => {
			await kagiStarted.promise;
			return {
				provider: "brave",
				sources: [
					{ title: "Only Brave", url: "https://brave-only.example/a" },
					{ title: "Shared", url: "https://www.shared.example/page/", snippet: "short" },
				],
			};
		});
		const kagi = fakeProvider("kagi", async () => {
			kagiStarted.resolve();
			return {
				provider: "kagi",
				sources: [
					{ title: "Shared page", url: "https://shared.example/page", snippet: "the longer snippet" },
					{ title: "Only Kagi", url: "https://kagi-only.example/b" },
				],
			};
		});
		mockProviders([brave, kagi]);

		const result = await tool.execute("call", { query: "anything", provider: ["brave", "kagi"], rerank: false });

		expect(result.details?.error).toBeUndefined();
		// Consensus first; the shared URL keeps its best-ranked title and the longest snippet.
		expect(result.details?.response.sources).toEqual([
			{ title: "Shared page", url: "https://shared.example/page", snippet: "the longer snippet" },
			{ title: "Only Brave", url: "https://brave-only.example/a" },
			{ title: "Only Kagi", url: "https://kagi-only.example/b" },
		]);
		expect(result.details?.fanout).toEqual({ providers: ["brave", "kagi"], order: "merge" });
		expect(text(result)).toContain("Note: merged 3 results from 2 providers (Brave, Kagi)");
		expect(text(result)).not.toContain("judge-ranked");
	});

	it("reports a failing provider as a note and still returns the others' results", async () => {
		const brave = returning("brave", [{ title: "Brave hit", url: "https://brave.example" }]);
		const kagi = fakeProvider("kagi", async () => {
			throw new Error("kagi exploded");
		});
		mockProviders([brave, kagi]);

		const result = await tool.execute("call", { query: "anything", provider: ["brave", "kagi"] });

		expect(result.details?.error).toBeUndefined();
		expect(result.details?.response.sources).toEqual([{ title: "Brave hit", url: "https://brave.example" }]);
		expect(result.details?.failures).toEqual([
			expect.objectContaining({ provider: "kagi", reason: "kagi exploded" }),
		]);
		expect(text(result)).toContain("Note: kagi failed: kagi exploded");
		// One provider contributed sources: nothing to judge across providers.
		expect(result.details?.fanout).toEqual({ providers: ["brave"], order: "merge" });
	});

	it("fails only when every provider fails, naming each", async () => {
		mockProviders([
			fakeProvider("brave", async () => {
				throw new Error("brave down");
			}),
			fakeProvider("kagi", async () => {
				throw new Error("kagi down");
			}),
		]);

		const result = await tool.execute("call", { query: "anything", provider: ["brave", "kagi"] });

		expect(result.details?.error).toBe(
			"All requested web search providers failed: brave: brave down; kagi: kagi down",
		);
		expect(text(result)).toStartWith("Error: ");
	});

	it("gives up on a provider that ignores its abort signal past the per-provider timeout", async () => {
		cfgProvidersWebSearchTimeoutSeconds.set(sessionSettings, 0.05);
		const stalled = fakeProvider("kagi", () => Promise.withResolvers<never>().promise);
		mockProviders([returning("brave", [{ title: "Brave hit", url: "https://brave.example" }]), stalled]);

		const result = await tool.execute("call", { query: "anything", provider: ["brave", "kagi"] });

		expect(result.details?.response.sources).toHaveLength(1);
		expect(text(result)).toContain("Note: Kagi failed: timed out after 0.05s");
	});

	it("treats a one-provider array as that provider alone, never fanning out or reranking", async () => {
		const requests = judgeScoring(() => 0.5);
		const brave = returning("brave", [
			{ title: "A", url: "https://a.example" },
			{ title: "B", url: "https://b.example" },
		]);
		mockProviders([brave]);

		const result = await tool.execute("call", { query: "anything", provider: ["brave", "brave"], rerank: true });

		expect(result.details?.fanout).toBeUndefined();
		expect(result.details?.response.provider).toBe("brave");
		expect(requests).toHaveLength(0);
	});

	it("refuses an excluded provider inside the array as a note while the rest answer", async () => {
		provider.setExcludedSearchProviders(["kagi"]);
		const kagi = returning("kagi", [{ title: "never", url: "https://never.example" }]);
		mockProviders([returning("brave", [{ title: "Brave hit", url: "https://brave.example" }]), kagi]);

		const result = await tool.execute("call", { query: "anything", provider: ["brave", "kagi"] });

		expect(kagi.search).not.toHaveBeenCalled();
		expect(text(result)).toContain("excluded by providers.webSearchExclude");
		expect(result.details?.response.sources).toEqual([{ title: "Brave hit", url: "https://brave.example" }]);
	});
});

describe("web_search fan-out reranking", () => {
	const braveSources = [
		{ title: "Weak", url: "https://weak.example", snippet: "keyword soup" },
		{ title: "Shared", url: "https://shared.example" },
	];
	const kagiSources = [
		{ title: "Shared", url: "https://shared.example" },
		{ title: "Strong", url: "https://strong.example", snippet: "the answer" },
	];
	const scores: Record<string, number> = {
		"https://weak.example": 0.1,
		"https://shared.example": 0.5,
		"https://strong.example": 0.9,
	};

	it("orders the merged results by the judge's search-results scores", async () => {
		const requests = judgeScoring(url => scores[url]!);
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "what is the answer", provider: ["brave", "kagi"] });

		expect(result.details?.response.sources.map(source => source.url)).toEqual([
			"https://strong.example",
			"https://shared.example",
			"https://weak.example",
		]);
		expect(result.details?.fanout).toEqual({
			providers: ["brave", "kagi"],
			order: "judge",
			judge: judgmentResponseModelId(JUDGE),
		});
		expect(text(result)).toContain("Note: merged 3 results from 2 providers (Brave, Kagi), judge-ranked");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			state: {
				task: "what is the answer",
				results: { r00: "Shared\nhttps://shared.example", r01: "Weak\nkeyword soup\nhttps://weak.example" },
			},
			questions: { r00: { type: "noul", instructions: "Result r00: how relevant and useful is it for the query?" } },
		});
	});

	it("keeps the merge order when reranking is off by setting, and lets the call override it", async () => {
		const requests = judgeScoring(url => scores[url]!);
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);
		cfgProvidersSearchRerankEnabled.set(sessionSettings, false);

		const off = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });
		expect(off.details?.response.sources.map(source => source.url)).toEqual([
			"https://shared.example",
			"https://weak.example",
			"https://strong.example",
		]);
		expect(off.details?.fanout?.order).toBe("merge");
		expect(requests).toHaveLength(0);

		const on = await tool.execute("call", { query: "q", provider: ["brave", "kagi"], rerank: true });
		expect(on.details?.fanout?.order).toBe("judge");
		expect(on.details?.response.sources[0]!.url).toBe("https://strong.example");
	});

	it("returns the merge order with a rerank-unavailable note when the judge fails", async () => {
		judgeScoring(() => 0.5, 500);
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });

		expect(result.details?.error).toBeUndefined();
		expect(result.details?.response.sources.map(source => source.url)).toEqual([
			"https://shared.example",
			"https://weak.example",
			"https://strong.example",
		]);
		expect(result.details?.fanout).toMatchObject({ order: "merge", rerankError: expect.stringContaining("503") });
		expect(text(result)).toContain("rerank unavailable (rank endpoint answered 503");
		expect(text(result)).toContain("merge order kept");
	});

	it("caps the ranked union at the requested result count", async () => {
		judgeScoring(url => scores[url]!);
		mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

		const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"], limit: 1 });

		expect(result.details?.response.sources.map(source => source.url)).toEqual(["https://strong.example"]);
	});

	describe("through a configured rank endpoint", () => {
		let temp: TempDir;
		let server: Bun.Server<undefined> | undefined;

		beforeEach(async () => {
			temp = TempDir.createSync("@search-rerank-");
			const tokenFile = path.join(temp.path(), "judgment-rank.token");
			await Bun.write(tokenFile, "rank-token\n");
			cfgProvidersSearchRerankTokenFile.set(sessionSettings, tokenFile);
		});

		afterEach(async () => {
			await server?.stop(true);
			server = undefined;
			temp.removeSync();
		});

		it("posts the search-results request with the configured rank token", async () => {
			const received: { auth: string | null; body: Record<string, unknown> }[] = [];
			server = Bun.serve({
				port: 0,
				async fetch(request) {
					const body = (await request.json()) as { items: { id: string; text: string }[] };
					received.push({ auth: request.headers.get("authorization"), body });
					return Response.json({
						version: 1,
						scores: Object.fromEntries(body.items.map(item => [item.id, scores[item.text.split("\n").at(-1)!]])),
						model: "pplx-decider",
					});
				},
			});
			cfgProvidersSearchRerankUrl.set(sessionSettings, `http://127.0.0.1:${server.port}/internal/judgment/rank`);
			mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

			const result = await tool.execute("call", { query: "q", recency: "week", provider: ["brave", "kagi"] });

			expect(result.details?.fanout).toMatchObject({ order: "judge", judge: "pplx-decider" });
			expect(result.details?.response.sources[0]!.url).toBe("https://strong.example");
			expect(received).toHaveLength(1);
			expect(received[0]!.auth).toBe("Bearer rank-token");
			expect(received[0]!.body).toMatchObject({
				version: 1,
				purpose: "search-results",
				query: "q",
				context: { recency: "week" },
			});
			// The judge gets what the cross-encoder stages left of the shared rank budget.
			const budgetMs = received[0]!.body.budgetMs;
			expect(typeof budgetMs).toBe("number");
			expect(budgetMs as number).toBeGreaterThanOrEqual(1000);
			expect(budgetMs as number).toBeLessThanOrEqual(4000);
		});

		it("refuses a response that leaves a result unscored instead of inventing its score", async () => {
			server = Bun.serve({
				port: 0,
				fetch: () => Response.json({ version: 1, scores: { r0: 0.9, r1: 0.1 }, model: "pplx-decider" }),
			});
			cfgProvidersSearchRerankUrl.set(sessionSettings, `http://127.0.0.1:${server.port}/internal/judgment/rank`);
			mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

			const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });

			expect(result.details?.fanout).toMatchObject({ order: "merge", rerankError: "invalid rank response" });
			expect(result.details?.response.sources.map(source => source.url)).toEqual([
				"https://shared.example",
				"https://weak.example",
				"https://strong.example",
			]);
		});

		it("notes an unreachable endpoint and keeps the merged results", async () => {
			cfgProvidersSearchRerankUrl.set(sessionSettings, "http://127.0.0.1:9/internal/judgment/rank");
			mockProviders([returning("brave", braveSources), returning("kagi", kagiSources)]);

			const result = await tool.execute("call", { query: "q", provider: ["brave", "kagi"] });

			expect(result.details?.error).toBeUndefined();
			expect(result.details?.response.sources).toHaveLength(3);
			expect(text(result)).toContain("rerank unavailable (");
		});
	});
});
