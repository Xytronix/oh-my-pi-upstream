import { afterEach, expect, it, vi } from "bun:test";
import { type Api, AuthStorage, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { type AuthGatewayBootOptions, startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { JudgmentCache } from "../src/judgment";
import { cfgJudgmentPrivacyMode } from "../src/judgment/settings";
import {
	createJudgmentLimitsHandler,
	createToolDiscoveryRankHandler,
	type DiscoveryLimits,
	discoveryLimits,
	TOOL_DISCOVERY_LIMITS,
} from "../src/judgment/tool-discovery";

const stores: AuthStorage[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) store.close();
});

interface RankBody {
	candidates: { id: string; relevance: number }[];
	sufficient: number;
}
const token = "rank-only-fixture-token-at-least-32-characters";
const UNCAPPED: Model<Api> = buildModel({
	id: "proxy/primary",
	name: "Uncapped native judge",
	api: "typesafe",
	provider: "rank-primary",
	baseUrl: "https://primary.example.test",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});
const JEV: Model<Api> = { ...UNCAPPED, id: "jev-latest", provider: "typesafe", baseUrl: "https://jev.example.test" };
const OPENJEV: Model<Api> = { ...UNCAPPED, id: "my-openjev", provider: "typesafe" };

async function fixture(models: Model<Api>[], fetch?: FetchImpl, cache?: JudgmentCache) {
	const storage = await AuthStorage.create(":memory:");
	stores.push(storage);
	for (const model of models)
		await storage.credentials.set(model.provider, {
			type: "api_key",
			key: `stored-${model.provider}`,
			source: "login",
		});
	const registry = new ModelRegistry(storage, "/nonexistent/judgment-discovery-limits-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	let settings = Settings.isolated({ modelRoles: { judge: `${models[0].provider}/${models[0].id}` } });
	const options = {
		registry,
		loadSettings: async () => settings,
		loadToken: async () => token,
	};
	const calls: Record<string, unknown>[] = [];
	return {
		registry,
		get settings() {
			return settings;
		},
		set settings(next: Settings) {
			settings = next;
		},
		calls,
		limits: createJudgmentLimitsHandler(options),
		rank: createToolDiscoveryRankHandler({
			...options,
			cache,
			fetch: async (url, init) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				calls.push(body);
				return fetch ? fetch(url, init) : Response.json(answerAll(body, models[0]));
			},
		}),
	};
}

function answerAll(body: Record<string, unknown>, model: Model<Api>) {
	const answers: Record<string, { type: "noul"; noul: number }> = {};
	for (const key of Object.keys(body.questions as object)) answers[key] = { type: "noul", noul: 0.75 };
	return { model: model.id, answers, usage: { input_tokens: 120, output_tokens: 3 } };
}

function limitsRequest(auth: string | undefined = token, method = "GET"): Request {
	return new Request("http://local/internal/judgment/limits", {
		method,
		headers: auth ? { authorization: `Bearer ${auth}` } : {},
	});
}

function rankRequest(count: number): Request {
	return new Request("http://local/internal/judgment/tool-rank", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify({
			version: 1,
			revision: "catalogue-fixture",
			query: "Read CPU metrics",
			candidates: Array.from({ length: count }, (_, i) => ({
				id: `servers/s${i}/tool.pyi`,
				server: `s${i}`,
				name: "tool",
				description: `Tool number ${i}`,
				parameters: [],
			})),
		}),
	});
}

it("sizes candidates one below the primary's question cap so the pool question never splits the request", () => {
	expect(discoveryLimits(JEV)).toMatchObject({ maxQuestionsPerRequest: 32, maxCandidates: 31 });
	expect(discoveryLimits(OPENJEV)).toMatchObject({ maxQuestionsPerRequest: 16, maxCandidates: 15 });
});

it("keeps the admission bound for an uncapped primary and the safe floor when no judge resolves", () => {
	expect(discoveryLimits(UNCAPPED)).toMatchObject({
		maxQuestionsPerRequest: 1024,
		maxCandidates: TOOL_DISCOVERY_LIMITS.candidates,
	});
	expect(discoveryLimits(undefined)).toMatchObject({ maxQuestionsPerRequest: 32, maxCandidates: 31 });
});

it("serves the primary judge's limits through the gateway route under the rank-only token", async () => {
	const { limits, registry } = await fixture([JEV, UNCAPPED]);
	const server = startAuthGateway({
		storage: registry.authStorage,
		bind: "127.0.0.1:0",
		bearerTokens: [],
		resolveModel: () => undefined,
		handleJudgmentLimits: limits,
	} as AuthGatewayBootOptions);
	const url = `${server.url}/internal/judgment/limits`;
	try {
		expect((await fetch(url)).status).toBe(401);
		expect((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
		const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		const body = (await response.json()) as DiscoveryLimits;
		expect(Object.keys(body).sort()).toEqual(
			[
				"maxBodyBytes",
				"maxCandidates",
				"maxDescriptionChars",
				"maxQuestionsPerRequest",
				"maxStateTokens",
				"recommendedTimeoutMs",
				"revision",
				"sharpBatch",
			].sort(),
		);
		expect(body).toMatchObject({
			maxCandidates: 31,
			maxQuestionsPerRequest: 32,
			maxStateTokens: 65536,
			maxDescriptionChars: 1024,
			maxBodyBytes: TOOL_DISCOVERY_LIMITS.bodyBytes,
			recommendedTimeoutMs: TOOL_DISCOVERY_LIMITS.timeoutMs,
			sharpBatch: 32,
		});
		expect(body.revision).toMatch(/^[0-9a-f]{64}$/);
	} finally {
		await server.close();
	}
});

it("changes the revision and limits when the judge chain moves to another primary", async () => {
	const state = await fixture([JEV, UNCAPPED]);
	const read = async () => (await (await state.limits(limitsRequest())).json()) as DiscoveryLimits;
	const before = await read();
	expect((await read()).revision).toBe(before.revision);
	state.settings = Settings.isolated({ modelRoles: { judge: `${UNCAPPED.provider}/${UNCAPPED.id}` } });
	const after = await read();
	expect(after.revision).not.toBe(before.revision);
	expect(after.maxCandidates).toBe(TOOL_DISCOVERY_LIMITS.candidates);
});

it("refuses limits without the token, without configuration, and under a blocking judgment policy", async () => {
	const state = await fixture([JEV]);
	expect((await state.limits(limitsRequest(""))).status).toBe(401);
	expect((await state.limits(limitsRequest("wrong"))).status).toBe(401);
	expect((await state.limits(limitsRequest(token, "POST"))).status).toBe(405);
	cfgJudgmentPrivacyMode.set(state.settings, "metadata");
	expect((await state.limits(limitsRequest())).status).toBe(403);
	const disabled = createJudgmentLimitsHandler({
		registry: state.registry,
		loadSettings: async () => state.settings,
		loadToken: async () => undefined,
	});
	expect((await disabled(limitsRequest())).status).toBe(404);
});

it("still ranks every candidate of an over-cap request instead of dropping the tail", async () => {
	const state = await fixture([JEV], async (_url, init) =>
		Response.json({ ...answerAll(JSON.parse(String(init?.body)), JEV), model: "jev-1.13.0" }),
	);
	const response = await state.rank(rankRequest(32));
	expect(response.status).toBe(200);
	const body = (await response.json()) as RankBody;
	expect(body.candidates).toHaveLength(32);
	expect(body.sufficient).toBe(0.75);
	// 33 questions exceed jev's 32: the judge splits rather than the gateway truncating.
	expect(state.calls).toHaveLength(2);
});

it("answers a repeated identical ranking from the answer cache without a provider call", async () => {
	using temp = TempDir.createSync("@omp-discovery-rank-cache-");
	const cache = JudgmentCache.open(`${temp.path()}/judgment.db`);
	try {
		const state = await fixture([UNCAPPED], undefined, cache);
		const first = await state.rank(rankRequest(3));
		expect(first.status).toBe(200);
		const second = await state.rank(rankRequest(3));
		expect(second.status).toBe(200);
		expect(((await second.json()) as RankBody).candidates).toEqual(((await first.json()) as RankBody).candidates);
		expect(state.calls).toHaveLength(1);
	} finally {
		cache.close();
	}
});
