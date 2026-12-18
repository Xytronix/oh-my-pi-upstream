import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { applySessionParseResults, getMessageById, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getOverallStats, getRollupStatus, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStatsInput } from "@oh-my-pi/omp-stats/types";
import { syncExternalSources } from "../src/sources/ingest";
import { reconcileExternalSources, type ReconcileOptions } from "../src/sources/reconcile";
import { ensureSourceSchema, registerLocalSession } from "../src/sources/schema";
import { createNativeZeroUsageReconciler } from "../src/sources/zero-usage";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-native-zero-usage-");
const MINUTE = 60_000;
const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const NOW = BASE + 60 * MINUTE;
const SCOPE = "11111111-1111-4111-8111-111111111111";
const OTHER_SCOPE = "22222222-2222-4222-8222-222222222222";

type Usage = MessageStatsInput["usage"];

interface JournalEntry {
	id: string;
	timestamp?: number;
	kind?: "model_usage" | "assistant";
	api?: string;
	provider?: string;
	model?: string;
	usage?: Usage;
	stopReason?: string;
	errorMessage?: string | null;
}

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
	cost: number | null;
	latency: number;
	status: string | null;
	stop_reason: string;
	error_details: string | null;
}

interface StoredGateway extends GatewayRecord {
	linked_message_id: number | null;
	promoted_message_id: number | null;
	accounting_status: string;
	request_class: string;
	cost_provenance: string | null;
	pricing_reason: string | null;
	source_cost: string | null;
	needs_reconcile: number;
}

interface StoredMessage {
	id: number;
	session_file: string;
	entry_id: string;
	source: string;
	model: string;
	provider: string;
	route: string;
	raw_provider: string | null;
	raw_model: string | null;
	cost_provenance: string | null;
	pricing_reason: string | null;
	source_cost: string | null;
	pricing_usage: string | null;
	api: string;
	timestamp: number;
	stop_reason: string;
	error_message: string | null;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	cost_input: number;
	cost_output: number;
	cost_cache_read: number;
	cost_cache_write: number;
	cost_total: number;
	cost_no_cache_input: number | null;
	cost_unpriced: number;
	tokens_known: number;
	estimated: number;
	is_model_usage: number;
	tokens_from_gateway: number;
}

interface StoredPair {
	gateway_source_id: string;
	entry_id: string;
	entry_timestamp: number;
	session_file: string;
}

function tempRoot(): string {
	const temp = isolation.current();
	if (!temp) throw new Error("Native zero-usage tests require isolated storage");
	return temp.path();
}

async function database(): Promise<Database> {
	const db = await initDb();
	ensureSourceSchema(db);
	return db;
}

function zeroUsage(cost = 0): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function positiveUsage(cost = 0.125): Usage {
	return { ...zeroUsage(cost), input: 100, output: 40, cacheRead: 30, cacheWrite: 20, totalTokens: 190 };
}

function journal(entry: JournalEntry): unknown {
	const timestamp = entry.timestamp ?? BASE;
	const metadata = {
		api: entry.api ?? "typesafe",
		provider: entry.provider ?? "bifrost",
		model: entry.model ?? "drex-v1.5",
		usage: entry.usage ?? zeroUsage(),
		stopReason: entry.stopReason ?? "stop",
		errorMessage: entry.errorMessage ?? null,
	};
	const envelope = { id: entry.id, parentId: null, timestamp: new Date(timestamp).toISOString() };
	return entry.kind === "assistant"
		? { type: "message", ...envelope, message: { role: "assistant", content: [], timestamp, ...metadata } }
		: { type: "model_usage", ...envelope, purpose: "policy-decision", role: "judge", ...metadata };
}

async function writeTranscript(file: string, entries: readonly JournalEntry[], scope: string | null = SCOPE) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const rows: unknown[] = scope
		? [{ type: "session", id: scope, timestamp: new Date(BASE).toISOString(), cwd: "/work/native-zero-fixture" }]
		: [];
	rows.push(...entries.map(journal));
	await Bun.write(file, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
}

async function localTranscript(
	db: Database,
	name: string,
	entries: readonly JournalEntry[],
	scope: string | null = SCOPE,
): Promise<string> {
	const file = path.join(tempRoot(), "transcripts", `${name}.jsonl`);
	await writeTranscript(file, entries, scope);
	// The unscoped OMP virtual key is verified only for local, not the test runner's hostname.
	if (scope) registerLocalSession(db, file, scope, [], { host: "local" });
	insertMessageStats((await parseSessionFile(file)).stats);
	return file;
}

async function rebuild(file: string): Promise<void> {
	applySessionParseResults([
		{ sessionFile: file, result: await parseSessionFile(file), rebuild: true, replay: false },
	]);
}

function gateway(id: string, over: Partial<GatewayRecord> = {}): GatewayRecord {
	return {
		source_id: id,
		timestamp: BASE,
		object_type: "decisions",
		provider: "Drex",
		model: "drex-latest",
		virtual_key_name: "zero-journal-client",
		user_agent: "omp/native-zero-fixture",
		app: "native-zero-fixture",
		session_id: SCOPE,
		prompt_tokens: 150,
		completion_tokens: 40,
		total_tokens: 190,
		cache_read_tokens: 30,
		cache_write_tokens: 20,
		cost: 0.5,
		latency: 2000,
		status: "success",
		stop_reason: "stop",
		error_details: null,
		...over,
	};
}

async function spool(rows: readonly GatewayRecord[]): Promise<string> {
	const file = path.join(tempRoot(), "sources", "bifrost", "20261025.jsonl");
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
	return file;
}

function sync(db: Database, options: ReconcileOptions = {}) {
	return syncExternalSources(db, {
		directory: path.join(tempRoot(), "sources"),
		now: NOW,
		journaledGatewayClients: "",
		...options,
	});
}

async function agentsViewNative(
	db: Database,
	name: string,
	options: {
		agent?: string;
		machine?: string;
		nativeKind?: boolean | 1;
		api?: string;
		timestamp?: number;
		stopReason?: string;
		usage?: Usage;
		omitProtocol?: boolean;
		omitProvider?: boolean;
		omitOutcome?: boolean;
	} = {},
): Promise<StoredMessage> {
	const sessionId = `omp:external-${name}`;
	const file = path.join(tempRoot(), "sources", "agentsview", "20261025.jsonl");
	const usage = options.usage ?? zeroUsage();
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.appendFile(
		file,
		`${JSON.stringify({
			source_id: name,
			session_id: sessionId,
			ordinal: 0,
			agent: options.agent ?? "omp",
			machine: options.machine ?? "Mac",
			project: "/work/native-zero-fixture",
			started_at: BASE,
			ended_at: BASE + 1000,
			parent_session_id: null,
			timestamp: options.timestamp ?? BASE,
			model: "drex-v1.5",
			provider: options.omitProvider ? undefined : "bifrost",
			api: options.omitProtocol ? undefined : (options.api ?? "typesafe"),
			stop_reason: options.omitOutcome ? undefined : (options.stopReason ?? "stop"),
			is_model_usage: options.nativeKind ?? true,
			input_tokens: usage.input,
			output_tokens: usage.output,
			cache_read_tokens: usage.cacheRead,
			cache_write_tokens: usage.cacheWrite,
			total_tokens: usage.totalTokens,
			cost: usage.cost?.total ?? null,
			duration_ms: 1000,
			estimated: false,
		})}\n`,
	);
	await sync(db);
	return db
		.query<StoredMessage, [string]>("SELECT * FROM messages WHERE session_file = ?")
		.get(`agentsview:${sessionId}`)!;
}

function messages(db: Database): StoredMessage[] {
	return db.query<StoredMessage, []>("SELECT * FROM messages ORDER BY id").all();
}

function message(db: Database, id: string): StoredMessage {
	return db.query<StoredMessage, [string]>("SELECT * FROM messages WHERE source = 'omp' AND entry_id = ?").get(id)!;
}

function request(db: Database, id: string): StoredGateway {
	return db.query<StoredGateway, [string]>("SELECT * FROM gateway_requests WHERE source_id = ?").get(id)!;
}

function requests(db: Database): StoredGateway[] {
	return db.query<StoredGateway, []>("SELECT * FROM gateway_requests ORDER BY source_id").all();
}

function pairs(db: Database): StoredPair[] {
	return db
		.query<StoredPair, []>(`SELECT gateway_source_id, entry_id, entry_timestamp, session_file
			FROM native_zero_usage_pairs ORDER BY gateway_source_id`)
		.all();
}

function pairUsageSource(db: Database, id: string): "local" | "gateway" | undefined {
	return db
		.query<{ usage_source: "local" | "gateway" }, [string]>(
			"SELECT usage_source FROM native_zero_usage_pairs WHERE gateway_source_id = ?",
		)
		.get(id)?.usage_source;
}

function rawGatewayFacts(db: Database, id: string) {
	return db
		.query(`SELECT source_id, timestamp, object_type, raw_provider AS provider, raw_model AS model,
			virtual_key_name, user_agent, app, session_id,
			prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens,
			json_extract(source_cost, '$.total') AS cost,
			latency, status, stop_reason, error_details, ingested_at FROM gateway_requests WHERE source_id = ?`)
		.get(id);
}

describe("scoped native zero-usage journal enrichment", () => {
	it("keeps one local request with canonical serving identity, wire usage and original raw identity", async () => {
		const db = await database();
		const file = await localTranscript(db, "identity", [
			{ id: "judge", timestamp: BASE + 1000, stopReason: "error", errorMessage: "local judge error" },
		]);
		const original = message(db, "judge");
		expect(original).toMatchObject({ is_model_usage: 1, tokens_from_gateway: 0, total_tokens: 0 });
		const observation = gateway("wire", {
			session_id: `omp:${SCOPE}`,
			status: "error",
			stop_reason: "error",
			error_details: "upstream judge error",
		});
		await spool([observation]);

		expect(await sync(db, { journaledGatewayClients: "zero-journal-client" })).toMatchObject({
			linked: 1,
			promoted: 0,
			removed: 0,
		});
		expect(messages(db)).toHaveLength(1);
		expect(message(db, "judge")).toMatchObject({
			id: original.id,
			session_file: file,
			entry_id: "judge",
			source: "omp",
			provider: "Drex",
			raw_provider: "bifrost",
			raw_model: "drex-v1.5",
			route: "bifrost",
			cost_provenance: "source",
			model: "drex-v1.5",
			api: "typesafe",
			timestamp: BASE + 1000,
			stop_reason: "error",
			error_message: "local judge error",
			input_tokens: 100,
			output_tokens: 40,
			cache_read_tokens: 30,
			cache_write_tokens: 20,
			total_tokens: 190,
			cost_total: 0.5,
			cost_unpriced: 0,
			tokens_known: 1,
			is_model_usage: 1,
			tokens_from_gateway: 1,
		});
		expect(getMessageById(original.id)).toMatchObject({
			entryId: "judge",
			isModelUsage: true,
			tokensFromGateway: true,
			usage: { input: 100, output: 40, cacheRead: 30, cacheWrite: 20, totalTokens: 190, cost: { total: 0.5 } },
		});
		expect(request(db, "wire")).toMatchObject({
			linked_message_id: original.id,
			promoted_message_id: null,
			accounting_status: "linked",
			request_class: "native-judge",
		});
		expect(pairs(db)).toEqual([
			{ gateway_source_id: "wire", entry_id: "judge", entry_timestamp: BASE + 1000, session_file: file },
		]);
		expect(rawGatewayFacts(db, "wire")).toMatchObject({ ...observation, error_details: null, ingested_at: NOW });
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 40,
			totalCacheReadTokens: 30,
			totalCacheWriteTokens: 20,
			totalCost: 0.5,
		});
	});

	it("greedily assigns two zero judges in one scope by ascending time distance, not gateway order or model", async () => {
		const db = await database();
		await localTranscript(db, "nearest", [
			{ id: "early", timestamp: BASE, model: "answered-early" },
			{ id: "late", timestamp: BASE + 10_000, model: "answered-late" },
		]);
		await spool([
			gateway("a-earlier-wire", {
				timestamp: BASE + 6000,
				model: "answered-late",
				completion_tokens: 60,
				total_tokens: 210,
			}),
			gateway("z-nearest-wire", { timestamp: BASE + 9000, model: "answered-early", cost: 0.75 }),
		]);

		expect(await sync(db)).toMatchObject({ linked: 2, promoted: 0 });
		expect(request(db, "z-nearest-wire").linked_message_id).toBe(message(db, "late").id);
		expect(request(db, "a-earlier-wire").linked_message_id).toBe(message(db, "early").id);
		expect(message(db, "early")).toMatchObject({ output_tokens: 60, total_tokens: 210, cost_total: 0.5 });
		expect(message(db, "late")).toMatchObject({ output_tokens: 40, total_tokens: 190, cost_total: 0.75 });
		expect(new Set(pairs(db).map(pair => pair.gateway_source_id)).size).toBe(2);
		expect(new Set(pairs(db).map(pair => `${pair.entry_id}:${pair.entry_timestamp}`)).size).toBe(2);
		expect(messages(db)).toHaveLength(2);
	});

	it("retains distinct one-to-one owners when all timestamp distances tie", async () => {
		const db = await database();
		await localTranscript(db, "ties", [{ id: "judge-a" }, { id: "judge-b" }]);
		await spool([gateway("wire-b"), gateway("wire-a")]);
		expect(await sync(db)).toMatchObject({ linked: 2, promoted: 0 });
		const owners = requests(db).map(row => row.linked_message_id);
		expect(owners.every(id => id !== null)).toBe(true);
		expect(new Set(owners).size).toBe(2);
		const settled = { pairs: pairs(db), requests: requests(db), messages: messages(db) };
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect({ pairs: pairs(db), requests: requests(db), messages: messages(db) }).toEqual(settled);
	});

	it("distinguishes repeated entry IDs by their logical timestamps without sharing either owner", async () => {
		const db = await database();
		const earlyFile = await localTranscript(db, "early-identity", [{ id: "same-entry", timestamp: BASE }]);
		const lateFile = await localTranscript(db, "late-identity", [{ id: "same-entry", timestamp: BASE + 10_000 }]);
		await spool([gateway("wire-early"), gateway("wire-late", { timestamp: BASE + 10_000 })]);
		expect(await sync(db)).toMatchObject({ linked: 2, promoted: 0 });
		expect(pairs(db)).toEqual([
			{ gateway_source_id: "wire-early", entry_id: "same-entry", entry_timestamp: BASE, session_file: earlyFile },
			{
				gateway_source_id: "wire-late",
				entry_id: "same-entry",
				entry_timestamp: BASE + 10_000,
				session_file: lateFile,
			},
		]);
		const owners = requests(db).map(row => row.linked_message_id);
		expect(new Set(owners).size).toBe(2);
		expect(messages(db)).toHaveLength(2);
		expect(messages(db).every(row => row.tokens_from_gateway === 1)).toBe(true);
	});

	it("does not cross a known session scope even when provider, model and timestamp agree", async () => {
		const db = await database();
		await localTranscript(db, "other-scope", [{ id: "judge", model: "drex-latest" }], OTHER_SCOPE);
		const original = message(db, "judge");
		await spool([gateway("wire")]);
		await sync(db);
		expect(request(db, "wire").linked_message_id).toBeNull();
		expect(request(db, "wire").promoted_message_id).not.toBeNull();
		expect(message(db, "judge")).toEqual(original);
		expect(pairs(db)).toEqual([]);
		expect(messages(db)).toHaveLength(2);
	});

	it("does not guess a local scope from a sole zero candidate", async () => {
		const db = await database();
		await localTranscript(db, "unknown-local-scope", [{ id: "judge" }], null);
		const original = message(db, "judge");
		await spool([gateway("wire")]);
		await sync(db);
		expect(request(db, "wire").linked_message_id).toBeNull();
		expect(message(db, "judge")).toEqual(original);
		expect(pairs(db)).toEqual([]);
	});

	for (const scope of [null, "", "   ", "omp:"] as const) {
		it(`never uses empty gateway scope ${JSON.stringify(scope)} for an unmapped client`, async () => {
			const db = await database();
			await localTranscript(db, "empty-wire-scope", [{ id: "judge" }]);
			const original = message(db, "judge");
			await spool([gateway("wire", { session_id: scope })]);
			await sync(db);
			expect(request(db, "wire").linked_message_id).toBeNull();
			expect(request(db, "wire").promoted_message_id).not.toBeNull();
			expect(message(db, "judge")).toEqual(original);
			expect(pairs(db)).toEqual([]);
		});
	}

	for (const [description, entry] of [
		["assistant transcript", { kind: "assistant" }],
		["chat API", { api: "openai-responses" }],
		["plain decisions API label", { api: "decisions" }],
		["incompatible direct provider", { provider: "Classifier" }],
		["concrete OpenCode upstream", { provider: "opencode-zen" }],
		["incompatible proxy protocol", { api: "openrouter-decisions" }],
	] satisfies [string, Partial<JournalEntry>][]) {
		it(`does not enrich a zero ${description} row`, async () => {
			const db = await database();
			await localTranscript(db, "ineligible", [{ id: "judge", ...entry }]);
			const original = message(db, "judge");
			expect(original.is_model_usage).toBe(entry.kind === "assistant" ? 0 : 1);
			await spool([gateway("wire")]);
			await sync(db);
			expect(request(db, "wire").linked_message_id).toBeNull();
			expect(request(db, "wire").promoted_message_id).not.toBeNull();
			expect(message(db, "judge")).toEqual(original);
			expect(pairs(db)).toEqual([]);
		});
	}

	for (const bucket of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
		it(`requires every local usage bucket to be zero, including ${bucket}`, async () => {
			const db = await database();
			await localTranscript(db, "partial-local", [{ id: "judge", usage: { ...zeroUsage(), [bucket]: 1 } }]);
			const original = message(db, "judge");
			await spool([gateway("wire")]);
			await sync(db);
			expect(request(db, "wire").linked_message_id).toBeNull();
			expect(message(db, "judge")).toEqual(original);
			expect(pairs(db)).toEqual([]);
		});
	}

	for (const [api, wireProvider, localProvider] of [
		["typesafe", "Drex", "bifrost"],
		["openrouter-decisions", "openrouter", "bifrost"],
		["workers-ai-systemone", "workers-ai", "team-gateway"],
		["openai-decisions", "openai", "team-gateway"],
		["typesafe", "opencode-zen", "opencode-zen"],
		["typesafe", "opencode-zen", "bifrost"],
		["typesafe", "opencode-zen", "team-gateway"],
		["typesafe", "bifrost", "opencode-zen"],
		["typesafe", "team-gateway", "opencode-zen"],
	] as const) {
		it(`enriches compatible native ${localProvider}/${api} with gateway ${wireProvider}`, async () => {
			const db = await database();
			await localTranscript(db, "native-protocol", [{ id: "judge", api, provider: localProvider }]);
			await spool([gateway("wire", { provider: wireProvider, model: "unrelated-wire-selector" })]);
			expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0 });
			expect(message(db, "judge")).toMatchObject({
				api,
				provider: localProvider === "opencode-zen" ? localProvider : wireProvider,
				model: "drex-v1.5",
				total_tokens: 190,
				tokens_from_gateway: 1,
			});
		});
	}

	for (const [status, stopReason, eligible] of [
		["success", "stop", true],
		["error", "error", true],
		["cancelled", "aborted", true],
		["success", "error", false],
		["error", "stop", false],
		["cancelled", "stop", false],
		["unknown", "stop", false],
		[null, "stop", false],
		["success", "unknown", false],
	] as const) {
		it(`requires known compatible outcomes for wire ${status} and journal ${stopReason}`, async () => {
			const db = await database();
			await localTranscript(db, "outcome", [{ id: "judge", stopReason }]);
			const original = message(db, "judge");
			await spool([gateway("wire", { status })]);
			await sync(db);
			expect(request(db, "wire").linked_message_id).toBe(eligible ? original.id : null);
			expect(pairs(db)).toHaveLength(eligible ? 1 : 0);
			if (eligible) {
				expect(message(db, "judge")).toMatchObject({ stop_reason: stopReason, tokens_from_gateway: 1 });
				expect(messages(db)).toHaveLength(1);
			} else {
				expect(message(db, "judge")).toEqual(original);
				expect(request(db, "wire").promoted_message_id).not.toBeNull();
			}
			expect(request(db, "wire").status).toBe(status);
		});
	}

	for (const offset of [-15 * MINUTE - 1, -15 * MINUTE, 15 * MINUTE, 15 * MINUTE + 1]) {
		it(`keeps the inclusive 15-minute zero-usage pairing window at offset ${offset}`, async () => {
			const db = await database();
			await localTranscript(db, "time-window", [{ id: "judge" }]);
			await spool([gateway("wire", { timestamp: BASE + offset })]);
			await sync(db);
			const eligible = Math.abs(offset) <= 15 * MINUTE;
			expect(request(db, "wire").linked_message_id).toBe(eligible ? message(db, "judge").id : null);
			expect(message(db, "judge").tokens_from_gateway).toBe(eligible ? 1 : 0);
			expect(pairs(db)).toHaveLength(eligible ? 1 : 0);
			expect(messages(db)).toHaveLength(eligible ? 1 : 2);
		});
	}

	it("runs exact positive matching before the closer zero-journal fallback", async () => {
		const db = await database();
		await localTranscript(db, "exact-first", [
			{ id: "zero", model: "drex-latest" },
			{ id: "positive", timestamp: BASE + 10_000, usage: positiveUsage(), model: "answered-positive" },
		]);
		const zero = message(db, "zero");
		const positive = message(db, "positive");
		await spool([gateway("wire")]);
		expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0 });
		expect(request(db, "wire").linked_message_id).toBe(positive.id);
		expect(messages(db)).toEqual([zero, { ...positive, provider: "Drex" }]);
		expect(getMessageById(positive.id)).toMatchObject({ isModelUsage: true, tokensFromGateway: false });
		expect(pairs(db)).toEqual([]);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.125 });
	});

	it("keeps unpaired zero journals canonical and unmarked", async () => {
		const db = await database();
		await localTranscript(db, "no-gateway", [{ id: "zero-a" }, { id: "zero-b", timestamp: BASE + 1000 }]);
		const originals = messages(db);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect(messages(db)).toEqual(originals);
		expect(messages(db).every(row => row.is_model_usage === 1 && row.tokens_from_gateway === 0)).toBe(true);
		expect(pairs(db)).toEqual([]);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalInputTokens: 0, totalCost: 0 });
	});
});

describe("tightly bounded mapped-client native journal matching", () => {
	it("keeps OMP and Example Laptop ownership separate even when the other client's zero row is nearer", async () => {
		const db = await database();
		await localTranscript(db, "client-omp", [{ id: "local-judge" }]);
		const local = message(db, "local-judge");
		const mac = await agentsViewNative(db, "mac-judge", { timestamp: BASE + 500 });
		expect(mac).toMatchObject({
			source: "agentsview",
			provider: "unknown",
			raw_provider: "bifrost",
			api: "typesafe",
			stop_reason: "stop",
			is_model_usage: 1,
		});
		await spool([
			gateway("wire-local", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 500 }),
			gateway("wire-mac", { virtual_key_name: "Example Laptop", session_id: null }),
		]);

		expect(
			await sync(db, { journaledGatewayClients: "OMP,Example Laptop", nativeZeroClientWindowMs: 1000 }),
		).toMatchObject({
			linked: 2,
			promoted: 0,
		});
		expect(request(db, "wire-local").linked_message_id).toBe(local.id);
		expect(request(db, "wire-mac").linked_message_id).toBe(mac.id);
		expect(messages(db).find(row => row.id === local.id)).toMatchObject({ source: "omp", tokens_from_gateway: 1 });
		expect(messages(db).find(row => row.id === mac.id)).toMatchObject({
			source: "agentsview",
			tokens_from_gateway: 1,
		});
		expect(pairs(db)).toHaveLength(2);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 1 });
	});

	it("keeps identical AgentsView ordinals and timestamps in different sessions as separate logical owners", async () => {
		const db = await database();
		const first = await agentsViewNative(db, "first-mac");
		const second = await agentsViewNative(db, "second-mac");
		await spool([
			gateway("wire-first", { virtual_key_name: "Example Laptop", session_id: null }),
			gateway("wire-second", { virtual_key_name: "Example Laptop", session_id: null }),
		]);
		expect(
			await sync(db, { journaledGatewayClients: "Example Laptop", nativeZeroClientWindowMs: 1000 }),
		).toMatchObject({
			linked: 2,
			promoted: 0,
		});
		expect(new Set(requests(db).map(row => row.linked_message_id))).toEqual(new Set([first.id, second.id]));
		expect(pairs(db)).toHaveLength(2);
		expect(pairs(db).every(pair => pair.entry_id === "0" && pair.entry_timestamp === BASE)).toBe(true);
		expect(new Set(pairs(db).map(pair => pair.session_file)).size).toBe(2);
		expect(messages(db)).toHaveLength(2);
	});

	it("pairs failed OpenCode native upstream requests through a real TypeSafe transport without a model-name key", async () => {
		const db = await database();
		await localTranscript(db, "proxy-peer", [
			{ id: "judge", provider: "bifrost", api: "typesafe", model: "opaque-selected-model", stopReason: "error" },
		]);
		await spool([
			gateway("proxy-error", {
				virtual_key_name: "OMP",
				provider: "opencode-zen",
				model: "unrelated-answered-label",
				session_id: null,
				timestamp: BASE + 500,
				status: "error",
				stop_reason: "error",
			}),
		]);
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
		expect(message(db, "judge")).toMatchObject({ source: "omp", total_tokens: 190, tokens_from_gateway: 1 });
		expect(messages(db)).toHaveLength(1);
	});

	it("rejects OpenCode as an OpenAI native transport instead of treating it as a proxy", async () => {
		const db = await database();
		await localTranscript(db, "opencode-not-proxy", [
			{ id: "judge", api: "openai-decisions", provider: "opencode-zen" },
		]);
		const original = message(db, "judge");
		await spool([gateway("wire", { provider: "openai", model: "unrelated-wire-selector" })]);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 1 });
		expect(request(db, "wire").linked_message_id).toBeNull();
		expect(request(db, "wire").promoted_message_id).not.toBeNull();
		expect(message(db, "judge")).toEqual(original);
		expect(pairs(db)).toEqual([]);
	});

	for (const concreteProvider of ["Drex", "Classifier", "typesafe", "ExperientalLabs"] as const) {
		for (const [localProvider, wireProvider] of [
			[concreteProvider, "opencode-zen"],
			["opencode-zen", concreteProvider],
		] as const) {
			for (const mode of ["local", "gateway"] as const) {
				it(`rejects ${mode}-accounted native ${localProvider} against concrete ${wireProvider} despite the same TypeSafe protocol`, async () => {
					const db = await database();
					await localTranscript(db, "concrete-native-provider", [
						{
							id: "judge",
							provider: localProvider,
							model: "recorded-native-alias",
							usage: mode === "local" ? positiveUsage() : zeroUsage(),
							stopReason: "error",
							errorMessage: "recorded native failure",
						},
					]);
					const original = message(db, "judge");
					await spool([
						gateway("wire", {
							virtual_key_name: "OMP",
							session_id: null,
							timestamp: BASE + 6,
							provider: wireProvider,
							model: "selected-native-alias",
							prompt_tokens: 777,
							completion_tokens: 88,
							total_tokens: 865,
							cache_read_tokens: 0,
							cache_write_tokens: 0,
							status: "error",
							stop_reason: "error",
							error_details:
								wireProvider === "opencode-zen"
									? "OpenCode free tier can only be used from within OpenCode"
									: "native upstream failure",
						}),
					]);
					expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({
						linked: 0,
						promoted: 1,
						removed: 0,
					});
					expect(message(db, "judge")).toEqual(original);
					expect(request(db, "wire").linked_message_id).toBeNull();
					expect(request(db, "wire").promoted_message_id).not.toBeNull();
					expect(pairs(db)).toEqual([]);
					expect(messages(db)).toHaveLength(2);
				});
			}
		}
	}

	for (const [localProvider, wireProvider] of [
		["Drex", "opencode-zen"],
		["opencode-zen", "Drex"],
	] as const) {
		for (const [scopeKind, mode] of [
			["request-id", "local"],
			["request-id", "gateway"],
			["client", "local"],
			["client", "gateway"],
			["session", "gateway"],
		] as const) {
			it(`${scopeKind === "request-id" ? "preserves explicit" : "releases persisted heuristic"} ${scopeKind} ${mode}-accounted ${localProvider} to ${wireProvider} ownership`, async () => {
				const db = await database();
				await localTranscript(db, "saved-concrete-provider", [
					{
						id: "judge",
						provider: localProvider,
						model: "recorded-native-alias",
						usage: mode === "local" ? positiveUsage() : zeroUsage(),
						stopReason: "error",
						errorMessage: "recorded native failure",
					},
				]);
				const original = message(db, "judge");
				db.query("UPDATE messages SET gateway_request_id = 'wire' WHERE id = ?").run(original.id);
				await spool([
					gateway("wire", {
						virtual_key_name: "OMP",
						session_id: scopeKind === "session" ? SCOPE : null,
						timestamp: BASE + 6,
						provider: wireProvider,
						model: "selected-native-alias",
						prompt_tokens: 777,
						completion_tokens: 88,
						total_tokens: 865,
						cache_read_tokens: 0,
						cache_write_tokens: 0,
						status: "error",
						stop_reason: "error",
						error_details: "native upstream failure",
					}),
				]);
				expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
				expect(pairUsageSource(db, "wire")).toBe(mode);
				const paired = message(db, "judge");
				const facts = rawGatewayFacts(db, "wire");
				if (scopeKind !== "request-id") {
					// Seed a legacy heuristic pair without the exact identity used to attach it.
					db.query("UPDATE messages SET gateway_request_id = NULL WHERE id = ?").run(original.id);
					db.query(
						"UPDATE native_zero_usage_pairs SET scope_kind = ?, scope_value = ? WHERE gateway_source_id = 'wire'",
					).run(scopeKind, scopeKind === "session" ? SCOPE : "OMP");
					if (scopeKind === "client") {
						// Recovered serving labels must not override saved concrete upstream evidence.
						db.query("UPDATE messages SET provider = ? WHERE id = ?").run(wireProvider, original.id);
					}
				}

				expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({
					linked: 0,
					promoted: scopeKind === "request-id" ? 0 : 1,
					removed: 0,
				});
				expect(rawGatewayFacts(db, "wire")).toEqual(facts);
				if (scopeKind === "request-id") {
					expect(message(db, "judge")).toEqual(paired);
					expect(request(db, "wire").linked_message_id).toBe(original.id);
					expect(request(db, "wire").promoted_message_id).toBeNull();
					expect(pairs(db)).toHaveLength(1);
				} else {
					expect(message(db, "judge")).toEqual(original);
					expect(request(db, "wire").linked_message_id).toBeNull();
					expect(request(db, "wire").promoted_message_id).not.toBeNull();
					expect(pairs(db)).toEqual([]);
					expect(messages(db)).toHaveLength(2);
				}
				const settled = { messages: messages(db), requests: requests(db), pairs: pairs(db) };
				expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({
					linked: 0,
					promoted: 0,
					removed: 0,
				});
				expect({ messages: messages(db), requests: requests(db), pairs: pairs(db) }).toEqual(settled);
			});
		}
	}

	for (const offset of [-1001, -1000, 1000, 1001]) {
		it(`uses the explicit tight mapped-client window at offset ${offset}`, async () => {
			const db = await database();
			await localTranscript(db, "client-window", [{ id: "judge" }]);
			await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + offset })]);
			await sync(db, { journaledGatewayClients: "OMP", nativeZeroClientWindowMs: 1000 });
			const eligible = Math.abs(offset) <= 1000;
			expect(request(db, "wire").linked_message_id).toBe(eligible ? message(db, "judge").id : null);
			expect(message(db, "judge").tokens_from_gateway).toBe(eligible ? 1 : 0);
			expect(pairs(db)).toHaveLength(eligible ? 1 : 0);
			expect(messages(db)).toHaveLength(eligible ? 1 : 2);
		});
	}

	for (const offset of [-3001, -3000, 3000, 3001]) {
		it(`uses the measured three-second mapped-client default at offset ${offset}`, async () => {
			const db = await database();
			await localTranscript(db, "client-default-window", [{ id: "judge" }]);
			await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + offset })]);
			await sync(db, { journaledGatewayClients: "OMP" });
			const eligible = Math.abs(offset) <= 3000;
			expect(request(db, "wire").linked_message_id).toBe(eligible ? message(db, "judge").id : null);
			expect(pairs(db)).toHaveLength(eligible ? 1 : 0);
		});
	}

	for (const [client, policy] of [
		["Unmapped Client", "Unmapped Client"],
		["omp", "omp"],
		["OMP", "!OMP"],
		["OMP", ""],
	] as const) {
		it(`requires both a mapped exact client identity and journaled coverage for ${client}/${policy}`, async () => {
			const db = await database();
			await localTranscript(db, "client-policy", [{ id: "judge" }]);
			const original = message(db, "judge");
			await spool([gateway("wire", { virtual_key_name: client, session_id: null })]);
			await sync(db, { journaledGatewayClients: policy, nativeZeroClientWindowMs: 1000 });
			expect(request(db, "wire").linked_message_id).toBeNull();
			expect(request(db, "wire").promoted_message_id).not.toBeNull();
			expect(message(db, "judge")).toEqual(original);
			expect(pairs(db)).toEqual([]);
		});
	}

	it("never falls back to a mapped client when a present gateway scope contradicts the local scope", async () => {
		const db = await database();
		await localTranscript(db, "client-scope-conflict", [{ id: "judge" }]);
		const original = message(db, "judge");
		await spool([gateway("wire", { virtual_key_name: "OMP", session_id: OTHER_SCOPE })]);
		await sync(db, { journaledGatewayClients: "OMP", nativeZeroClientWindowMs: 1000 });
		expect(request(db, "wire").linked_message_id).toBeNull();
		expect(message(db, "judge")).toEqual(original);
		expect(pairs(db)).toEqual([]);
	});

	for (const [description, options, marker] of [
		["wrong machine", { machine: "Linux" }, 1],
		["non-OMP agent", { agent: "claude" }, 1],
		["missing explicit journal kind", { nativeKind: false }, 0],
		["numeric rather than boolean journal proof", { nativeKind: 1 }, 0],
		["missing explicit protocol", { omitProtocol: true }, 0],
		["missing explicit provider", { omitProvider: true }, 0],
		["non-native protocol", { api: "openai-responses" }, 0],
	] satisfies [string, Parameters<typeof agentsViewNative>[2], number][]) {
		it(`does not use an Example Laptop client to enrich AgentsView metadata with ${description}`, async () => {
			const db = await database();
			const external = await agentsViewNative(db, "ineligible-mac", options);
			expect(external.is_model_usage).toBe(marker);
			if (marker === 0) {
				expect(external).toMatchObject({
					provider: options.omitProvider ? "omp" : "unknown",
					raw_provider: options.omitProvider ? "omp" : "bifrost",
					raw_model: "drex-v1.5",
					api: "agentsview",
					stop_reason: "stop",
				});
				expect(getMessageById(external.id)).toMatchObject({ isModelUsage: false });
			}
			await spool([gateway("wire", { virtual_key_name: "Example Laptop", session_id: null })]);
			await sync(db, { journaledGatewayClients: "Example Laptop", nativeZeroClientWindowMs: 1000 });
			expect(request(db, "wire").linked_message_id).toBeNull();
			expect(messages(db).find(row => row.id === external.id)).toEqual(external);
			expect(pairs(db)).toEqual([]);
		});
	}

	for (const [status, stopReason] of [
		["error", "error"],
		["cancelled", "aborted"],
		["success", "error"],
		["error", "stop"],
		["success", "unknown"],
		[" SuCcEsS ", "error"],
		[null, "stop"],
		[null, "unknown"],
	] as const) {
		it(`pairs an unscoped OMP wire ${status} with local ${stopReason} six milliseconds away`, async () => {
			const db = await database();
			await localTranscript(db, "client-outcome", [{ id: "judge", stopReason }]);
			const original = message(db, "judge");
			await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6, status })]);
			expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
			expect(request(db, "wire")).toMatchObject({ linked_message_id: original.id, status });
			expect(message(db, "judge")).toMatchObject({
				stop_reason: stopReason,
				total_tokens: 190,
				tokens_from_gateway: 1,
			});
			expect(pairs(db)).toHaveLength(1);
			expect(getMessageById(original.id)).toMatchObject({ gatewayStatus: status });
		});
	}

	for (const [status, stopReason] of [
		["success", "stop"],
		["success", "answered"],
		["error", "error"],
		["cancelled", "aborted"],
		["success", "error"],
		["error", "stop"],
		["success", "unknown"],
		[null, "unknown"],
	] as const) {
		it(`imports explicit Example Laptop native proof and preserves its ${status}/${stopReason} outcome`, async () => {
			const db = await database();
			const external = await agentsViewNative(db, "mac-outcome", { stopReason });
			expect(external).toMatchObject({ is_model_usage: 1, stop_reason: stopReason });
			await spool([gateway("wire", { virtual_key_name: "Example Laptop", session_id: null, status })]);
			expect(
				await sync(db, { journaledGatewayClients: "Example Laptop", nativeZeroClientWindowMs: 1000 }),
			).toMatchObject({
				linked: 1,
				promoted: 0,
			});
			expect(request(db, "wire").linked_message_id).toBe(external.id);
			expect(messages(db)[0]).toMatchObject({ stop_reason: stopReason, total_tokens: 190, tokens_from_gateway: 1 });
			expect(getMessageById(external.id)).toMatchObject({ isModelUsage: true, tokensFromGateway: true });
		});
	}

	it("keeps explicit native AgentsView proof with an absent outcome instead of inventing success", async () => {
		const db = await database();
		const external = await agentsViewNative(db, "missing-outcome", { omitOutcome: true });
		expect(external).toMatchObject({ is_model_usage: 1, stop_reason: "unknown" });
		await spool([gateway("wire", { virtual_key_name: "Example Laptop", session_id: null, timestamp: BASE + 6 })]);
		expect(await sync(db, { journaledGatewayClients: "Example Laptop" })).toMatchObject({ linked: 1, promoted: 0 });
		expect(getMessageById(external.id)).toMatchObject({
			stopReason: "unknown",
			gatewayStatus: "success",
			tokensFromGateway: true,
		});
	});

	for (const cost of [0.5, 0, null]) {
		it(`pairs differing positive native usage while retaining local accounting over wire cost ${cost}`, async () => {
			const db = await database();
			await localTranscript(db, "positive-client", [
				{ id: "judge", usage: positiveUsage(), stopReason: "error", errorMessage: "local native error" },
			]);
			const local = message(db, "judge");
			const original = getMessageById(local.id)!;
			await spool([
				gateway("wire", {
					virtual_key_name: "OMP",
					session_id: null,
					timestamp: BASE + 6,
					prompt_tokens: 777,
					completion_tokens: 88,
					total_tokens: 865,
					cache_read_tokens: 0,
					cache_write_tokens: 0,
					cost,
				}),
			]);
			expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
			expect(getMessageById(local.id)).toEqual({ ...original, provider: "Drex", gatewayStatus: "success" });
			expect(message(db, "judge")).toMatchObject({
				tokens_from_gateway: 0,
				cost_total: 0.125,
				cost_provenance: "source",
				source_cost: JSON.stringify(positiveUsage().cost),
			});
			// The wire's public estimate must not replace the positive local charge.
			const wire = request(db, "wire");
			const sourceBilled = cost !== null && cost > 0;
			expect(wire).toMatchObject({
				linked_message_id: local.id,
				cost_provenance: sourceBilled ? "source" : "catalog-public",
				pricing_reason: null,
				source_cost: cost === null ? null : JSON.stringify({ total: cost }),
				status: "success",
			});
			expect(wire.cost).toBeCloseTo(sourceBilled ? cost : (777 * 0.06) / 1_000_000, 12);
			expect(pairUsageSource(db, "wire")).toBe("local");
			expect(messages(db)).toHaveLength(1);
			expect(getOverallStats(null)).toMatchObject({
				totalRequests: 1,
				totalInputTokens: 100,
				totalOutputTokens: 40,
				totalCacheReadTokens: 30,
				totalCacheWriteTokens: 20,
				totalCost: 0.125,
			});
		});
	}

	it("prefers exact known normalized input/output over a closer candidate with a compatible outcome", async () => {
		const db = await database();
		await localTranscript(db, "client-exact-rank", [
			{
				id: "near-compatible",
				timestamp: BASE + 5,
				usage: { ...positiveUsage(0.25), input: 110, output: 45, totalTokens: 205 },
			},
			{ id: "far-exact", timestamp: BASE + 2500, usage: positiveUsage(), stopReason: "error" },
		]);
		const near = message(db, "near-compatible");
		const far = message(db, "far-exact");
		const nearOriginal = getMessageById(near.id);
		const farOriginal = getMessageById(far.id)!;
		await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6 })]);
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
		expect(request(db, "wire").linked_message_id).toBe(far.id);
		expect(getMessageById(near.id)).toEqual(nearOriginal);
		expect(getMessageById(far.id)).toEqual({ ...farOriginal, provider: "Drex", gatewayStatus: "success" });
		expect(pairUsageSource(db, "wire")).toBe("local");
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.375 });
	});

	it("prefers a compatible outcome over a closer candidate when neither has exact usage", async () => {
		const db = await database();
		await localTranscript(db, "client-outcome-rank", [
			{
				id: "near-error",
				timestamp: BASE + 5,
				stopReason: "error",
				usage: { ...positiveUsage(0.25), input: 110, output: 45, totalTokens: 205 },
			},
			{
				id: "far-success",
				timestamp: BASE + 2500,
				usage: { ...positiveUsage(), input: 120, output: 50, totalTokens: 220 },
			},
		]);
		const near = message(db, "near-error");
		const far = message(db, "far-success");
		const nearOriginal = getMessageById(near.id);
		const farOriginal = getMessageById(far.id)!;
		await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6 })]);
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
		expect(request(db, "wire").linked_message_id).toBe(far.id);
		expect(getMessageById(near.id)).toEqual(nearOriginal);
		expect(getMessageById(far.id)).toEqual({ ...farOriginal, provider: "Drex", gatewayStatus: "success" });
		expect(pairUsageSource(db, "wire")).toBe("local");
	});

	it("never treats unknown wire counters as an exact zero preference over compatible positive local usage", async () => {
		const db = await database();
		await localTranscript(db, "client-unknown-rank", [
			{ id: "near-zero", timestamp: BASE + 5, stopReason: "error" },
			{ id: "far-positive", timestamp: BASE + 2500, usage: positiveUsage() },
		]);
		const positive = message(db, "far-positive");
		const original = getMessageById(positive.id)!;
		await spool([
			gateway("wire", {
				virtual_key_name: "OMP",
				session_id: null,
				timestamp: BASE + 6,
				prompt_tokens: null,
				completion_tokens: null,
				total_tokens: null,
				cache_read_tokens: null,
				cache_write_tokens: null,
			}),
		]);
		await sync(db, { journaledGatewayClients: "OMP" });
		expect(request(db, "wire").linked_message_id).toBe(positive.id);
		expect(getMessageById(positive.id)).toEqual({ ...original, provider: "Drex", gatewayStatus: "success" });
		expect(message(db, "near-zero")).toMatchObject({ total_tokens: 0, tokens_from_gateway: 0 });
		expect(pairUsageSource(db, "wire")).toBe("local");
	});

	it("keeps positive OMP and Example Laptop ownership separate even when foreign-client usage matches exactly", async () => {
		const db = await database();
		await localTranscript(db, "positive-local-client", [{ id: "local", usage: positiveUsage() }]);
		const local = message(db, "local");
		const mac = await agentsViewNative(db, "positive-mac-client", {
			timestamp: BASE + 500,
			usage: { ...positiveUsage(0.25), input: 110, output: 45, totalTokens: 205 },
		});
		const localOriginal = getMessageById(local.id)!;
		const macOriginal = getMessageById(mac.id)!;
		await spool([
			gateway("wire-mac", { virtual_key_name: "Example Laptop", session_id: null, timestamp: BASE + 6 }),
			gateway("wire-local", {
				virtual_key_name: "OMP",
				session_id: null,
				timestamp: BASE + 500,
				prompt_tokens: 160,
				completion_tokens: 45,
				total_tokens: 205,
			}),
		]);
		expect(await sync(db, { journaledGatewayClients: "OMP,Example Laptop" })).toMatchObject({
			linked: 2,
			promoted: 0,
		});
		expect(request(db, "wire-local").linked_message_id).toBe(local.id);
		expect(request(db, "wire-mac").linked_message_id).toBe(mac.id);
		expect(getMessageById(local.id)).toEqual({ ...localOriginal, provider: "Drex", gatewayStatus: "success" });
		expect(getMessageById(mac.id)).toEqual({ ...macOriginal, provider: "Drex", gatewayStatus: "success" });
		expect(pairUsageSource(db, "wire-local")).toBe("local");
		expect(pairUsageSource(db, "wire-mac")).toBe("local");
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.375 });
	});

	for (const [client, offset, reason] of [
		["OMP", 6600, "outside the three-second window"],
		["Example Laptop", 6, "owned by the wrong canonical source"],
	] as const) {
		it(`migrates a legacy exact native link ${reason} when mapped-client coverage becomes active`, async () => {
			const db = await database();
			await localTranscript(db, "legacy-client-exact", [{ id: "judge", usage: positiveUsage() }]);
			const local = message(db, "judge");
			const authoritative = getMessageById(local.id)!;
			await spool([gateway("wire", { virtual_key_name: client, session_id: null, timestamp: BASE + offset })]);
			expect(await sync(db, { journaledGatewayClients: `!${client}` })).toMatchObject({ linked: 1, promoted: 0 });
			expect(request(db, "wire").linked_message_id).toBe(local.id);
			expect(pairs(db)).toEqual([]);
			const facts = rawGatewayFacts(db, "wire");

			expect(await sync(db, { journaledGatewayClients: client })).toMatchObject({
				linked: 0,
				promoted: 1,
				removed: 0,
			});
			expect(request(db, "wire")).toMatchObject({ linked_message_id: null, accounting_status: "gateway" });
			expect(request(db, "wire").promoted_message_id).not.toBeNull();
			expect(getMessageById(local.id)).toEqual({ ...authoritative, provider: "Drex" });
			expect(pairs(db)).toEqual([]);
			expect(rawGatewayFacts(db, "wire")).toEqual(facts);
			expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.625 });
			const settled = { messages: messages(db), requests: requests(db) };
			expect(await sync(db, { journaledGatewayClients: client })).toMatchObject({
				linked: 0,
				promoted: 0,
				removed: 0,
			});
			expect({ messages: messages(db), requests: requests(db) }).toEqual(settled);
		});
	}

	for (const exact of [true, false]) {
		for (const offset of [-3001, -3000, 3000, 3001, 6600, 8000]) {
			it(`keeps positive ${exact ? "exact" : "differing"} usage inside the three-second client cap at ${offset}`, async () => {
				const db = await database();
				await localTranscript(db, "positive-window", [
					{ id: "judge", usage: positiveUsage(), stopReason: "error" },
				]);
				const local = message(db, "judge");
				const original = getMessageById(local.id)!;
				await spool([
					gateway("wire", {
						virtual_key_name: "OMP",
						session_id: null,
						timestamp: BASE + offset,
						...(exact ? {} : { prompt_tokens: 160, completion_tokens: 41, total_tokens: 201 }),
					}),
				]);
				await sync(db, { journaledGatewayClients: "OMP" });
				const eligible = Math.abs(offset) <= 3000;
				expect(request(db, "wire").linked_message_id).toBe(eligible ? local.id : null);
				expect(getMessageById(local.id)).toEqual(
					eligible ? { ...original, provider: "Drex", gatewayStatus: "success" } : original,
				);
				expect(pairUsageSource(db, "wire")).toBe(eligible ? "local" : undefined);
				expect(messages(db)).toHaveLength(eligible ? 1 : 2);
			});
		}
	}

	for (const mode of ["local", "gateway"] as const) {
		it(`keeps stable one-to-one client ties and idempotent rollups in ${mode} accounting mode`, async () => {
			const db = await database();
			const usage = mode === "local" ? positiveUsage() : zeroUsage();
			const file = await localTranscript(db, "client-stable-ties", [
				{ id: "judge-a", usage },
				{ id: "judge-b", usage },
			]);
			await spool([
				gateway("wire-b", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6 }),
				gateway("wire-a", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6 }),
			]);
			expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 2, promoted: 0 });
			expect(new Set(requests(db).map(row => row.linked_message_id)).size).toBe(2);
			expect(requests(db).every(row => row.linked_message_id !== null)).toBe(true);
			expect(pairUsageSource(db, "wire-a")).toBe(mode);
			expect(pairUsageSource(db, "wire-b")).toBe(mode);
			const settled = { messages: messages(db), requests: requests(db), pairs: pairs(db) };
			await refreshRollups();
			expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({
				linked: 0,
				promoted: 0,
				removed: 0,
			});
			expect({ messages: messages(db), requests: requests(db), pairs: pairs(db) }).toEqual(settled);
			expect(getRollupStatus().dirtyHours).toBe(0);

			insertMessageStats((await parseSessionFile(file)).stats);
			expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({
				linked: 2,
				promoted: 0,
				removed: 0,
			});
			expect({ messages: messages(db), requests: requests(db), pairs: pairs(db) }).toEqual(settled);
			expect(getOverallStats(null)).toMatchObject({
				totalRequests: 2,
				totalCost: mode === "local" ? 0.25 : 1,
			});
		});
	}

	it("retains authoritative client usage through idempotent sync, reparsing, rebuilding and a competing request", async () => {
		const db = await database();
		const file = await localTranscript(db, "durable-positive", [
			{ id: "judge", usage: positiveUsage(), stopReason: "error" },
		]);
		const local = message(db, "judge");
		const original = getMessageById(local.id)!;
		const observation = gateway("wire", {
			virtual_key_name: "OMP",
			session_id: null,
			timestamp: BASE + 6,
			prompt_tokens: 777,
			completion_tokens: 88,
			total_tokens: 865,
		});
		const wireFile = await spool([observation]);
		await sync(db, { journaledGatewayClients: "OMP" });
		expect(getMessageById(local.id)).toEqual({ ...original, provider: "Drex", gatewayStatus: "success" });
		expect(pairUsageSource(db, "wire")).toBe("local");
		const ownership = pairs(db);
		await refreshRollups();
		const settled = { messages: messages(db), requests: requests(db), pairs: pairs(db) };
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect({ messages: messages(db), requests: requests(db), pairs: pairs(db) }).toEqual(settled);
		expect(getRollupStatus().dirtyHours).toBe(0);

		insertMessageStats((await parseSessionFile(file)).stats);
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0, removed: 0 });
		expect(getMessageById(local.id)).toEqual({ ...original, provider: "Drex", gatewayStatus: "success" });
		expect(pairs(db)).toEqual(ownership);
		await rebuild(file);
		const replacementId = message(db, "judge").id;
		expect(replacementId).not.toBe(local.id);
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 1, promoted: 0 });
		expect(getMessageById(replacementId)).toEqual({
			...original,
			provider: "Drex",
			id: replacementId,
			gatewayStatus: "success",
		});
		expect(pairUsageSource(db, "wire")).toBe("local");
		expect(pairs(db)).toEqual(ownership);
		await refreshRollups();
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect(getRollupStatus().dirtyHours).toBe(0);

		await fs.appendFile(wireFile, `${JSON.stringify({ ...observation, source_id: "wire-competing" })}\n`);
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 0, promoted: 1, removed: 0 });
		expect(request(db, "wire").linked_message_id).toBe(replacementId);
		expect(request(db, "wire-competing").linked_message_id).toBeNull();
		expect(pairs(db)).toHaveLength(1);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.625 });
	});

	for (const mode of ["local", "gateway"] as const) {
		it(`retains a ${mode}-accounted client pair when gateway outcome changes from matching to contradictory`, async () => {
			const db = await database();
			await localTranscript(db, "changed-client-outcome", [
				{ id: "judge", stopReason: "error", usage: mode === "local" ? positiveUsage() : zeroUsage() },
			]);
			const local = message(db, "judge");
			const observation = gateway("wire", {
				virtual_key_name: "OMP",
				session_id: null,
				timestamp: BASE + 6,
				status: "error",
			});
			const wireFile = await spool([observation]);
			await sync(db, { journaledGatewayClients: "OMP" });
			const ownership = pairs(db);
			expect(pairUsageSource(db, "wire")).toBe(mode);
			await fs.appendFile(wireFile, `${JSON.stringify({ ...observation, status: "success" })}\n`);
			await sync(db, { journaledGatewayClients: "OMP" });
			expect(pairs(db)).toEqual(ownership);
			expect(request(db, "wire")).toMatchObject({ linked_message_id: local.id, status: "success" });
			expect(getMessageById(local.id)).toMatchObject({
				stopReason: "error",
				gatewayStatus: "success",
				tokensFromGateway: mode === "gateway",
			});
			expect(pairUsageSource(db, "wire")).toBe(mode);
			expect(messages(db)).toHaveLength(1);
			expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: mode === "local" ? 0.125 : 0.5 });
			expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({
				linked: 0,
				promoted: 0,
				removed: 0,
			});
		});
	}

	it("transitions an enriched client pair to authoritative local accounting when positive native usage arrives", async () => {
		const db = await database();
		const file = await localTranscript(db, "client-positive-cutover", [{ id: "judge", stopReason: "error" }]);
		await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6 })]);
		await sync(db, { journaledGatewayClients: "OMP" });
		const local = message(db, "judge");
		const ownership = pairs(db);
		expect(pairUsageSource(db, "wire")).toBe("gateway");
		await writeTranscript(file, [
			{
				id: "judge",
				stopReason: "error",
				usage: { ...positiveUsage(), input: 110, output: 45, totalTokens: 205 },
			},
		]);
		insertMessageStats((await parseSessionFile(file)).stats);
		const authoritative = getMessageById(local.id)!;
		await sync(db, { journaledGatewayClients: "OMP" });
		expect(getMessageById(local.id)).toEqual({ ...authoritative, provider: "Drex", gatewayStatus: "success" });
		expect(pairUsageSource(db, "wire")).toBe("local");
		expect(pairs(db)).toEqual(ownership);
		expect(message(db, "judge")).toMatchObject({ total_tokens: 205, tokens_from_gateway: 0, cost_total: 0.125 });
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalInputTokens: 110, totalCost: 0.125 });
		expect(await sync(db, { journaledGatewayClients: "OMP" })).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
	});

	it("does not replace a locally accounted pair with wire usage when a later authoritative reparse reports zeros", async () => {
		const db = await database();
		const file = await localTranscript(db, "client-local-zero-reparse", [
			{ id: "judge", usage: positiveUsage(), stopReason: "error" },
		]);
		await spool([
			gateway("wire", { virtual_key_name: "OMP", session_id: null, timestamp: BASE + 6, completion_tokens: 88 }),
		]);
		await sync(db, { journaledGatewayClients: "OMP" });
		const local = message(db, "judge");
		expect(pairUsageSource(db, "wire")).toBe("local");
		await writeTranscript(file, [{ id: "judge", stopReason: "error" }]);
		insertMessageStats((await parseSessionFile(file)).stats);
		const authoritative = getMessageById(local.id)!;
		await sync(db, { journaledGatewayClients: "OMP" });
		expect(getMessageById(local.id)).toEqual({ ...authoritative, provider: "Drex", gatewayStatus: "success" });
		expect(pairUsageSource(db, "wire")).toBe("local");
		expect(message(db, "judge")).toMatchObject({ total_tokens: 0, tokens_from_gateway: 0, cost_total: 0 });
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalInputTokens: 0, totalCost: 0 });
	});

	it("retains a valid client pair after journaled coverage expires, but releases contradictory client identity", async () => {
		const db = await database();
		await localTranscript(db, "client-policy-expiry", [{ id: "judge", usage: zeroUsage(0.125) }]);
		const original = message(db, "judge");
		const wireFile = await spool([gateway("wire", { virtual_key_name: "OMP", session_id: null })]);
		await sync(db, { journaledGatewayClients: "OMP", nativeZeroClientWindowMs: 1000 });
		const canonical = message(db, "judge");
		const ownership = pairs(db);
		const later = NOW + 8 * 24 * 60 * MINUTE;
		expect(await sync(db, { now: later, journaledGatewayClients: "", nativeZeroClientWindowMs: 1000 })).toMatchObject(
			{ linked: 0, promoted: 0, removed: 0 },
		);
		expect(message(db, "judge")).toEqual(canonical);
		expect(pairs(db)).toEqual(ownership);

		await fs.appendFile(
			wireFile,
			`${JSON.stringify(gateway("wire", { virtual_key_name: "Unmapped Client", session_id: null }))}\n`,
		);
		await sync(db, {
			now: later,
			journaledGatewayClients: "Unmapped Client",
			nativeZeroClientWindowMs: 1000,
		});
		expect(message(db, "judge")).toEqual(original);
		expect(pairs(db)).toEqual([]);
		expect(request(db, "wire")).toMatchObject({ linked_message_id: null, accounting_status: "gateway" });
		expect(messages(db)).toHaveLength(2);
	});
});

describe("zero-journal wire accounting precedence", () => {
	for (const [wireCost, localCost, expectedCost, unpriced] of [
		[0.5, 0.125, 0.5, 0],
		[0, 0.125, 0.125, 0],
		[null, 0.125, 0.125, 0],
		[null, 0, 0, 1],
		[null, undefined, 0, 1],
	] as const) {
		it(`resolves wire cost ${wireCost} with original local source cost ${localCost}`, async () => {
			const db = await database();
			const usage = localCost === undefined ? { ...zeroUsage(), cost: undefined } : zeroUsage(localCost);
			await localTranscript(db, "cost", [{ id: "judge", usage }]);
			await spool([gateway("wire", { cost: wireCost })]);
			await sync(db);
			expect(messages(db)).toHaveLength(1);
			expect(message(db, "judge")).toMatchObject({
				cost_total: expectedCost,
				cost_unpriced: unpriced,
				tokens_from_gateway: 1,
				tokens_known: 1,
			});
			expect(getMessageById(message(db, "judge").id)).toMatchObject({ costUnpriced: unpriced === 1 });
			expect(request(db, "wire").cost).toBe(wireCost === 0 ? null : wireCost);
			expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: expectedCost });
		});
	}

	for (const [description, wire, expected] of [
		[
			"all counters missing",
			{
				prompt_tokens: null,
				completion_tokens: null,
				total_tokens: null,
				cache_read_tokens: null,
				cache_write_tokens: null,
			},
			{
				input_tokens: 0,
				output_tokens: 0,
				total_tokens: 0,
				cache_read_tokens: 0,
				cache_write_tokens: 0,
				tokens_known: 0,
			},
		],
		[
			"output and total missing",
			{ completion_tokens: null, total_tokens: null },
			{
				input_tokens: 100,
				output_tokens: 0,
				total_tokens: 150,
				cache_read_tokens: 30,
				cache_write_tokens: 20,
				tokens_known: 0,
			},
		],
		[
			"prompt missing",
			{ prompt_tokens: null },
			{
				input_tokens: 0,
				output_tokens: 40,
				total_tokens: 190,
				cache_read_tokens: 30,
				cache_write_tokens: 20,
				tokens_known: 0,
			},
		],
		[
			"cache reads missing",
			{ cache_read_tokens: null },
			{
				input_tokens: 130,
				output_tokens: 40,
				total_tokens: 190,
				cache_read_tokens: 0,
				cache_write_tokens: 20,
				tokens_known: 1,
			},
		],
		[
			"total missing",
			{ total_tokens: null },
			{
				input_tokens: 100,
				output_tokens: 40,
				total_tokens: 190,
				cache_read_tokens: 30,
				cache_write_tokens: 20,
				tokens_known: 1,
			},
		],
	] satisfies [string, Partial<GatewayRecord>, Partial<StoredMessage>][]) {
		it(`accounts for measured input/output when ${description}`, async () => {
			const db = await database();
			await localTranscript(db, "unknown-wire", [{ id: "judge" }]);
			await spool([gateway("wire", wire)]);
			expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0 });
			expect(message(db, "judge")).toMatchObject({
				...expected,
				tokens_from_gateway: 1,
				cost_total: 0.5,
			});
			expect(getMessageById(message(db, "judge").id)).toMatchObject({
				tokensKnown: expected.tokens_known === 1,
				tokensFromGateway: true,
			});
			expect(request(db, "wire")).toMatchObject(wire);
			expect(messages(db)).toHaveLength(1);
		});
	}

	it("retains complete measured usage when a paired gateway refresh loses counters", async () => {
		const db = await database();
		await localTranscript(db, "complete-wire", [{ id: "judge" }]);
		const file = await spool([gateway("wire", { cost: null })]);
		await sync(db);
		const measured = message(db, "judge");
		await fs.appendFile(
			file,
			`${JSON.stringify(
				gateway("wire", {
					prompt_tokens: null,
					completion_tokens: null,
					total_tokens: null,
					cache_read_tokens: null,
					cache_write_tokens: null,
					cost: null,
				}),
			)}\n`,
		);
		await sync(db);
		expect(message(db, "judge")).toEqual(measured);
	});

	it("keeps an empty failed journal and gateway pair failed without unknown spend", async () => {
		const db = await database();
		await localTranscript(db, "failed-no-report", [{ id: "judge", stopReason: "error" }]);
		await spool([
			gateway("wire", {
				status: "error",
				stop_reason: "error",
				prompt_tokens: null,
				completion_tokens: null,
				total_tokens: null,
				cache_read_tokens: null,
				cache_write_tokens: null,
				cost: null,
			}),
		]);
		await sync(db);
		expect(message(db, "judge")).toMatchObject({
			stop_reason: "error",
			cost_provenance: "no-usage",
			cost_unpriced: 0,
			cost_total: 0,
			tokens_from_gateway: 1,
		});
		expect(messages(db)).toHaveLength(1);
	});

	it("preserves newly complete journal counters through exact pairing and release", async () => {
		const db = await database();
		const file = await localTranscript(db, "complete-reparse", [{ id: "judge" }]);
		await spool([
			gateway("wire", {
				prompt_tokens: null,
				completion_tokens: null,
				total_tokens: null,
				cache_read_tokens: null,
				cache_write_tokens: null,
				cost: null,
			}),
		]);
		db.query("UPDATE messages SET gateway_request_id = 'wire' WHERE entry_id = 'judge'").run();
		await sync(db);
		await writeTranscript(file, [{ id: "judge", usage: positiveUsage(0) }]);
		insertMessageStats((await parseSessionFile(file)).stats);
		db.query("UPDATE messages SET gateway_request_id = 'wire' WHERE entry_id = 'judge'").run();
		const measured = message(db, "judge");
		await sync(db);
		expect(message(db, "judge")).toMatchObject({
			input_tokens: 100,
			output_tokens: 40,
			total_tokens: 190,
			tokens_known: 1,
			tokens_from_gateway: 0,
		});
		expect(pairUsageSource(db, "wire")).toBe("local");
		expect(
			db
				.query<{ original_token_usage: string }, []>(
					"SELECT original_token_usage FROM native_zero_usage_pairs WHERE gateway_source_id = 'wire'",
				)
				.get()!.original_token_usage,
		).toBe(
			JSON.stringify({
				input: 100,
				output: 40,
				cacheRead: 30,
				cacheWrite: 20,
				totalTokens: 190,
			}),
		);
		// Exercise the persisted snapshot restoration path as well as the attach guard.
		db.run("UPDATE native_zero_usage_pairs SET usage_source = 'gateway' WHERE gateway_source_id = 'wire'");
		db.run(`UPDATE messages SET tokens_from_gateway = 1, input_tokens = 0, output_tokens = 0,
			cache_read_tokens = 0, cache_write_tokens = 0, total_tokens = 0 WHERE entry_id = 'judge'`);
		db.run("UPDATE gateway_requests SET status = 'processing' WHERE source_id = 'wire'");
		createNativeZeroUsageReconciler(db, { sessionWindowMs: 15 * MINUTE, clientWindowMs: 3000 }).restore();
		expect(message(db, "judge")).toEqual(measured);
		expect(pairs(db)).toEqual([]);
	});

	it("adds token snapshots to existing pair tables without discarding saved owners", async () => {
		const db = await database();
		await localTranscript(db, "legacy-pair-snapshot", [{ id: "judge" }]);
		await spool([gateway("wire")]);
		await sync(db);
		const saved = pairs(db);
		db.run("ALTER TABLE native_zero_usage_pairs DROP COLUMN original_token_usage");
		ensureSourceSchema(db);
		expect(pairs(db)).toEqual(saved);
		expect(db.query("SELECT original_token_usage FROM native_zero_usage_pairs").get()).toEqual({
			original_token_usage: null,
		});
	});

	it("clamps uncached input at zero without changing the wire cache or total counters", async () => {
		const db = await database();
		await localTranscript(db, "cached-wire", [{ id: "judge" }]);
		await spool([gateway("wire", { prompt_tokens: 20, total_tokens: 90 })]);
		await sync(db);
		expect(message(db, "judge")).toMatchObject({
			input_tokens: 0,
			output_tokens: 40,
			cache_read_tokens: 30,
			cache_write_tokens: 20,
			total_tokens: 90,
			tokens_known: 1,
			tokens_from_gateway: 1,
		});
	});
});

describe("durable zero-journal ownership and rollups", () => {
	it("retracts a rolled gateway promotion on late pairing and reports only the actual canonical deletion", async () => {
		const db = await database();
		const observation = gateway("late-wire");
		await spool([observation]);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 1, removed: 0 });
		const promotedId = request(db, "late-wire").promoted_message_id;
		expect(promotedId).not.toBeNull();
		const facts = rawGatewayFacts(db, "late-wire");
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: 0.5 });

		await localTranscript(db, "late-zero", [{ id: "judge" }]);
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.5 });
		expect(reconcileExternalSources(db, { now: NOW, journaledGatewayClients: "" })).toEqual({
			linked: 1,
			promoted: 0,
			removed: 1,
		});
		expect(db.query("SELECT id FROM messages WHERE id = ?").get(promotedId)).toBeNull();
		expect(request(db, "late-wire")).toMatchObject({
			linked_message_id: message(db, "judge").id,
			promoted_message_id: null,
			accounting_status: "linked",
		});
		expect(rawGatewayFacts(db, "late-wire")).toEqual(facts);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 40,
			totalCost: 0.5,
		});
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 40,
			totalCost: 0.5,
		});

		const settled = { messages: messages(db), requests: requests(db), pairs: pairs(db) };
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect({ messages: messages(db), requests: requests(db), pairs: pairs(db) }).toEqual(settled);
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("reapplies wire usage after reparsing the original zero journal, then leaves settled rollups untouched", async () => {
		const db = await database();
		const file = await localTranscript(db, "reparse", [{ id: "judge", usage: zeroUsage(0.125) }]);
		await spool([gateway("wire")]);
		await sync(db);
		const canonical = message(db, "judge");
		const ownership = pairs(db);
		const facts = rawGatewayFacts(db, "wire");

		insertMessageStats((await parseSessionFile(file)).stats);
		expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0, removed: 0 });
		expect(message(db, "judge")).toEqual(canonical);
		expect(pairs(db)).toEqual(ownership);
		expect(rawGatewayFacts(db, "wire")).toEqual(facts);
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect(message(db, "judge")).toEqual(canonical);
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("reattaches a persisted logical pair to a rebuilt zero row with a different database ID", async () => {
		const db = await database();
		const file = await localTranscript(db, "rebuild", [{ id: "judge", usage: zeroUsage(0.125) }]);
		await spool([gateway("wire")]);
		await sync(db);
		const previousId = message(db, "judge").id;
		const ownership = pairs(db);
		await rebuild(file);
		const replacement = message(db, "judge");
		expect(replacement.id).not.toBe(previousId);
		expect(replacement).toMatchObject({ total_tokens: 0, is_model_usage: 1, tokens_from_gateway: 0 });

		expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0, removed: 0 });
		expect(request(db, "wire").linked_message_id).toBe(replacement.id);
		expect(message(db, "judge")).toMatchObject({
			total_tokens: 190,
			input_tokens: 100,
			cost_total: 0.5,
			tokens_from_gateway: 1,
		});
		expect(pairs(db)).toEqual(ownership);
		expect(messages(db)).toHaveLength(1);
		await refreshRollups();
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("follows a proven logical pair across fork/file ownership changes even when the new header scope differs", async () => {
		const db = await database();
		const entries = [{ id: "judge", usage: zeroUsage(0.125) }];
		const parentFile = await localTranscript(db, "parent", entries);
		await spool([gateway("wire")]);
		await sync(db);
		const oldId = message(db, "judge").id;
		const childFile = path.join(tempRoot(), "transcripts", "moved-child.jsonl");
		await writeTranscript(parentFile, []);
		await writeTranscript(childFile, entries, OTHER_SCOPE);
		registerLocalSession(db, childFile, OTHER_SCOPE, [], { host: "local" });
		applySessionParseResults([
			{ sessionFile: childFile, result: await parseSessionFile(childFile), rebuild: true, replay: false },
			{ sessionFile: parentFile, result: await parseSessionFile(parentFile), rebuild: true, replay: false },
		]);
		expect(message(db, "judge")).toMatchObject({ session_file: childFile, total_tokens: 0, tokens_from_gateway: 0 });
		expect(message(db, "judge").id).not.toBe(oldId);

		expect(await sync(db)).toMatchObject({ linked: 1, promoted: 0, removed: 0 });
		expect(message(db, "judge")).toMatchObject({
			session_file: childFile,
			total_tokens: 190,
			tokens_from_gateway: 1,
		});
		expect(pairs(db)).toEqual([
			{ gateway_source_id: "wire", entry_id: "judge", entry_timestamp: BASE, session_file: parentFile },
		]);
		expect(request(db, "wire").linked_message_id).toBe(message(db, "judge").id);
		expect(messages(db)).toHaveLength(1);
	});

	it("restores existing ownership before exact matching so another request can never steal or reuse either side", async () => {
		const db = await database();
		const file = await localTranscript(db, "owners", [
			{ id: "first", timestamp: BASE + 1000 },
			{ id: "second", timestamp: BASE + 10_000 },
		]);
		const wireFile = await spool([gateway("wire-first")]);
		await sync(db);
		const firstId = message(db, "first").id;
		const secondId = message(db, "second").id;
		expect(request(db, "wire-first").linked_message_id).toBe(firstId);
		expect(message(db, "second").tokens_from_gateway).toBe(0);

		insertMessageStats((await parseSessionFile(file)).stats);
		await fs.appendFile(wireFile, `${JSON.stringify(gateway("wire-second", { timestamp: BASE + 1500 }))}\n`);
		expect(await sync(db)).toMatchObject({ linked: 2, promoted: 0, removed: 0 });
		expect(request(db, "wire-first").linked_message_id).toBe(firstId);
		expect(request(db, "wire-second").linked_message_id).toBe(secondId);
		expect(pairs(db).map(pair => pair.entry_id)).toEqual(["first", "second"]);
		expect(messages(db)).toHaveLength(2);

		await fs.appendFile(wireFile, `${JSON.stringify(gateway("wire-third", { timestamp: BASE + 2000 }))}\n`);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 1, removed: 0 });
		expect(request(db, "wire-third").linked_message_id).toBeNull();
		expect(request(db, "wire-third").promoted_message_id).not.toBeNull();
		expect(pairs(db)).toHaveLength(2);
		expect(
			new Set(
				requests(db)
					.filter(row => row.linked_message_id !== null)
					.map(row => row.linked_message_id),
			).size,
		).toBe(2);
		expect(message(db, "first").tokens_from_gateway).toBe(1);
		expect(message(db, "second").tokens_from_gateway).toBe(1);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 3, totalCost: 1.5 });
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 0, removed: 0 });
	});

	it("releases fallback ownership when authoritative positive local usage arrives and lets exact matching own it", async () => {
		const db = await database();
		const file = await localTranscript(db, "authoritative", [{ id: "judge" }]);
		await spool([gateway("wire")]);
		await sync(db);
		expect(pairs(db)).toHaveLength(1);
		await writeTranscript(file, [{ id: "judge", usage: positiveUsage(), model: "drex-v1.6" }]);
		await rebuild(file);
		const authoritative = message(db, "judge");
		expect(authoritative).toMatchObject({ tokens_from_gateway: 0, total_tokens: 190, cost_total: 0.125 });

		await sync(db);
		expect(pairs(db)).toEqual([]);
		expect(messages(db)).toEqual([{ ...authoritative, provider: "Drex" }]);
		expect(request(db, "wire")).toMatchObject({
			linked_message_id: authoritative.id,
			promoted_message_id: null,
			accounting_status: "linked",
		});
		expect(getMessageById(authoritative.id)).toMatchObject({ tokensFromGateway: false, model: "drex-v1.6" });
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: 0.125 });
	});

	it("treats a same-ID positive journal reparse as authoritative rather than reapplying saved wire accounting", async () => {
		const db = await database();
		const file = await localTranscript(db, "positive-upsert", [{ id: "judge" }]);
		await spool([gateway("wire")]);
		await sync(db);
		const originalId = message(db, "judge").id;
		await writeTranscript(file, [{ id: "judge", usage: positiveUsage() }]);
		insertMessageStats((await parseSessionFile(file)).stats);
		const authoritative = message(db, "judge");
		expect(authoritative).toMatchObject({
			id: originalId,
			input_tokens: 100,
			output_tokens: 40,
			total_tokens: 190,
			cost_total: 0.125,
			tokens_from_gateway: 0,
		});

		await sync(db);
		expect(pairs(db)).toEqual([]);
		expect(messages(db)).toEqual([{ ...authoritative, provider: "Drex" }]);
		expect(request(db, "wire").linked_message_id).toBe(originalId);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: 0.125 });
	});

	for (const [description, correction] of [
		["incompatible provider", { provider: "Classifier" }],
		["contradictory session scope", { session_id: OTHER_SCOPE }],
		["out-of-window timestamp", { timestamp: BASE + 15 * MINUTE + 1 }],
		["non-native request class", { object_type: "embedding" }],
		["contradictory outcome", { status: "error", stop_reason: "error" }],
		["unknown outcome", { status: null }],
	] satisfies [string, Partial<GatewayRecord>][]) {
		it(`restores the original zero/cost metadata when a pair invalidates through ${description}`, async () => {
			const db = await database();
			await localTranscript(db, "invalidated", [{ id: "judge", provider: "Drex", usage: zeroUsage(0.125) }]);
			const original = message(db, "judge");
			const wireFile = await spool([gateway("wire")]);
			expect(original).toMatchObject({
				cost_provenance: "source",
				source_cost: JSON.stringify(zeroUsage(0.125).cost),
			});
			await sync(db);
			expect(message(db, "judge")).toMatchObject({ total_tokens: 190, cost_total: 0.5, tokens_from_gateway: 1 });
			expect(
				db
					.query(`SELECT original_provider, original_model, original_route,
				original_cost_provenance, original_pricing_reason, original_source_cost, original_pricing_usage
				FROM native_zero_usage_pairs WHERE gateway_source_id = 'wire'`)
					.get(),
			).toEqual({
				original_provider: original.provider,
				original_model: original.model,
				original_route: original.route,
				original_cost_provenance: original.cost_provenance,
				original_pricing_reason: original.pricing_reason,
				original_source_cost: original.source_cost,
				original_pricing_usage: original.pricing_usage,
			});
			const corrected = gateway("wire", correction);
			await fs.appendFile(wireFile, `${JSON.stringify(corrected)}\n`);
			await sync(db);

			expect(message(db, "judge")).toEqual(original);
			expect(pairs(db)).toEqual([]);
			expect(request(db, "wire")).toMatchObject({ linked_message_id: null, accounting_status: "gateway" });
			expect(request(db, "wire").promoted_message_id).not.toBeNull();
			expect(rawGatewayFacts(db, "wire")).toMatchObject({ ...corrected, ingested_at: NOW });
			expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 0.625 });
		});
	}

	it("releases a permanently absent logical owner and counts the retained gateway fact normally", async () => {
		const db = await database();
		const file = await localTranscript(db, "removed-owner", [{ id: "judge" }]);
		await spool([gateway("wire")]);
		await sync(db);
		const facts = rawGatewayFacts(db, "wire");
		await writeTranscript(file, []);
		await rebuild(file);
		expect(messages(db)).toEqual([]);

		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 1, removed: 0 });
		expect(pairs(db)).toEqual([]);
		expect(request(db, "wire")).toMatchObject({ linked_message_id: null, accounting_status: "gateway" });
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({ source: "gateway", total_tokens: 190, cost_total: 0.5 });
		expect(rawGatewayFacts(db, "wire")).toEqual(facts);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: 0.5 });
	});
});
