import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { closeDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getRollupStatus, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { syncExternalSources } from "../src/sources/ingest";
import { reconcileExternalSources } from "../src/sources/reconcile";
import { ensureSourceSchema, registerLocalSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-external-sources-");
const MINUTE = 60_000;
const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const NOW = BASE + 60 * MINUTE;
const LOCAL_UUID = "11111111-1111-4111-8111-111111111111";
const REMOTE_UUID = "22222222-2222-4222-8222-222222222222";
type SourceDirectory = "agentsview" | "bifrost";

interface AgentsviewRecord {
	source_id: string;
	session_id: string;
	ordinal: number;
	agent: string;
	machine: string;
	project: string;
	started_at: number | null;
	ended_at: number | null;
	parent_session_id: string | null;
	timestamp: number | null;
	model: string;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	cost: number;
	duration_ms: number;
	estimated: boolean;
}

interface GatewayRecord {
	source_id: string;
	timestamp: number | string;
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

interface StoredMessage {
	id: number;
	session_file: string;
	entry_id: string;
	source: "omp" | "agentsview" | "gateway";
	estimated: number;
	tokens_known: number;
	timestamp: number;
	model: string;
	provider: string;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	cost_total: number;
}

interface StoredGateway extends Omit<GatewayRecord, "timestamp"> {
	timestamp: number;
	linked_message_id: number | null;
	promoted_message_id: number | null;
	ingested_at: number;
}

let originalSourcesDirectory: string | undefined;

beforeEach(() => {
	originalSourcesDirectory = process.env.PI_STATS_SOURCES_DIR;
	process.env.PI_STATS_SOURCES_DIR = sourcesDirectory();
});

afterEach(() => {
	if (originalSourcesDirectory === undefined) delete process.env.PI_STATS_SOURCES_DIR;
	else process.env.PI_STATS_SOURCES_DIR = originalSourcesDirectory;
});

function sourcesDirectory(): string {
	const temp = isolation.current();
	if (!temp) throw new Error("External source tests require isolated temporary storage");
	return temp.join("stats-sources");
}

async function database(): Promise<Database> {
	const db = await initDb();
	ensureSourceSchema(db);
	return db;
}

function agentsview(sourceId: string, over: Partial<AgentsviewRecord> = {}): AgentsviewRecord {
	return {
		source_id: sourceId,
		session_id: `claude:${sourceId}`,
		ordinal: 0,
		agent: "claude",
		machine: "remote-host",
		project: "/work/external",
		started_at: BASE - MINUTE,
		ended_at: BASE + MINUTE,
		parent_session_id: null,
		timestamp: BASE,
		model: "coverage-model",
		input_tokens: 100,
		output_tokens: 40,
		cache_read_tokens: 30,
		cache_write_tokens: 20,
		cost: 0.25,
		duration_ms: 2000,
		estimated: false,
		...over,
	};
}

function gateway(sourceId: string, over: Partial<GatewayRecord> = {}): GatewayRecord {
	return {
		source_id: sourceId,
		timestamp: BASE,
		object_type: "chat_completion",
		provider: "coverage-provider",
		model: "coverage-model",
		virtual_key_name: "coverage-key",
		user_agent: "coverage-agent/1",
		app: "coverage-app",
		session_id: `scope:${sourceId}`,
		prompt_tokens: 150,
		completion_tokens: 40,
		total_tokens: 190,
		cache_read_tokens: 30,
		cache_write_tokens: 20,
		cost: 0.5,
		latency: 2000,
		upstream_latency: 1500,
		status: "success",
		stop_reason: "stop",
		error_details: null,
		number_of_retries: 0,
		fallback_index: 0,
		...over,
	};
}

function localMessage(entryId: string, over: Partial<MessageStats> = {}): MessageStats {
	return {
		sessionFile: path.join(getSessionsDir(), "--work--coverage", "local.jsonl"),
		entryId,
		folder: "/work/local",
		model: "coverage-model",
		provider: "coverage-provider",
		api: "openai-responses",
		timestamp: BASE,
		duration: 2000,
		ttft: 100,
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
}

function insertLocal(
	db: Database,
	entryId: string,
	sessionId: string,
	over: Partial<MessageStats> = {},
): StoredMessage {
	const record = localMessage(entryId, over);
	registerLocalSession(db, record.sessionFile, sessionId);
	insertMessageStats([record]);
	return db
		.query("SELECT * FROM messages WHERE session_file = ? AND entry_id = ?")
		.get(record.sessionFile, entryId) as StoredMessage;
}

function messages(db: Database): StoredMessage[] {
	return db.query("SELECT * FROM messages ORDER BY session_file, entry_id").all() as StoredMessage[];
}

function requests(db: Database): StoredGateway[] {
	return db.query("SELECT * FROM gateway_requests ORDER BY source_id").all() as StoredGateway[];
}

async function writeSpool(source: SourceDirectory, records: readonly unknown[], date = "20261025"): Promise<string> {
	const directory = path.join(sourcesDirectory(), source);
	await fs.mkdir(directory, { recursive: true });
	const file = path.join(directory, `${date}.jsonl`);
	await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	return file;
}

function sync(db: Database, options: { now?: number; graceMs?: number } = {}) {
	return syncExternalSources(db, { directory: sourcesDirectory(), now: NOW, ...options });
}

function expectRollupsToEqualRaw(db: Database): void {
	const raw = db
		.query(`
		SELECT COUNT(*) AS totalRequests,
			COALESCE(SUM(input_tokens), 0) AS totalInputTokens,
			COALESCE(SUM(output_tokens), 0) AS totalOutputTokens,
			COALESCE(SUM(cache_read_tokens), 0) AS totalCacheReadTokens,
			COALESCE(SUM(cache_write_tokens), 0) AS totalCacheWriteTokens,
			COALESCE(SUM(cost_total), 0) AS totalCost
		FROM messages
	`)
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

describe("external source schema and ingestion", () => {
	it("keeps ordinary local rows authoritative through repeated schema initialization", async () => {
		const db = await database();
		const local = insertLocal(db, "local", LOCAL_UUID);
		ensureSourceSchema(db);
		ensureSourceSchema(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({ id: local.id, source: "omp", estimated: 0, tokens_known: 1 });
		expect(db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(local.session_file)).toEqual(
			{
				session_id: LOCAL_UUID,
			},
		);
	});

	it("ingests each source ID once across duplicate spool lines and repeated syncs", async () => {
		const db = await database();
		const local = insertLocal(db, "local", LOCAL_UUID);
		const remote = agentsview("remote");
		const linkedLocal = gateway("linked-local", { session_id: `omp:${LOCAL_UUID}` });
		const linkedRemote = gateway("linked-remote", { session_id: remote.session_id });
		await writeSpool("agentsview", [remote, remote]);
		await writeSpool("bifrost", [linkedLocal, linkedRemote, gateway("standalone"), linkedLocal]);
		await sync(db);
		const firstMessages = messages(db);
		const firstRequests = requests(db);
		expect(firstMessages.map(row => row.source).sort()).toEqual(["agentsview", "gateway", "omp"]);
		expect(firstRequests).toHaveLength(3);
		expect(firstRequests.find(row => row.source_id === "linked-local")?.linked_message_id).toBe(local.id);
		expect(firstRequests.filter(row => row.linked_message_id !== null)).toHaveLength(2);
		expect(firstRequests.filter(row => row.promoted_message_id !== null)).toHaveLength(1);
		await sync(db);
		expect(messages(db)).toEqual(firstMessages);
		expect(requests(db)).toEqual(firstRequests);
		expectRollupsToEqualRaw(db);
	});

	it("skips Bifrost mirrors and local OMP UUIDs regardless of machine while importing remote sessions", async () => {
		const db = await database();
		insertLocal(db, "local", LOCAL_UUID);
		await writeSpool("agentsview", [
			agentsview("bifrost-mirror", { session_id: "bifrost:request", agent: "bifrost" }),
			agentsview("local-mirror", { session_id: `omp:${LOCAL_UUID}`, agent: "omp", machine: "another-host" }),
			agentsview("remote-omp", { session_id: `omp:${REMOTE_UUID}`, agent: "omp", ordinal: 7 }),
			agentsview("remote-other", { parent_session_id: "claude:parent", estimated: true }),
		]);
		await sync(db);
		expect(
			messages(db)
				.map(row => row.session_file)
				.sort(),
		).toEqual(
			[`agentsview:claude:remote-other`, `agentsview:omp:${REMOTE_UUID}`, localMessage("local").sessionFile].sort(),
		);
		expect(messages(db).find(row => row.session_file === `agentsview:omp:${REMOTE_UUID}`)).toMatchObject({
			entry_id: "7",
			source: "agentsview",
			estimated: 0,
		});
		expect(messages(db).find(row => row.session_file === "agentsview:claude:remote-other")).toMatchObject({
			estimated: 1,
		});
		expect(
			db
				.query(`
			SELECT session_id, agent, machine, parent_session_id FROM source_sessions WHERE session_file = ?
		`)
				.get("agentsview:claude:remote-other"),
		).toEqual({
			session_id: "claude:remote-other",
			agent: "claude",
			machine: "remote-host",
			parent_session_id: "claude:parent",
		});
	});

	it("keys multiple AgentsView messages by session and ordinal through atomic snapshot replacement", async () => {
		const db = await database();
		const first = agentsview("ordinal-0", {
			session_id: "claude:shared",
			ordinal: 0,
			duration_ms: 2000.5,
			cost: 0.125,
		});
		const second = agentsview("ordinal-1", { session_id: "claude:shared", ordinal: 1 });
		const third = agentsview("ordinal-2", { session_id: "claude:shared", ordinal: 2 });
		const file = await writeSpool("agentsview", [first, second]);
		await sync(db);
		expect(messages(db).map(row => row.entry_id)).toEqual(["0", "1"]);
		expect(messages(db)[0]).toMatchObject({ duration: 2000.5, cost_total: 0.125 });
		await Bun.write(`${file}.replacement`, `${[third, second, first].map(row => JSON.stringify(row)).join("\n")}\n`);
		await fs.rename(`${file}.replacement`, file);
		await sync(db);
		await sync(db);
		expect(messages(db).map(row => row.entry_id)).toEqual(["0", "1", "2"]);
		expect(messages(db).every(row => row.session_file === "agentsview:claude:shared")).toBe(true);
		expectRollupsToEqualRaw(db);
	});

	it("retains undated AgentsView usage with an epoch-zero sentinel rather than inventing a date", async () => {
		const db = await database();
		await writeSpool(
			"agentsview",
			[agentsview("undated", { timestamp: null, started_at: null, ended_at: null })],
			"19700101",
		);
		await sync(db);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({
			session_file: "agentsview:claude:undated",
			source: "agentsview",
			timestamp: 0,
			tokens_known: 1,
			estimated: 0,
			input_tokens: 100,
			output_tokens: 40,
			cache_read_tokens: 30,
			cache_write_tokens: 20,
			total_tokens: 190,
		});
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 40,
			totalCost: 0.25,
		});
		expectRollupsToEqualRaw(db);
	});

	it("discovers local UUIDs from transcript headers without an explicit registration call", async () => {
		const db = await database();
		const local = localMessage("header-local");
		await fs.mkdir(path.dirname(local.sessionFile), { recursive: true });
		await Bun.write(
			local.sessionFile,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: LOCAL_UUID,
				timestamp: new Date(BASE).toISOString(),
				cwd: "/work/local",
			})}\n`,
		);
		insertMessageStats([local]);
		await writeSpool("agentsview", [agentsview("local-mirror", { session_id: `omp:${LOCAL_UUID}`, agent: "omp" })]);
		await writeSpool("bifrost", [gateway("header-link", { session_id: `omp:${LOCAL_UUID}` })]);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0].source).toBe("omp");
		expect(requests(db)[0].linked_message_id).toBe(messages(db)[0].id);
		expect(db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(local.sessionFile)).toEqual({
			session_id: LOCAL_UUID,
		});
	});

	it("uses PI_STATS_SOURCES_DIR when no directory override is supplied", async () => {
		const db = await database();
		await writeSpool("agentsview", [agentsview("from-environment")]);
		await syncExternalSources(db, { now: NOW });
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0].session_file).toBe("agentsview:claude:from-environment");
	});

	it("treats absent optional source directories as empty", async () => {
		const db = await database();
		expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
		expect(messages(db)).toEqual([]);
		expect(requests(db)).toEqual([]);
	});

	it("retains gateway metadata while excluding management calls from canonical usage", async () => {
		const db = await database();
		const inferenceTypes = [
			"text_completion",
			"text_completion_stream",
			"chat_completion",
			"chat_completion_stream",
			"responses",
			"responses_stream",
			"embedding",
			"rerank",
			"speech",
			"speech_stream",
			"transcription",
			"transcription_stream",
			"image_generation",
			"image_generation_stream",
			"image_edit",
			"image_edit_stream",
			"image_variation",
			"video_generation",
			"video_edit",
			"ocr",
			"decisions",
		];
		const nonInferenceTypes = ["list_models", "model_retrieve", "health"];
		const metadata = gateway("metadata", {
			object_type: "responses_stream",
			error_details: "upstream timed out",
			status: "error",
			stop_reason: "error",
			number_of_retries: 2,
			fallback_index: 1,
			latency: 2000.25,
			upstream_latency: 1500.5,
			cost: 0.0125,
		});
		await writeSpool("bifrost", [
			metadata,
			...inferenceTypes.map(object_type => gateway(object_type, { object_type })),
			...nonInferenceTypes.map(object_type => gateway(object_type, { object_type })),
		]);
		await sync(db);
		expect(requests(db)).toHaveLength(1 + inferenceTypes.length);
		expect(messages(db)).toHaveLength(1 + inferenceTypes.length);
		expect(requests(db).find(row => row.source_id === "metadata")).toMatchObject({
			...metadata,
			// Free-form upstream errors can contain prompt content, even in hand-written spools.
			error_details: null,
		});
		for (const type of nonInferenceTypes) {
			expect(requests(db).find(row => row.source_id === type)).toBeUndefined();
		}
	});

	it("normalizes ISO, SQLite UTC strings and epoch-millisecond timestamps", async () => {
		const db = await database();
		await writeSpool("bifrost", [
			gateway("iso", { timestamp: "2026-10-25T12:00:00.000Z" }),
			gateway("sqlite", { timestamp: "2026-10-25 12:00:00" }),
			gateway("epoch", { timestamp: BASE }),
		]);
		await sync(db);
		expect(requests(db).map(row => row.timestamp)).toEqual([BASE, BASE, BASE]);
		expect(messages(db).map(row => row.timestamp)).toEqual([BASE, BASE, BASE]);
	});

	for (const source of ["agentsview", "bifrost"] as const) {
		it(`imports appended ${source} records after restart without consuming partial final lines`, async () => {
			let db = await database();
			const record = (id: string) => (source === "agentsview" ? agentsview(id) : gateway(id));
			const first = record("first");
			const second = JSON.stringify(record("second"));
			const split = Math.floor(second.length / 2);
			const file = await writeSpool(source, [first]);
			await fs.appendFile(file, second.slice(0, split));
			await sync(db);
			expect(messages(db)).toHaveLength(1);
			closeDb();
			db = await database();
			await fs.appendFile(file, `${second.slice(split)}\n${JSON.stringify(first)}\n`);
			await sync(db);
			expect(messages(db)).toHaveLength(2);
			await fs.appendFile(file, `${JSON.stringify(record("third"))}\n`);
			await sync(db);
			await sync(db);
			expect(messages(db)).toHaveLength(3);
			if (source === "bifrost") expect(requests(db)).toHaveLength(3);
		});
	}
});

describe("exactly-once gateway reconciliation", () => {
	it("matches cache-inclusive prompt totals without adding linked gateway usage to authoritative totals", async () => {
		const db = await database();
		const local = insertLocal(db, "local", LOCAL_UUID);
		await writeSpool("bifrost", [gateway("cached", { session_id: `omp:${LOCAL_UUID}`, model: "routed-model" })]);
		await sync(db);
		expect(requests(db)[0]).toMatchObject({
			linked_message_id: local.id,
			promoted_message_id: null,
			prompt_tokens: 150,
		});
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({
			input_tokens: 100,
			output_tokens: 40,
			cache_read_tokens: 30,
			cache_write_tokens: 20,
		});
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 40,
			totalCost: 0.125,
		});
		expect(requests(db)[0].cost).toBe(0.5);
	});

	it("normalizes promoted gateway input by subtracting cache reads and writes from prompt tokens", async () => {
		const db = await database();
		await writeSpool("bifrost", [gateway("cached-promotion")]);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({
			session_file: "bifrost:cached-promotion",
			source: "gateway",
			tokens_known: 1,
			input_tokens: 100,
			output_tokens: 40,
			cache_read_tokens: 30,
			cache_write_tokens: 20,
			total_tokens: 190,
			cost_total: 0.5,
		});
		expect(requests(db)[0]).toMatchObject({ linked_message_id: null, promoted_message_id: messages(db)[0].id });
	});

	it("promotes cancellation and timeout outcomes without retaining private errors or changing raw statuses", async () => {
		const db = await database();
		const cases = [
			{ status: "cancelled", stop: "stop", expected: "aborted" },
			{ status: "canceled", stop: null, expected: "aborted" },
			{ status: "aborted", stop: "error", expected: "aborted" },
			{ status: "CaNcElLeD", stop: "stop", expected: "aborted" },
			{ status: "timeout", stop: "stop", expected: "error" },
			{ status: "timed_out", stop: null, expected: "error" },
			{ status: " TiMeD_OuT ", stop: "aborted", expected: "error" },
			{ status: "error", stop: "stop", expected: "error" },
			{ status: "ERROR", stop: "stop", expected: "error" },
			{ status: "success", stop: "length", expected: "length" },
			{ status: "success", stop: "error", expected: "error" },
			{ status: "success", stop: "aborted", expected: "aborted" },
			{ status: "unknown", stop: "toolUse", expected: "toolUse" },
			{ status: null, stop: "aborted", expected: "aborted" },
			{ status: "success", stop: null, expected: "stop" },
			{ status: null, stop: null, expected: "stop" },
		] as const;
		const records = cases.map((testCase, index) => ({
			...gateway(`outcome-${index}`),
			status: testCase.status,
			stop_reason: testCase.stop,
			error_details: "SECRET upstream payload",
		}));
		await writeSpool("bifrost", records);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: cases.length });
		const promoted = messages(db);
		const observed = requests(db);
		expect(promoted).toHaveLength(cases.length);
		for (const [index, testCase] of cases.entries()) {
			const record = records[index]!;
			const message = promoted.find(row => row.entry_id === record.source_id)!;
			expect(message).toMatchObject({
				source: "gateway",
				stop_reason: testCase.expected,
				error_message: null,
			});
			expect(observed.find(row => row.source_id === record.source_id)).toMatchObject({
				status: testCase.status,
				stop_reason: testCase.stop,
				error_details: null,
				accounting_status: "gateway",
				promoted_message_id: message.id,
			});
		}
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: cases.length,
			failedRequests: cases.filter(testCase => testCase.expected === "error").length,
		});
	});

	it("repairs settled legacy gateway outcomes once on upgrade and invalidates their existing rollups", async () => {
		let db = await database();
		const authoritative = insertLocal(db, "authoritative-outcome", LOCAL_UUID);
		db.query("UPDATE messages SET gateway_request_id = ?, gateway_request_ids = ? WHERE id = ?").run(
			"unchanged-linked",
			JSON.stringify(["unchanged-linked", "unchanged-retry"]),
			authoritative.id,
		);
		const cases = [
			{ status: "cancelled", expected: "aborted" },
			{ status: "canceled", expected: "aborted" },
			{ status: "aborted", expected: "aborted" },
			{ status: "timeout", expected: "error" },
			{ status: " TiMeD_OuT ", expected: "error" },
			{ status: "ERROR", expected: "error" },
		] as const;
		const records = cases.map((testCase, index) => gateway(`legacy-outcome-${index}`, { status: testCase.status }));
		await writeSpool("bifrost", [
			...records,
			gateway("unchanged-success", { stop_reason: "length" }),
			gateway("unchanged-error", { status: "error", stop_reason: "error" }),
			gateway("unchanged-linked", { status: "cancelled", session_id: LOCAL_UUID }),
			gateway("unchanged-retry", { status: "cancelled", session_id: LOCAL_UUID }),
		]);
		await sync(db);
		const observations = requests(db);
		expect(observations.find(row => row.source_id === "unchanged-retry")).toMatchObject({
			accounting_status: "retry",
			retry_message_id: authoritative.id,
			promoted_message_id: null,
		});
		expect(db.query("SELECT COUNT(*) AS count FROM gateway_requests WHERE needs_reconcile <> 0").get()).toEqual({
			count: 0,
		});
		const revertOutcome = db.query(
			"UPDATE messages SET stop_reason = 'stop' WHERE source = 'gateway' AND entry_id = ?",
		);
		for (const record of records) revertOutcome.run(record.source_id);
		const legacyMessages = messages(db);
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({ totalRequests: cases.length + 3, failedRequests: 1 });
		expect(getRollupStatus().dirtyHours).toBe(0);
		db.query("DELETE FROM meta WHERE key = ?").run("gateway_promoted_outcomes_v1");
		closeDb();
		db = await database();
		expect(
			db.query("SELECT source_id FROM gateway_requests WHERE needs_reconcile = 1 ORDER BY source_id").all(),
		).toEqual(records.map(record => ({ source_id: record.source_id })));
		expect(await sync(db)).toMatchObject({ gateway: 0, linked: 0, promoted: 0, removed: 0 });
		const outcomes = new Map(records.map((record, index) => [record.source_id, cases[index]!.expected] as const));
		expect(messages(db)).toEqual(
			legacyMessages.map(message => {
				const stopReason = outcomes.get(message.entry_id);
				return stopReason ? { ...message, stop_reason: stopReason } : message;
			}),
		);
		expect(requests(db)).toEqual(observations);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: cases.length + 3, failedRequests: 4 });
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({ totalRequests: cases.length + 3, failedRequests: 4 });
		expect(getRollupStatus().dirtyHours).toBe(0);
		ensureSourceSchema(db);
		expect(await sync(db)).toMatchObject({ gateway: 0, linked: 0, promoted: 0, removed: 0 });
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("requires exact prompt and output counters rather than merely equal total tokens", async () => {
		const db = await database();
		insertLocal(db, "local", LOCAL_UUID);
		await writeSpool("bifrost", [
			gateway("wrong-prompt", { session_id: LOCAL_UUID, prompt_tokens: 149, completion_tokens: 41 }),
			gateway("wrong-output", { session_id: LOCAL_UUID, completion_tokens: 39, total_tokens: 189 }),
			gateway("exact", { session_id: LOCAL_UUID }),
		]);
		await sync(db, { now: BASE + MINUTE });
		expect(
			requests(db)
				.filter(row => row.linked_message_id !== null)
				.map(row => row.source_id),
		).toEqual(["exact"]);
		expect(messages(db)).toHaveLength(1);
	});

	it("accepts OMP-prefix and explicit per-file scope aliases without cross-session matching", async () => {
		const db = await database();
		const local = insertLocal(db, "local", LOCAL_UUID);
		registerLocalSession(db, local.session_file, LOCAL_UUID, ["task:coverage-worker"]);
		await writeSpool("bifrost", [
			gateway("aliased", { session_id: "task:coverage-worker" }),
			gateway("different-session", { session_id: REMOTE_UUID }),
		]);
		await sync(db, { now: BASE + MINUTE });
		expect(requests(db).find(row => row.source_id === "aliased")?.linked_message_id).toBe(local.id);
		expect(requests(db).find(row => row.source_id === "different-session")?.linked_message_id).toBeNull();
	});

	it("chooses the closest unclaimed message rather than the first insertion", async () => {
		const db = await database();
		const farther = insertLocal(db, "farther", LOCAL_UUID, { timestamp: BASE - 20_000 });
		const nearest = insertLocal(db, "nearest", LOCAL_UUID, { timestamp: BASE + 1000 });
		insertLocal(db, "too-far", LOCAL_UUID, { timestamp: BASE + 200_000 });
		await writeSpool("bifrost", [
			gateway("a-first", { session_id: LOCAL_UUID }),
			gateway("b-second", { session_id: LOCAL_UUID }),
		]);
		await sync(db, { now: BASE + MINUTE });
		expect(requests(db).find(row => row.source_id === "a-first")?.linked_message_id).toBe(nearest.id);
		expect(requests(db).find(row => row.source_id === "b-second")?.linked_message_id).toBe(farther.id);
	});

	it("keeps equidistant candidate selection stable across reconciliation passes", async () => {
		const db = await database();
		const before = insertLocal(db, "before", LOCAL_UUID, { timestamp: BASE - 1000 });
		const after = insertLocal(db, "after", LOCAL_UUID, { timestamp: BASE + 1000 });
		await writeSpool("bifrost", [gateway("tie", { session_id: LOCAL_UUID })]);
		await sync(db, { now: BASE + MINUTE });
		const chosen = requests(db)[0].linked_message_id;
		expect([before.id, after.id]).toContain(chosen);
		db.query("UPDATE gateway_requests SET linked_message_id = NULL WHERE source_id = ?").run("tie");
		reconcileExternalSources(db, { now: BASE + MINUTE });
		expect(requests(db)[0].linked_message_id).toBe(chosen);
	});

	it("uses model, exact tokens and time when the gateway has no session scope", async () => {
		const db = await database();
		insertLocal(db, "wrong-model", LOCAL_UUID, { model: "other-model", timestamp: BASE });
		const matching = insertLocal(db, "matching-model", REMOTE_UUID, {
			sessionFile: path.join(getSessionsDir(), "--work--coverage", "other.jsonl"),
			timestamp: BASE + 1000,
		});
		await writeSpool("bifrost", [
			gateway("no-session", { session_id: null }),
			gateway("unknown-model", { session_id: null, model: "unseen-model" }),
		]);
		await sync(db, { now: BASE + MINUTE });
		expect(requests(db).find(row => row.source_id === "no-session")?.linked_message_id).toBe(matching.id);
		expect(requests(db).find(row => row.source_id === "unknown-model")?.linked_message_id).toBeNull();
	});

	it("includes the 15-minute matching boundary but excludes requests one millisecond beyond it", async () => {
		const db = await database();
		const atBoundary = insertLocal(db, "boundary", LOCAL_UUID);
		insertLocal(db, "outside", REMOTE_UUID, { sessionFile: `${atBoundary.session_file}.other` });
		await writeSpool("bifrost", [
			gateway("boundary", { session_id: LOCAL_UUID, timestamp: BASE + 15 * MINUTE }),
			gateway("outside", { session_id: REMOTE_UUID, timestamp: BASE + 15 * MINUTE + 1 }),
		]);
		await sync(db, { now: BASE + 16 * MINUTE });
		expect(requests(db).find(row => row.source_id === "boundary")?.linked_message_id).toBe(atBoundary.id);
		expect(requests(db).find(row => row.source_id === "outside")?.linked_message_id).toBeNull();
	});

	it("does not collapse independent identical gateway requests onto one authoritative message", async () => {
		const db = await database();
		const local = insertLocal(db, "first-local", LOCAL_UUID);
		await writeSpool("bifrost", [
			gateway("identical-a", { session_id: LOCAL_UUID }),
			gateway("identical-b", { session_id: LOCAL_UUID }),
		]);
		await sync(db);
		expect(requests(db)).toHaveLength(2);
		expect(requests(db).filter(row => row.linked_message_id === local.id)).toHaveLength(1);
		expect(requests(db).filter(row => row.promoted_message_id !== null)).toHaveLength(1);
		expect(messages(db)).toHaveLength(2);
		const second = insertLocal(db, "second-local", LOCAL_UUID);
		reconcileExternalSources(db, { now: NOW });
		expect(messages(db)).toHaveLength(2);
		expect(messages(db).every(row => row.source === "omp")).toBe(true);
		expect(
			requests(db)
				.map(row => row.linked_message_id)
				.sort(),
		).toEqual([local.id, second.id].sort());
		expect(requests(db).every(row => row.promoted_message_id === null)).toBe(true);
		expectRollupsToEqualRaw(db);
	});

	it("waits 30 minutes before promotion and honors an explicit grace period", async () => {
		const db = await database();
		await writeSpool("bifrost", [gateway("waiting")]);
		await sync(db, { now: BASE + 30 * MINUTE - 1 });
		expect(messages(db)).toEqual([]);
		expect(requests(db)[0].promoted_message_id).toBeNull();
		reconcileExternalSources(db, { now: BASE + 30 * MINUTE + 1 });
		expect(messages(db)).toHaveLength(1);
		const customTimestamp = BASE + 31 * MINUTE;
		await writeSpool("bifrost", [gateway("custom-grace", { timestamp: customTimestamp })], "20261026");
		await sync(db, { now: customTimestamp + 1000, graceMs: 2000 });
		expect(requests(db).find(row => row.source_id === "custom-grace")?.promoted_message_id).toBeNull();
		reconcileExternalSources(db, { now: customTimestamp + 2001, graceMs: 2000 });
		expect(requests(db).find(row => row.source_id === "custom-grace")?.promoted_message_id).not.toBeNull();
	});

	it("counts unknown gateway usage without inventing measured zero tokens or matching a genuine zero request", async () => {
		const db = await database();
		insertLocal(db, "known-zero", LOCAL_UUID, {
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		await writeSpool("bifrost", [
			gateway("unknown", {
				session_id: LOCAL_UUID,
				prompt_tokens: null,
				completion_tokens: null,
				total_tokens: null,
				cache_read_tokens: null,
				cache_write_tokens: null,
			}),
		]);
		await sync(db);
		expect(requests(db)[0]).toMatchObject({
			prompt_tokens: null,
			completion_tokens: null,
			total_tokens: null,
			cache_read_tokens: null,
			cache_write_tokens: null,
			linked_message_id: null,
		});
		expect(messages(db).find(row => row.source === "gateway")).toMatchObject({
			tokens_known: 0,
			estimated: 0,
			input_tokens: 0,
			output_tokens: 0,
			cache_read_tokens: 0,
			cache_write_tokens: 0,
		});
		expect(messages(db).find(row => row.source === "omp")?.tokens_known).toBe(1);
		expect(getOverallStats(null).totalRequests).toBe(2);
	});

	it("preserves known AgentsView components and estimate markers while flagging unknown counters", async () => {
		const db = await database();
		await writeSpool("agentsview", [
			agentsview("partial", {
				input_tokens: 12,
				output_tokens: null,
				cache_read_tokens: null,
				cache_write_tokens: null,
				estimated: true,
			}),
			agentsview("zero", { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }),
		]);
		await sync(db);
		expect(messages(db).find(row => row.session_file === "agentsview:claude:partial")).toMatchObject({
			tokens_known: 0,
			estimated: 1,
			input_tokens: 12,
			output_tokens: 0,
			cache_read_tokens: 0,
			cache_write_tokens: 0,
		});
		expect(messages(db).find(row => row.session_file === "agentsview:claude:zero")).toMatchObject({
			tokens_known: 1,
			estimated: 0,
		});
		expect(getOverallStats(null).totalRequests).toBe(2);
	});

	it("replaces a rolled gateway promotion when the authoritative local transcript arrives late", async () => {
		const db = await database();
		await writeSpool("bifrost", [gateway("late-local", { session_id: `omp:${LOCAL_UUID}` })]);
		await sync(db);
		const promotedId = requests(db)[0].promoted_message_id;
		expect(promotedId).not.toBeNull();
		await refreshRollups();
		expectRollupsToEqualRaw(db);
		const local = insertLocal(db, "late-authoritative", LOCAL_UUID);
		reconcileExternalSources(db, { now: NOW });
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({ id: local.id, source: "omp", cost_total: 0.125 });
		expect(requests(db)[0]).toMatchObject({ linked_message_id: local.id, promoted_message_id: null });
		expect(db.query("SELECT id FROM messages WHERE id = ?").get(promotedId)).toBeNull();
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expectRollupsToEqualRaw(db);
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expectRollupsToEqualRaw(db);
		const settled = { messages: messages(db), requests: requests(db) };
		reconcileExternalSources(db, { now: NOW });
		expect({ messages: messages(db), requests: requests(db) }).toEqual(settled);
	});

	it("demotes for late AgentsView, then removes that mirror when local OMP identity arrives", async () => {
		const db = await database();
		await writeSpool("bifrost", [gateway("late-both", { session_id: `omp:${LOCAL_UUID}` })]);
		await sync(db);
		await refreshRollups();
		await writeSpool("agentsview", [
			agentsview("late-view", { session_id: `omp:${LOCAL_UUID}`, agent: "omp", machine: "remote-host" }),
		]);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0].source).toBe("agentsview");
		expect(requests(db)[0]).toMatchObject({ linked_message_id: messages(db)[0].id, promoted_message_id: null });
		expectRollupsToEqualRaw(db);
		await refreshRollups();
		const local = insertLocal(db, "late-local", LOCAL_UUID);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({ id: local.id, source: "omp" });
		expect(requests(db)[0]).toMatchObject({ linked_message_id: local.id, promoted_message_id: null });
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expectRollupsToEqualRaw(db);
		await refreshRollups();
		expectRollupsToEqualRaw(db);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0].id).toBe(local.id);
		expect(requests(db)).toHaveLength(1);
	});
});
