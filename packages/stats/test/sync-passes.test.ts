import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { initDb } from "@oh-my-pi/omp-stats/db";
import { closeModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { calculateUsageCost, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { getModelDbPath, getSessionsDir } from "@oh-my-pi/pi-utils";
import { DEFAULT_GRACE_MS } from "../src/sources/reconcile";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-sync-passes-");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const SESSION = "33333333-3333-4333-8333-333333333333";
const SETTLED = { reconcile: false, reprice: false };
const BOTH = { reconcile: true, reprice: true };

interface Assistant {
	id: string;
	provider: string;
	model: string;
	input: number;
	output: number;
}

let originalSourcesDirectory: string | undefined;

beforeEach(() => {
	originalSourcesDirectory = process.env.PI_STATS_SOURCES_DIR;
	process.env.PI_STATS_SOURCES_DIR = sourcesDirectory();
	setSystemTime(new Date(BASE + 60 * MINUTE));
});

afterEach(() => {
	setSystemTime();
	closeModelCache();
	if (originalSourcesDirectory === undefined) delete process.env.PI_STATS_SOURCES_DIR;
	else process.env.PI_STATS_SOURCES_DIR = originalSourcesDirectory;
});

function sourcesDirectory(): string {
	const temp = isolation.current();
	if (!temp) throw new Error("Sync pass tests require isolated temporary storage");
	return temp.join("stats-sources");
}

function usage(input: number, output: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

async function writeTranscript(entries: readonly Assistant[]): Promise<void> {
	const directory = path.join(getSessionsDir(), "--work--sync-passes");
	await fs.mkdir(directory, { recursive: true });
	const lines = [
		{ type: "session", version: 3, id: SESSION, timestamp: new Date(BASE).toISOString() },
		...entries.map(entry => ({
			type: "message",
			id: entry.id,
			parentId: null,
			timestamp: new Date(BASE).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "openai-responses",
				provider: entry.provider,
				model: entry.model,
				usage: usage(entry.input, entry.output),
				stopReason: "stop",
				timestamp: BASE,
				duration: 10,
				ttft: 5,
			},
		})),
	];
	await Bun.write(
		path.join(directory, `2026-10-25T12-00-00-000Z_${SESSION}.jsonl`),
		`${lines.map(line => JSON.stringify(line)).join("\n")}\n`,
	);
}

function gateway(sourceId: string, over: Record<string, unknown> = {}) {
	return {
		source_id: sourceId,
		timestamp: BASE,
		object_type: "chat_completion",
		provider: "openai",
		model: "gpt-5.4",
		virtual_key_name: "coverage-key",
		user_agent: "coverage-agent/1",
		app: "coverage-app",
		session_id: `scope:${sourceId}`,
		prompt_tokens: 100,
		completion_tokens: 40,
		total_tokens: 140,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
		cost: 0.5,
		latency: 2000,
		status: "success",
		stop_reason: "stop",
		...over,
	};
}

async function writeSpool(source: "agentsview" | "bifrost", records: readonly unknown[]): Promise<void> {
	const directory = path.join(sourcesDirectory(), source);
	await fs.mkdir(directory, { recursive: true });
	await Bun.write(
		path.join(directory, "20261025.jsonl"),
		`${records.map(record => JSON.stringify(record)).join("\n")}\n`,
	);
}

function rows(db: Database) {
	return {
		messages: db.query("SELECT * FROM messages ORDER BY id").all(),
		requests: db.query("SELECT * FROM gateway_requests ORDER BY source_id").all(),
	};
}

function requests(db: Database) {
	return db
		.query<
			{
				source_id: string;
				linked_message_id: number | null;
				promoted_message_id: number | null;
				accounting_status: string;
			},
			[]
		>(
			"SELECT source_id, linked_message_id, promoted_message_id, accounting_status FROM gateway_requests ORDER BY source_id",
		)
		.all();
}

function messageId(db: Database, entryId: string): number | undefined {
	return db.query<{ id: number }, [string]>("SELECT id FROM messages WHERE entry_id = ?").get(entryId)?.id;
}

function sync() {
	return syncAllSessions({ workers: 1 });
}

/** Sync until a sync runs neither pass: one rerun follows a pass that wrote rows. */
async function settle(): Promise<void> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const { passes } = await sync();
		if (!passes.reconcile && !passes.reprice) return;
	}
	throw new Error("Sync passes did not settle");
}

const local: Assistant = { id: "local", provider: "openai", model: "gpt-5.4", input: 100, output: 40 };
const drex: Assistant = { id: "drex", provider: "bifrost", model: "Drex/drex-fixture-v2.0", input: 1000, output: 0 };

/** A Bifrost catalog card for `drex` that only the model-database cache prices. */
async function cacheDrexCard(): Promise<Model<Api>> {
	const reference = getBundledModel("typesafe", "jev-preview");
	const model = {
		...reference,
		provider: "bifrost",
		id: drex.model,
		name: drex.model,
		baseUrl: "https://pricing-cache.invalid/v1",
		requestModelId: undefined,
		cost: { ...reference.cost },
	};
	const dbPath = getModelDbPath();
	await fs.mkdir(path.dirname(dbPath), { recursive: true });
	writeModelCache("bifrost", Date.now(), [model], true, "stats-sync-passes-fixture", dbPath);
	return model;
}

/** A settled transcript priced without a catalog card, then a sync after the card is cached. */
async function cardCachedAfterIngest() {
	await writeTranscript([drex]);
	await sync();
	const settled = await sync();
	const db = await initDb();
	const priced = db.query<{ cost_total: number; cost_provenance: string | null }, [string]>(
		"SELECT cost_total, cost_provenance FROM messages WHERE entry_id = ?",
	);
	const before = priced.get(drex.id);
	const card = await cacheDrexCard();
	const result = await sync();
	return { settled, before, result, after: priced.get(drex.id), card };
}

/** A settled transcript, then a sync ingesting one linkable and one standalone gateway request. */
async function gatewayAfterIngest() {
	await writeTranscript([local]);
	await sync();
	const settled = await sync();
	await writeSpool("bifrost", [
		gateway("linked", { session_id: SESSION }),
		gateway("standalone", { prompt_tokens: 7 }),
	]);
	const result = await sync();
	return { settled, result, db: await initDb() };
}

describe("sync pass gating", () => {
	it("skips reconciliation and repricing once a sync settles unchanged rows", async () => {
		await writeTranscript([local]);
		await writeSpool("bifrost", [
			gateway("linked", { session_id: SESSION }),
			gateway("standalone", { prompt_tokens: 7 }),
		]);
		await writeSpool("agentsview", [
			{
				source_id: "remote",
				session_id: "claude:remote",
				ordinal: 0,
				agent: "claude",
				machine: "remote-host",
				project: "/work/external",
				timestamp: BASE,
				model: "coverage-model",
				input_tokens: 10,
				output_tokens: 5,
				cache_read_tokens: 0,
				cache_write_tokens: 0,
				cost: 0.25,
				duration_ms: 2000,
				estimated: false,
			},
		]);
		expect((await sync()).passes).toEqual(BOTH);
		const db = await initDb();
		expect(requests(db)).toEqual([
			{
				source_id: "linked",
				linked_message_id: messageId(db, "local")!,
				promoted_message_id: null,
				accounting_status: "linked",
			},
			{
				source_id: "standalone",
				linked_message_id: null,
				promoted_message_id: messageId(db, "standalone")!,
				accounting_status: "gateway",
			},
		]);
		// The links and promotion are inputs of both passes, so the next sync runs them once more.
		expect((await sync()).passes).toEqual(BOTH);
		const settled = rows(db);
		expect(await sync()).toEqual({ processed: 0, files: 0, passes: SETTLED });
		expect(rows(db)).toEqual(settled);
	});

	it("leaves the passes a transcript-only sync deferred to the next full sync", async () => {
		await writeTranscript([local]);
		await settle();
		await writeTranscript([local, { ...local, id: "later" }]);
		const transcript = path.join(
			getSessionsDir(),
			"--work--sync-passes",
			`2026-10-25T12-00-00-000Z_${SESSION}.jsonl`,
		);
		const deferred = await syncAllSessions({ workers: 1, files: [transcript], deferPasses: true });
		expect(deferred.passes).toEqual(SETTLED);
		expect(messageId(await initDb(), "later")).toBeDefined();
		// Nothing is left to ingest, yet the full sync still owes the passes the deferred rows need.
		expect((await sync()).passes).toEqual(BOTH);
	});

	it("takes no write transaction once a sync settles unchanged rows", async () => {
		await writeTranscript([local]);
		await writeSpool("bifrost", [gateway("linked", { session_id: SESSION })]);
		await settle();
		// Every write in a sync runs in a transaction (`atomically` and the passes'
		// own); a settled sync must take none, or it holds the write lock for nothing.
		const writers: string[] = [];
		const transaction = Database.prototype.transaction;
		Database.prototype.transaction = function (this: Database, fn: Parameters<Database["transaction"]>[0]) {
			const wrapped = transaction.call(this, fn);
			const caller = new Error().stack?.split("\n")[2]?.trim() ?? "unknown";
			const run = (...args: unknown[]) => {
				writers.push(caller);
				return wrapped(...args);
			};
			return Object.assign(run, {
				deferred: wrapped.deferred,
				immediate: (...args: unknown[]) => {
					writers.push(caller);
					return wrapped.immediate(...args);
				},
				exclusive: wrapped.exclusive,
			});
		} as Database["transaction"];
		try {
			expect((await sync()).passes).toEqual(SETTLED);
		} finally {
			Database.prototype.transaction = transaction;
		}
		// The pass hold itself is the one write every sync makes.
		expect(writers.filter(caller => !caller.includes("holdSyncPasses"))).toEqual([]);
	});

	it("reprices a stored request when its gateway catalog card is cached later", async () => {
		const { before, after, card } = await cardCachedAfterIngest();
		expect(before).toEqual({ cost_total: 0, cost_provenance: "unpriced" });
		expect(after).toEqual({
			cost_total: calculateUsageCost(card.cost, usage(drex.input, drex.output), BASE).total,
			cost_provenance: "catalog-gateway",
		});
	});

	it("reports the reprice pass when a gateway catalog card changes", async () => {
		const { settled, result } = await cardCachedAfterIngest();
		expect(settled.passes).toEqual(SETTLED);
		expect(result.passes).toEqual(BOTH);
	});

	it("links and promotes newly ingested gateway requests", async () => {
		const { db } = await gatewayAfterIngest();
		expect(requests(db)).toEqual([
			{
				source_id: "linked",
				linked_message_id: messageId(db, "local")!,
				promoted_message_id: null,
				accounting_status: "linked",
			},
			{
				source_id: "standalone",
				linked_message_id: null,
				promoted_message_id: messageId(db, "standalone")!,
				accounting_status: "gateway",
			},
		]);
	});

	it("reports the reconcile pass for newly ingested gateway requests", async () => {
		const { settled, result } = await gatewayAfterIngest();
		expect(settled.passes).toEqual(SETTLED);
		expect(result.passes).toEqual(BOTH);
	});

	it("promotes a waiting request when its grace window passes without new data", async () => {
		await writeSpool("bifrost", [gateway("waiting")]);
		setSystemTime(new Date(BASE + MINUTE));
		await settle();
		const db = await initDb();
		expect(requests(db)).toEqual([
			{ source_id: "waiting", linked_message_id: null, promoted_message_id: null, accounting_status: "pending" },
		]);
		setSystemTime(new Date(BASE + DEFAULT_GRACE_MS - 1));
		expect((await sync()).passes).toEqual(SETTLED);
		expect(messageId(db, "waiting")).toBeUndefined();
		setSystemTime(new Date(BASE + DEFAULT_GRACE_MS));
		expect((await sync()).passes).toEqual(BOTH);
		expect(requests(db)).toEqual([
			{
				source_id: "waiting",
				linked_message_id: null,
				promoted_message_id: messageId(db, "waiting")!,
				accounting_status: "gateway",
			},
		]);
	});

	it("promotes a journaled client's request once its journal coverage lapses without new data", async () => {
		const db = await initDb();
		// A client proven by an earlier window; its only remaining link is `linked`.
		db.run("INSERT INTO journaled_gateway_clients (client) VALUES ('OMP')");
		await writeTranscript([local]);
		await writeSpool("bifrost", [
			gateway("linked", { session_id: SESSION, virtual_key_name: "OMP" }),
			gateway("unjournaled", { virtual_key_name: "OMP", prompt_tokens: 7 }),
		]);
		await settle();
		expect(requests(db)).toEqual([
			{
				source_id: "linked",
				linked_message_id: messageId(db, "local")!,
				promoted_message_id: null,
				accounting_status: "linked",
			},
			{
				source_id: "unjournaled",
				linked_message_id: null,
				promoted_message_id: null,
				accounting_status: "unjournaled",
			},
		]);
		setSystemTime(new Date(BASE + 90 * DAY - 1));
		expect((await sync()).passes).toEqual(SETTLED);
		setSystemTime(new Date(BASE + 90 * DAY + 1));
		expect((await sync()).passes).toEqual(BOTH);
		expect(requests(db)[1]).toEqual({
			source_id: "unjournaled",
			linked_message_id: null,
			promoted_message_id: messageId(db, "unjournaled")!,
			accounting_status: "gateway",
		});
	});

	it("reconciles while a session reconciliation replay is pending", async () => {
		await writeTranscript([local]);
		await settle();
		const db = await initDb();
		const settled = rows(db);
		db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_reconciliation', 'pending')");
		expect((await sync()).passes).toEqual(BOTH);
		expect(rows(db)).toEqual(settled);
		expect((await sync()).passes).toEqual(SETTLED);
	});
});
