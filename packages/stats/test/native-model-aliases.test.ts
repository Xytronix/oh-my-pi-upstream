import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getRollupStatus, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { syncExternalSources } from "../src/sources/ingest";
import { reconcileExternalSources, type ReconcileOptions } from "../src/sources/reconcile";
import { ensureSourceSchema, registerLocalSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-native-model-aliases-");
const MINUTE = 60_000;
const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const NOW = BASE + 60 * MINUTE;
const LOCAL_UUID = "11111111-1111-4111-8111-111111111111";
const OTHER_UUID = "22222222-2222-4222-8222-222222222222";
const UNKNOWN_UUID = "33333333-3333-4333-8333-333333333333";
const NATIVE_APIS = ["typesafe", "openrouter-decisions", "workers-ai-systemone", "openai-decisions"] as const;
const OBSERVED_NATIVE_MODELS = [
	["drex-latest", "drex-v1.5", "Drex"],
	["jev-preview", "jev-1.14.0", "typesafe"],
	["jev-latest", "jev-1.13-free", "typesafe"],
] as const;

interface GatewayRecord {
	source_id: string;
	timestamp: number;
	object_type: string;
	provider: string;
	model: string;
	virtual_key_name: string;
	user_agent: string;
	app: string;
	session_id: string | null;
	prompt_tokens: number | null;
	completion_tokens: number | null;
	total_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	cost: number;
	latency: number;
	upstream_latency: number;
	status: string;
	stop_reason: string;
	error_details: string | null;
	number_of_retries: number;
	fallback_index: number;
}

interface StoredGateway extends GatewayRecord {
	linked_message_id: number | null;
	promoted_message_id: number | null;
	accounting_status: string;
	request_class: string;
	needs_reconcile: number;
	ingested_at: number;
}

interface StoredMessage {
	id: number;
	session_file: string;
	entry_id: string;
	source: string;
	model: string;
	provider: string;
	api: string;
	timestamp: number;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	cost_total: number;
}

function root(): string {
	const temp = isolation.current();
	if (!temp) throw new Error("Native alias tests require isolated temporary storage");
	return temp.join("sources");
}

async function database(): Promise<Database> {
	const db = await initDb();
	ensureSourceSchema(db);
	return db;
}

function gateway(id: string, over: Partial<GatewayRecord> = {}): GatewayRecord {
	return {
		source_id: id,
		timestamp: BASE,
		object_type: "decisions",
		provider: "typesafe",
		model: "jev-preview",
		virtual_key_name: "native-alias-key",
		user_agent: "omp/native-alias-fixture",
		app: "native-alias-fixture",
		session_id: null,
		prompt_tokens: 150,
		completion_tokens: 40,
		total_tokens: 190,
		cache_read_tokens: 30,
		cache_write_tokens: 20,
		cost: 0.5,
		latency: 2000.25,
		upstream_latency: 1500.5,
		status: "success",
		stop_reason: "stop",
		error_details: null,
		number_of_retries: 2,
		fallback_index: 1,
		...over,
	};
}

function local(
	db: Database,
	id: string,
	model = "jev-1.14.0",
	over: Partial<MessageStats> = {},
	sessionId?: string,
): StoredMessage {
	const record: MessageStats = {
		sessionFile: path.join(root(), "local", `${id}.jsonl`),
		entryId: id,
		folder: "/work/native-alias-fixture",
		model,
		provider: "typesafe",
		api: "typesafe",
		timestamp: BASE,
		duration: 2000,
		ttft: null,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 30,
			cacheWrite: 20,
			totalTokens: 190,
			cost: { input: 0.05, output: 0.05, cacheRead: 0.015, cacheWrite: 0.01, total: 0.125 },
		},
		agentType: "main",
		...over,
	};
	if (sessionId) registerLocalSession(db, record.sessionFile, sessionId);
	insertMessageStats([record]);
	return db
		.query<StoredMessage, [string, string]>("SELECT * FROM messages WHERE session_file = ? AND entry_id = ?")
		.get(record.sessionFile, record.entryId)!;
}

function messages(db: Database): StoredMessage[] {
	return db.query<StoredMessage, []>("SELECT * FROM messages ORDER BY id").all();
}

function requests(db: Database): StoredGateway[] {
	return db.query<StoredGateway, []>("SELECT * FROM gateway_requests ORDER BY source_id").all();
}

function request(db: Database, id: string): StoredGateway {
	return db.query<StoredGateway, [string]>("SELECT * FROM gateway_requests WHERE source_id = ?").get(id)!;
}

function rawGatewayFacts(db: Database, id: string) {
	return db
		.query(`SELECT source_id, timestamp, object_type, provider, model, virtual_key_name, user_agent, app, session_id,
			prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost,
			latency, upstream_latency, status, stop_reason, error_details, number_of_retries, fallback_index,
			ingested_at FROM gateway_requests WHERE source_id = ?`)
		.get(id);
}

async function spool(source: "bifrost" | "agentsview", rows: readonly unknown[]): Promise<string> {
	const directory = path.join(root(), source);
	await fs.mkdir(directory, { recursive: true });
	const file = path.join(directory, "20261025.jsonl");
	await Bun.write(file, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
	return file;
}

function sync(db: Database, options: ReconcileOptions = {}) {
	return syncExternalSources(db, { directory: root(), now: NOW, journaledGatewayClients: "", ...options });
}

function expectRollupsToEqualRaw(db: Database): void {
	const raw = db
		.query(`SELECT COUNT(*) AS totalRequests,
			COALESCE(SUM(input_tokens), 0) AS totalInputTokens,
			COALESCE(SUM(output_tokens), 0) AS totalOutputTokens,
			COALESCE(SUM(cache_read_tokens), 0) AS totalCacheReadTokens,
			COALESCE(SUM(cache_write_tokens), 0) AS totalCacheWriteTokens,
			COALESCE(SUM(cost_total), 0) AS totalCost FROM messages`)
		.get() as {
		totalRequests: number;
		totalInputTokens: number;
		totalOutputTokens: number;
		totalCacheReadTokens: number;
		totalCacheWriteTokens: number;
		totalCost: number;
	};
	const rolled = getOverallStats(null);
	for (const key of Object.keys(raw) as (keyof typeof raw)[]) {
		expect(rolled[key]).toBeCloseTo(raw[key], 10);
	}
}

describe("native request matching without model-label keys", () => {
	for (const [wireModel, concreteModel, provider] of OBSERVED_NATIVE_MODELS) {
		for (const api of NATIVE_APIS) {
			it(`links observed ${wireModel} to ${concreteModel} through ${api} without replacing authoritative data`, async () => {
				const db = await database();
				const authoritative = local(db, "native", concreteModel, { api, provider });
				const observation = gateway("native", { model: wireModel, provider });
				await spool("bifrost", [observation]);
				expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0 });
				expect(request(db, "native")).toMatchObject({
					...observation,
					request_class: "native-judge",
					linked_message_id: authoritative.id,
					promoted_message_id: null,
					accounting_status: "linked",
				});
				expect(messages(db)).toEqual([authoritative]);
				expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalInputTokens: 100, totalCost: 0.125 });
			});
		}

		for (const api of ["openai-responses", "openai-completions", "anthropic-messages", "decisions", ""] as const) {
			it(`does not link native ${wireModel} against non-native local API ${JSON.stringify(api)}`, async () => {
				const db = await database();
				const authoritative = local(db, "non-native", wireModel, { api, provider });
				await spool("bifrost", [gateway("non-native", { model: wireModel, provider })]);
				await sync(db);
				expect(request(db, "non-native").linked_message_id).toBeNull();
				expect(request(db, "non-native").promoted_message_id).not.toBeNull();
				expect(messages(db)).toHaveLength(2);
				expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
			});
		}

		it(`keeps exact cache-inclusive prompt and output counters mandatory for ${wireModel}`, async () => {
			const db = await database();
			const authoritative = local(db, "exact-counters", concreteModel, { provider });
			await spool("bifrost", [
				gateway("same-total-wrong-buckets", {
					model: wireModel,
					provider,
					prompt_tokens: 149,
					completion_tokens: 41,
				}),
				gateway("wrong-output", { model: wireModel, provider, completion_tokens: 39, total_tokens: 189 }),
				gateway("uncached-input-only", { model: wireModel, provider, prompt_tokens: 100, total_tokens: 140 }),
				gateway("unknown-prompt", { model: wireModel, provider, prompt_tokens: null }),
				gateway("unknown-output", { model: wireModel, provider, completion_tokens: null }),
			]);
			await sync(db, { now: BASE + MINUTE });
			expect(requests(db)).toHaveLength(5);
			expect(requests(db).every(row => row.linked_message_id === null && row.promoted_message_id === null)).toBe(
				true,
			);
			expect(messages(db)).toEqual([authoritative]);
		});

		for (const offset of [-15 * MINUTE - 1, -15 * MINUTE, 15 * MINUTE, 15 * MINUTE + 1]) {
			it(`keeps the inclusive 15-minute window for ${wireModel} at offset ${offset}`, async () => {
				const db = await database();
				const authoritative = local(db, "time-window", concreteModel, { provider });
				await spool("bifrost", [gateway("time-window", { model: wireModel, provider, timestamp: BASE + offset })]);
				await sync(db);
				if (Math.abs(offset) <= 15 * MINUTE) {
					expect(request(db, "time-window").linked_message_id).toBe(authoritative.id);
					expect(messages(db)).toEqual([authoritative]);
				} else {
					expect(request(db, "time-window").linked_message_id).toBeNull();
					expect(request(db, "time-window").promoted_message_id).not.toBeNull();
					expect(messages(db)).toHaveLength(2);
				}
			});
		}
	}

	for (const [wireModel, concreteModel] of [
		["jev-1.13.0", "jev-1.14.0"],
		["jev-preview", "drex-v1.5"],
		["arbitrary-alias", "unrelated-vendor/completely-different"],
		["jev-latest", "not-even-a-version"],
	] as const) {
		it(`does not use native model labels as link keys: ${wireModel} versus ${concreteModel}`, async () => {
			const db = await database();
			const authoritative = local(db, "model-independent", concreteModel);
			await spool("bifrost", [gateway("model-independent", { model: wireModel })]);
			await sync(db);
			expect(request(db, "model-independent").linked_message_id).toBe(authoritative.id);
			expect(messages(db)).toEqual([authoritative]);
		});
	}

	it("accepts known native gateway identities on chat-shaped observations", async () => {
		const db = await database();
		const authoritative = local(db, "native-chat-shape");
		await spool("bifrost", [gateway("native-chat-shape", { object_type: "chat_completion" })]);
		await sync(db);
		expect(request(db, "native-chat-shape")).toMatchObject({
			request_class: "native-judge",
			linked_message_id: authoritative.id,
			promoted_message_id: null,
		});
		expect(messages(db)).toEqual([authoritative]);
	});

	for (const objectType of ["embedding", "rerank", "speech", "image_generation"] as const) {
		it(`does not apply model-independent native matching to ${objectType} requests`, async () => {
			const db = await database();
			const authoritative = local(db, "non-native-request");
			await spool("bifrost", [gateway("non-native-request", { object_type: objectType })]);
			await sync(db);
			expect(request(db, "non-native-request").linked_message_id).toBeNull();
			expect(request(db, "non-native-request").promoted_message_id).not.toBeNull();
			expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
		});
	}

	for (const [input, output] of [
		[0, 40],
		[100, 0],
		[0, 0],
	] as const) {
		it(`does not use non-positive native counters as evidence (${input} prompt, ${output} output)`, async () => {
			const db = await database();
			const authoritative = local(db, "non-positive", "jev-1.14.0", {
				usage: {
					input,
					output,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input + output,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			await spool("bifrost", [
				gateway("non-positive", {
					prompt_tokens: input,
					completion_tokens: output,
					cache_read_tokens: 0,
					cache_write_tokens: 0,
					total_tokens: input + output,
				}),
			]);
			await sync(db);
			expect(request(db, "non-positive").linked_message_id).toBeNull();
			expect(request(db, "non-positive").promoted_message_id).not.toBeNull();
			expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
		});
	}

	it("accepts a positive cache-inclusive prompt when uncached input is zero", async () => {
		const db = await database();
		const authoritative = local(db, "cached-only", "jev-1.14.0", {
			usage: {
				input: 0,
				output: 40,
				cacheRead: 30,
				cacheWrite: 20,
				totalTokens: 90,
				cost: { input: 0, output: 0.05, cacheRead: 0.015, cacheWrite: 0.01, total: 0.075 },
			},
		});
		await spool("bifrost", [gateway("cached-only", { prompt_tokens: 50, total_tokens: 90 })]);
		await sync(db);
		expect(request(db, "cached-only").linked_message_id).toBe(authoritative.id);
		expect(messages(db)).toEqual([authoritative]);
	});

	it("does not use unknown local counters as native matching evidence", async () => {
		const db = await database();
		const authoritative = local(db, "unknown-local", "jev-1.14.0", { tokensKnown: false });
		await spool("bifrost", [gateway("unknown-local")]);
		await sync(db);
		expect(request(db, "unknown-local").linked_message_id).toBeNull();
		expect(request(db, "unknown-local").promoted_message_id).not.toBeNull();
		expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
	});

	for (const wireModel of ["ordinary-v1", "ordinary-latest", "vendor/ordinary-v1"]) {
		it(`retains exact unscoped model matching for non-native request ${wireModel}`, async () => {
			const db = await database();
			const authoritative = local(db, "non-native-model", "ordinary-v2", {
				api: "openai-responses",
				provider: "openai",
			});
			await spool("bifrost", [
				gateway("non-native-model", { model: wireModel, provider: "openai", object_type: "chat_completion" }),
			]);
			await sync(db);
			expect(request(db, "non-native-model").request_class).toBe("chat");
			expect(request(db, "non-native-model").linked_message_id).toBeNull();
			expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
		});
	}

	it("preserves exact-model matching for ordinary non-native requests", async () => {
		const db = await database();
		const authoritative = local(db, "exact-model", "ordinary-model", {
			api: "openai-responses",
			provider: "openai",
		});
		await spool("bifrost", [
			gateway("exact-model", { model: "ordinary-model", provider: "openai", object_type: "chat_completion" }),
		]);
		await sync(db);
		expect(request(db, "exact-model").linked_message_id).toBe(authoritative.id);
		expect(messages(db)).toEqual([authoritative]);
	});
});

describe("native provider compatibility", () => {
	for (const [gatewayProvider, localProvider, api] of [
		["DREX", "drex", "typesafe"],
		["Classifier", "classifier", "typesafe"],
		["ExperientalLabs", "experientallabs", "typesafe"],
		["Drex", "bifrost", "typesafe"],
		["typesafe", "bifrost", "typesafe"],
		["Classifier", "team-gateway", "typesafe"],
		["ExperientalLabs", "team-gateway", "typesafe"],
		["openrouter", "bifrost", "openrouter-decisions"],
		["workers-ai", "team-gateway", "workers-ai-systemone"],
		["openai", "team-gateway", "openai-decisions"],
		["opencode-zen", "bifrost", "typesafe"],
		["opencode-zen", "team-gateway", "typesafe"],
		["opencode-zen", "opencode-zen", "typesafe"],
		["team-gateway", "bifrost", "typesafe"],
		["bifrost", "opencode-zen", "typesafe"],
		["team-gateway", "opencode-zen", "typesafe"],
	] as const) {
		it(`accepts gateway ${gatewayProvider} with local ${localProvider}/${api}`, async () => {
			const db = await database();
			const authoritative = local(db, "compatible-provider", "producer-version", { provider: localProvider, api });
			await spool("bifrost", [
				gateway("compatible-provider", { provider: gatewayProvider, model: "wire-selector" }),
			]);
			await sync(db);
			const servingProvider =
				authoritative.provider === "unknown" && gatewayProvider !== "team-gateway" && gatewayProvider !== "bifrost"
					? gatewayProvider
					: authoritative.provider;
			expect(request(db, "compatible-provider").linked_message_id).toBe(authoritative.id);
			expect(messages(db)).toEqual([{ ...authoritative, provider: servingProvider }]);
		});
	}

	for (const [gatewayProvider, localProvider, api] of [
		["Drex", "Classifier", "typesafe"],
		["Classifier", "Drex", "typesafe"],
		["Drex", "ExperientalLabs", "typesafe"],
		["Drex", "opencode-zen", "typesafe"],
		["Classifier", "opencode-zen", "typesafe"],
		["typesafe", "opencode-zen", "typesafe"],
		["ExperientalLabs", "opencode-zen", "typesafe"],
		["opencode-zen", "Drex", "typesafe"],
		["opencode-zen", "Classifier", "typesafe"],
		["opencode-zen", "typesafe", "typesafe"],
		["opencode-zen", "ExperientalLabs", "typesafe"],
		["openai", "opencode-zen", "openai-decisions"],
		["Drex", "bifrost", "openrouter-decisions"],
		["ExperientalLabs", "opencode-zen", "openai-decisions"],
		["openrouter", "bifrost", "typesafe"],
		["typesafe", "team-gateway", "workers-ai-systemone"],
		["opencode-zen", "bifrost", "openrouter-decisions"],
		["team-gateway", "bifrost", "openai-decisions"],
		["bifrost", "team-gateway", "workers-ai-systemone"],
	] as const) {
		it(`rejects incompatible gateway ${gatewayProvider} and local ${localProvider}/${api} even with equal model labels`, async () => {
			const db = await database();
			const authoritative = local(db, "incompatible-provider", "same-model", { provider: localProvider, api });
			await spool("bifrost", [gateway("incompatible-provider", { provider: gatewayProvider, model: "same-model" })]);
			await sync(db);
			expect(request(db, "incompatible-provider").linked_message_id).toBeNull();
			expect(request(db, "incompatible-provider").promoted_message_id).not.toBeNull();
			expect(messages(db)).toHaveLength(2);
			expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
		});
	}
});

describe("native request matching preserves canonical ownership", () => {
	for (const sessionId of [undefined, LOCAL_UUID]) {
		it(`leaves multiple eligible ${sessionId ? "scoped" : "unscoped"} native candidates unlinked instead of guessing by model or time`, async () => {
			const db = await database();
			const exact = local(db, "exact-nearest", "jev-preview", {}, sessionId);
			const different = local(db, "different-farther", "unrelated-model", { timestamp: BASE - 1000 }, sessionId);
			await spool("bifrost", [gateway("ambiguous", { session_id: sessionId ?? null })]);
			await sync(db);
			expect(request(db, "ambiguous").linked_message_id).toBeNull();
			expect(request(db, "ambiguous").promoted_message_id).not.toBeNull();
			expect(messages(db)).toHaveLength(3);
			expect(messages(db).filter(row => row.source === "omp")).toEqual([exact, different]);
		});
	}

	it("respects native session scopes without falling back across sessions or checking model labels", async () => {
		const db = await database();
		const scoped = local(db, "scoped", "unrelated-native-model", {}, LOCAL_UUID);
		const other = local(db, "other-session", "jev-preview", {}, OTHER_UUID);
		await spool("bifrost", [
			gateway("a-scoped", { session_id: `omp:${LOCAL_UUID}` }),
			gateway("b-wrong-scope", { session_id: UNKNOWN_UUID }),
		]);
		await sync(db);
		expect(request(db, "a-scoped").linked_message_id).toBe(scoped.id);
		expect(request(db, "b-wrong-scope").linked_message_id).toBeNull();
		expect(request(db, "b-wrong-scope").promoted_message_id).not.toBeNull();
		expect(messages(db).filter(row => row.source === "omp")).toEqual([scoped, other]);
	});

	it("does not let session scope bypass the native local API gate", async () => {
		const db = await database();
		const authoritative = local(db, "scoped-chat-api", "jev-preview", { api: "openai-responses" }, LOCAL_UUID);
		await spool("bifrost", [gateway("scoped-chat-api", { session_id: LOCAL_UUID })]);
		await sync(db);
		expect(request(db, "scoped-chat-api").linked_message_id).toBeNull();
		expect(request(db, "scoped-chat-api").promoted_message_id).not.toBeNull();
		expect(messages(db).find(row => row.id === authoritative.id)).toEqual(authoritative);
	});

	it("keeps ordinary scoped non-native matching model-independent", async () => {
		const db = await database();
		const authoritative = local(
			db,
			"scoped-chat",
			"local-chat-model",
			{ api: "openai-responses", provider: "openai" },
			LOCAL_UUID,
		);
		await spool("bifrost", [
			gateway("scoped-chat", {
				model: "routed-chat-model",
				provider: "openai",
				object_type: "chat_completion",
				session_id: LOCAL_UUID,
			}),
		]);
		await sync(db);
		expect(request(db, "scoped-chat").request_class).toBe("chat");
		expect(request(db, "scoped-chat").linked_message_id).toBe(authoritative.id);
		expect(messages(db)).toEqual([authoritative]);
	});

	it("counts only provider-compatible native candidates, not closer foreign providers or non-native mirrors", async () => {
		const db = await database();
		const eligible = local(db, "eligible", "drex-v1.5", { provider: "Drex", timestamp: BASE + 1000 });
		const foreign = local(db, "foreign", "drex-latest", { provider: "Classifier" });
		const chat = local(db, "chat", "drex-latest", { provider: "Drex", api: "openai-responses" });
		await spool("agentsview", [
			{
				source_id: "non-native-mirror",
				session_id: "claude:non-native-mirror",
				ordinal: 0,
				agent: "claude",
				machine: "remote-host",
				project: "/work/external",
				started_at: BASE - MINUTE,
				ended_at: BASE + MINUTE,
				parent_session_id: null,
				timestamp: BASE,
				model: "drex-latest",
				input_tokens: 100,
				output_tokens: 40,
				cache_read_tokens: 30,
				cache_write_tokens: 20,
				cost: 0.25,
				duration_ms: 2000,
				estimated: false,
			},
		]);
		await spool("bifrost", [gateway("unique-native", { provider: "Drex", model: "drex-latest" })]);
		await sync(db);
		expect(request(db, "unique-native").linked_message_id).toBe(eligible.id);
		expect(request(db, "unique-native").promoted_message_id).toBeNull();
		expect(messages(db)).toHaveLength(4);
		expect(messages(db).filter(row => row.source === "omp")).toEqual([eligible, foreign, chat]);
	});

	it("never shares a native owner or discounts already-claimed candidates when identical requests become ambiguous", async () => {
		const db = await database();
		const first = local(db, "first", "jev-1.14.0", { timestamp: BASE - 1000 });
		const file = await spool("bifrost", [gateway("identical-a")]);
		await sync(db);
		expect(request(db, "identical-a").linked_message_id).toBe(first.id);
		await fs.appendFile(file, `${JSON.stringify(gateway("identical-b"))}\n`);
		await sync(db);
		const promotedId = request(db, "identical-b").promoted_message_id;
		expect(promotedId).not.toBeNull();
		expect(request(db, "identical-b").linked_message_id).toBeNull();
		expect(requests(db).filter(row => row.linked_message_id === first.id)).toHaveLength(1);
		expect(messages(db)).toHaveLength(2);
		const second = local(db, "second", "unrelated-native-version", { timestamp: BASE });
		expect(reconcileExternalSources(db, { now: NOW, journaledGatewayClients: "" })).toEqual({
			linked: 0,
			promoted: 0,
			removed: 0,
		});
		expect(request(db, "identical-a")).toMatchObject({
			linked_message_id: first.id,
			promoted_message_id: null,
			accounting_status: "linked",
		});
		expect(request(db, "identical-b")).toMatchObject({
			linked_message_id: null,
			promoted_message_id: promotedId,
			accounting_status: "gateway",
		});
		expect(messages(db)).toHaveLength(3);
		expect(messages(db).filter(row => row.source === "omp")).toEqual([first, second]);
		expect(
			messages(db)
				.filter(row => row.source === "gateway")
				.map(row => row.id),
		).toEqual([promotedId]);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 3, totalCost: 0.75 });
		expectRollupsToEqualRaw(db);
	});

	it("demotes a rolled native promotion on late arrival without rewriting raw gateway metadata", async () => {
		const db = await database();
		const observation = gateway("late-native");
		await spool("bifrost", [observation]);
		await sync(db);
		const promotedId = request(db, "late-native").promoted_message_id;
		expect(promotedId).not.toBeNull();
		const facts = rawGatewayFacts(db, "late-native");
		expect(facts).toMatchObject({ ...observation, ingested_at: NOW });
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: 0.5 });
		const authoritative = local(db, "late-native");
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.625 });
		expect(reconcileExternalSources(db, { now: NOW, journaledGatewayClients: "" })).toEqual({
			linked: 1,
			promoted: 0,
			removed: 1,
		});
		expect(request(db, "late-native")).toMatchObject({
			linked_message_id: authoritative.id,
			promoted_message_id: null,
			accounting_status: "linked",
			request_class: "native-judge",
			needs_reconcile: 0,
		});
		expect(rawGatewayFacts(db, "late-native")).toEqual(facts);
		expect(db.query("SELECT id FROM messages WHERE id = ?").get(promotedId)).toBeNull();
		expect(messages(db)).toEqual([authoritative]);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 40,
			totalCacheReadTokens: 30,
			totalCacheWriteTokens: 20,
			totalCost: 0.125,
		});
		expectRollupsToEqualRaw(db);
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expectRollupsToEqualRaw(db);
		const settled = { messages: messages(db), requests: requests(db) };
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect({ messages: messages(db), requests: requests(db) }).toEqual(settled);
	});
});
