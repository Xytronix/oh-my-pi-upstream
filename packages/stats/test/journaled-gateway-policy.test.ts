import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { closeDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getRollupStatus, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { syncExternalSources } from "../src/sources/ingest";
import { getJournaledGatewayPolicy } from "../src/sources/journaled";
import { reconcileExternalSources, type ReconcileOptions } from "../src/sources/reconcile";
import {
	classifyGatewayRequest,
	type GatewayAccountingStatus,
	type GatewayRequestClass,
	INFERENCE_OBJECT_TYPES,
	isPossiblyJournaledGatewayRequestClass,
} from "../src/sources/records";
import { ensureSourceSchema, registerLocalSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-journaled-gateway-");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const NOW = BASE + 60 * MINUTE;
type GatewayRow = Record<string, string | number | null>;
const REQUEST_CLASSES = [
	["text_completion", "chat"],
	["text_completion_stream", "chat"],
	["chat_completion", "chat"],
	["chat_completion_stream", "chat"],
	["responses", "responses"],
	["responses_stream", "responses"],
	["decisions", "native-judge"],
	["embedding", "embedding"],
	["rerank", "rerank"],
	["speech", "speech"],
	["speech_stream", "speech"],
	["transcription", "transcription"],
	["transcription_stream", "transcription"],
	["image_generation", "image"],
	["image_generation_stream", "image"],
	["image_edit", "image"],
	["image_edit_stream", "image"],
	["image_variation", "image"],
	["video_generation", "video"],
	["video_edit", "video"],
	["ocr", "ocr"],
	["unrecognized-kind", "unknown"],
] as const satisfies readonly (readonly [string, GatewayRequestClass])[];
const TRANSCRIPT_CLASSES: Readonly<Partial<Record<GatewayRequestClass, true>>> = {
	chat: true,
	responses: true,
	unknown: true,
};

interface StoredMessage {
	id: number;
	source: string;
	session_file: string;
	entry_id: string;
}

interface StoredRequest {
	source_id: string;
	status: string;
	accounting_status: GatewayAccountingStatus;
	request_class: GatewayRequestClass;
	linked_message_id: number | null;
	promoted_message_id: number | null;
	needs_reconcile: number;
}

let originalPolicy: string | undefined;
beforeEach(() => {
	originalPolicy = process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS;
	delete process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS;
});
afterEach(() => {
	if (originalPolicy === undefined) delete process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS;
	else process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS = originalPolicy;
});

function root(): string {
	const temp = isolation.current();
	if (!temp) throw new Error("Journaled gateway tests require isolated storage");
	return temp.join("sources");
}

async function database(): Promise<Database> {
	const db = await initDb();
	ensureSourceSchema(db);
	return db;
}

function gateway(id: string, over: GatewayRow = {}): GatewayRow {
	return {
		source_id: id,
		timestamp: BASE,
		object_type: "chat_completion",
		provider: "coverage-provider",
		model: "coverage-model",
		virtual_key_name: "Journaled",
		session_id: `scope:${id}`,
		prompt_tokens: 150,
		completion_tokens: 40,
		total_tokens: 190,
		cache_read_tokens: 30,
		cache_write_tokens: 20,
		cost: 0.5,
		latency: 2000,
		status: "success",
		stop_reason: "stop",
		...over,
	};
}

function seedGateway(db: Database, id: string, over: GatewayRow = {}): void {
	const raw = gateway(id, over);
	const row = {
		ingested_at: NOW,
		needs_reconcile: 1,
		accounting_status: "pending",
		request_class: classifyGatewayRequest(raw),
		...raw,
	};
	const fields = Object.keys(row);
	db.query(`INSERT INTO gateway_requests (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`).run(
		...Object.values(row),
	);
}

function local(db: Database, id: string, sessionId = `scope:${id}`, timestamp = BASE): StoredMessage {
	const record: MessageStats = {
		sessionFile: path.join(root(), "local", `${id}.jsonl`),
		entryId: id,
		folder: "/work/local",
		model: "coverage-model",
		provider: "coverage-provider",
		api: "openai-responses",
		timestamp,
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
	};
	registerLocalSession(db, record.sessionFile, sessionId);
	insertMessageStats([record]);
	return db
		.query<StoredMessage, [string, string]>("SELECT * FROM messages WHERE session_file = ? AND entry_id = ?")
		.get(record.sessionFile, record.entryId)!;
}

function evidence(db: Database, client: string, linked: number, unmatched = 0, timestamp = BASE): void {
	db.transaction(() => {
		for (let index = 0; index < linked + unmatched; index++) {
			const id = `${client}:${index}`;
			const owner = index < linked ? local(db, id, `scope:${id}`, timestamp) : null;
			seedGateway(db, id, {
				virtual_key_name: client,
				timestamp,
				linked_message_id: owner?.id ?? null,
				accounting_status: owner ? "linked" : "pending",
				needs_reconcile: owner ? 0 : 1,
			});
		}
	})();
}

function messages(db: Database): StoredMessage[] {
	return db.query<StoredMessage, []>("SELECT * FROM messages ORDER BY id").all();
}

function requests(db: Database): StoredRequest[] {
	return db.query<StoredRequest, []>("SELECT * FROM gateway_requests ORDER BY source_id").all();
}

function request(db: Database, id: string): StoredRequest {
	return db.query<StoredRequest, [string]>("SELECT * FROM gateway_requests WHERE source_id = ?").get(id)!;
}

function reconcile(db: Database, options: ReconcileOptions = {}) {
	return reconcileExternalSources(db, { now: NOW, journaledGatewayClients: "", ...options });
}

function sync(db: Database, options: ReconcileOptions = {}) {
	return syncExternalSources(db, { directory: root(), now: NOW, journaledGatewayClients: "", ...options });
}

async function spool(source: "bifrost" | "agentsview", rows: readonly unknown[]): Promise<void> {
	const directory = path.join(root(), source);
	await fs.mkdir(directory, { recursive: true });
	const file = path.join(directory, "20261025.jsonl");
	await Bun.write(`${file}.next`, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
	await fs.rename(`${file}.next`, file);
}

function trackGatewayInsertions(db: Database): void {
	db.run(`CREATE TEMP TABLE gateway_insertions (message_id INTEGER);
		CREATE TEMP TRIGGER track_gateway_insertions AFTER INSERT ON messages WHEN NEW.source = 'gateway' BEGIN
			INSERT INTO gateway_insertions VALUES (NEW.id);
		END`);
}

function gatewayInsertions(db: Database): number {
	return db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM gateway_insertions").get()!.count;
}

function facts(db: Database) {
	return db
		.query(`SELECT source_id, timestamp, virtual_key_name, prompt_tokens, completion_tokens, total_tokens,
			cache_read_tokens, cache_write_tokens, cost, status, ingested_at FROM gateway_requests ORDER BY source_id`)
		.all();
}

describe("journaled gateway policy", () => {
	it("requires twenty exact canonical links without a request-share gate", async () => {
		const db = await database();
		evidence(db, "Few", 19);
		evidence(db, "LowShare", 20, 80);
		evidence(db, "Boundary", 20);
		const policy = getJournaledGatewayPolicy(db, { now: NOW, config: "" });
		expect([...policy.clients]).toEqual(["Boundary", "LowShare"]);
		expect(policy.decisions.get("Few")).toEqual({
			client: "Few",
			journaled: false,
			source: "auto",
			linkedRequests: 19,
		});
		expect(policy.decisions.get("LowShare")).toEqual({
			client: "LowShare",
			journaled: true,
			source: "auto",
			linkedRequests: 20,
		});
	});

	it("detects no-env OMP identity from 2,900 exact links among 290,000 observations", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		db.transaction(() => {
			const owner = local(db, "OMP:0", "scope:OMP");
			// Populate canonical owners before gateway observations to avoid invalidation churn.
			db.query(`WITH RECURSIVE owners(ordinal) AS (
				VALUES (1) UNION ALL SELECT ordinal + 1 FROM owners WHERE ordinal < 2899
			)
			INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, duration, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total,
				source, tokens_known, tokens_from_gateway
			)
			SELECT m.session_file, 'OMP:' || owners.ordinal, m.folder, m.model, m.provider, m.api,
				m.timestamp, m.duration, m.stop_reason, m.input_tokens, m.output_tokens, m.cache_read_tokens,
				m.cache_write_tokens, m.total_tokens, m.premium_requests, m.cost_input, m.cost_output,
				m.cost_cache_read, m.cost_cache_write, m.cost_total, m.source, m.tokens_known, m.tokens_from_gateway
			FROM owners CROSS JOIN messages m WHERE m.id = ?`).run(owner.id);
			db.query(`WITH RECURSIVE observations(ordinal) AS (
				VALUES (0) UNION ALL SELECT ordinal + 1 FROM observations WHERE ordinal < 289999
			)
			INSERT INTO gateway_requests (
				source_id, timestamp, object_type, request_class, provider, model, virtual_key_name, session_id,
				prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens,
				status, linked_message_id, accounting_status, needs_reconcile, ingested_at
			)
			SELECT 'OMP:' || ordinal, ?, 'chat_completion', 'chat', 'coverage-provider', 'coverage-model',
				'OMP', 'scope:OMP', 150, 40, 190, 30, 20, 'success',
				CASE WHEN ordinal < 2900 THEN (
					SELECT id FROM messages WHERE session_file = ? AND entry_id = 'OMP:' || observations.ordinal
				) END,
				CASE WHEN ordinal < 2900 THEN 'linked' ELSE 'pending' END,
				CASE WHEN ordinal < 2900 THEN 0 ELSE 1 END, ?
			FROM observations`).run(BASE, owner.session_file, NOW);
		})();
		expect(
			db
				.query(`SELECT COUNT(*) AS observations, COUNT(linked_message_id) AS linkedRequests
				FROM gateway_requests WHERE virtual_key_name = 'OMP'`)
				.get(),
		).toEqual({ observations: 290000, linkedRequests: 2900 });
		const policy = getJournaledGatewayPolicy(db, { now: NOW });
		expect([...policy.clients]).toEqual(["OMP"]);
		expect(policy.decisions.get("OMP")).toEqual({
			client: "OMP",
			journaled: true,
			source: "auto",
			linkedRequests: 2900,
		});
		expect(db.query("SELECT COUNT(*) AS count FROM messages WHERE source = 'omp'").get()).toEqual({ count: 2900 });
		expect(gatewayInsertions(db)).toBe(0);
	}, 30_000);

	it("accepts exact OMP and AgentsView proof across inference classes, outcomes and model identities", async () => {
		const db = await database();
		for (const [index, [objectType]] of REQUEST_CLASSES.entries()) {
			const id = `any-class:${objectType}`;
			const owner = local(db, id);
			if (index % 2) db.query("UPDATE messages SET source = 'agentsview' WHERE id = ?").run(owner.id);
			seedGateway(db, id, {
				virtual_key_name: "AnyClass",
				object_type: objectType,
				model: index % 2 ? null : "different-requested-model",
				status: ["success", "error", null, "timeout", "cancelled"][index % 5]!,
				linked_message_id: owner.id,
				accounting_status: "linked",
				needs_reconcile: 0,
			});
		}
		const policy = getJournaledGatewayPolicy(db, { now: NOW, config: "" });
		expect(policy.clients.has("AnyClass")).toBe(true);
		expect(policy.decisions.get("AnyClass")?.linkedRequests).toBe(REQUEST_CLASSES.length);
	});

	it("rejects mismatched, missing, zero, noncanonical and wire-derived pairing evidence", async () => {
		const db = await database();
		evidence(db, "Unproven", 19);
		for (const [suffix, over, changes] of [
			["prompt-mismatch", { prompt_tokens: 149 }, ""],
			["output-mismatch", { completion_tokens: 39 }, ""],
			["unknown-prompt", { prompt_tokens: null }, ""],
			["unknown-output", { completion_tokens: null }, ""],
			["unknown-local", {}, "tokens_known = 0"],
			["wire-derived", { object_type: "decisions" }, "is_model_usage = 1, tokens_from_gateway = 1"],
			["gateway-owner", {}, "source = 'gateway'"],
			["other-owner", {}, "source = 'other'"],
			[
				"zero-native",
				{ object_type: "decisions", prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
				"is_model_usage = 1, input_tokens = 0, output_tokens = 0, cache_read_tokens = 0, cache_write_tokens = 0",
			],
		] as const) {
			const owner = local(db, `invalid:${suffix}`);
			if (changes) db.query(`UPDATE messages SET ${changes} WHERE id = ?`).run(owner.id);
			seedGateway(db, `invalid:${suffix}`, {
				virtual_key_name: "Unproven",
				linked_message_id: owner.id,
				...over,
			});
		}
		const missing = local(db, "missing-owner");
		db.query("DELETE FROM messages WHERE id = ?").run(missing.id);
		seedGateway(db, "missing-owner", { virtual_key_name: "Unproven", linked_message_id: missing.id });
		const policy = getJournaledGatewayPolicy(db, { now: NOW, config: "" });
		expect(policy.clients.has("Unproven")).toBe(false);
		expect(policy.decisions.get("Unproven")?.linkedRequests).toBe(19);
	});

	it("uses an inclusive trailing thirty-day proof window and excludes future observations", async () => {
		const db = await database();
		evidence(db, "AtBoundary", 20, 0, NOW - 30 * DAY);
		evidence(db, "TooOld", 19, 0, NOW - 30 * DAY);
		const oldOwner = local(db, "older", "scope:older", NOW - 30 * DAY - 1);
		seedGateway(db, "older", {
			virtual_key_name: "TooOld",
			timestamp: NOW - 30 * DAY - 1,
			linked_message_id: oldOwner.id,
		});
		evidence(db, "Future", 19, 0, NOW);
		const futureOwner = local(db, "future", "scope:future", NOW + 1);
		seedGateway(db, "future", { virtual_key_name: "Future", timestamp: NOW + 1, linked_message_id: futureOwner.id });
		expect([...getJournaledGatewayPolicy(db, { now: NOW, config: "" }).clients]).toEqual(["AtBoundary"]);
		const next = getJournaledGatewayPolicy(db, { now: NOW + 1, config: "" });
		expect(next.clients.has("AtBoundary")).toBe(true);
		expect(next.decisions.get("AtBoundary")?.linkedRequests).toBe(0);
		expect(next.clients.has("Future")).toBe(true);
		expect(next.clients.has("TooOld")).toBe(false);
	});

	it("persists proven identities across restart while any canonical link remains inside ninety days", async () => {
		let db = await database();
		evidence(db, "Sticky", 20, 0, NOW - 30 * DAY);
		expect(getJournaledGatewayPolicy(db, { now: NOW, config: "" }).clients.has("Sticky")).toBe(true);
		const owner = local(db, "retention", "scope:retention", NOW);
		db.query(`UPDATE messages SET source = 'agentsview', tokens_known = 0, tokens_from_gateway = 1,
			is_model_usage = 1, input_tokens = 0, output_tokens = 0, cache_read_tokens = 0, cache_write_tokens = 0
			WHERE id = ?`).run(owner.id);
		seedGateway(db, "retention", {
			virtual_key_name: "Sticky",
			timestamp: NOW,
			object_type: "decisions",
			prompt_tokens: null,
			completion_tokens: null,
			status: "error",
			linked_message_id: owner.id,
			accounting_status: "linked",
			needs_reconcile: 0,
		});
		closeDb();
		db = await database();
		const retained = getJournaledGatewayPolicy(db, { now: NOW + 90 * DAY, config: "" });
		expect(retained.decisions.get("Sticky")).toMatchObject({ journaled: true, linkedRequests: 0, source: "auto" });
		expect(getJournaledGatewayPolicy(db, { now: NOW + 90 * DAY + 1, config: "" }).clients.has("Sticky")).toBe(false);
	});

	it("does not retain an expired identity using future, missing or noncanonical links", async () => {
		const db = await database();
		evidence(db, "Expired", 20, 0, NOW - 30 * DAY);
		expect(getJournaledGatewayPolicy(db, { now: NOW, config: "" }).clients.has("Expired")).toBe(true);
		const future = NOW + 60 * DAY + 2;
		const futureOwner = local(db, "future-retention", "scope:future-retention", future);
		seedGateway(db, "future-retention", {
			virtual_key_name: "Expired",
			timestamp: future,
			linked_message_id: futureOwner.id,
		});
		const removed = local(db, "removed-retention", "scope:removed-retention", NOW);
		db.query("DELETE FROM messages WHERE id = ?").run(removed.id);
		seedGateway(db, "removed-retention", { virtual_key_name: "Expired", linked_message_id: removed.id });
		const noncanonical = local(db, "noncanonical-retention", "scope:noncanonical-retention", NOW);
		db.query("UPDATE messages SET source = 'gateway' WHERE id = ?").run(noncanonical.id);
		seedGateway(db, "noncanonical-retention", { virtual_key_name: "Expired", linked_message_id: noncanonical.id });
		expect(getJournaledGatewayPolicy(db, { now: NOW + 60 * DAY, config: "" }).clients.has("Expired")).toBe(true);
		expect(getJournaledGatewayPolicy(db, { now: NOW + 60 * DAY + 1, config: "" }).clients.has("Expired")).toBe(false);
		expect(getJournaledGatewayPolicy(db, { now: future, config: "" }).clients.has("Expired")).toBe(false);
	});

	it("keeps deterministic count and proof-window overrides without bypassing sticky retention", async () => {
		const db = await database();
		evidence(db, "Small", 1, 1, NOW - 1000);
		expect(
			getJournaledGatewayPolicy(db, { config: "", minLinkedRequests: 2, windowMs: 1000, now: NOW }).clients.has(
				"Small",
			),
		).toBe(false);
		expect(
			getJournaledGatewayPolicy(db, { config: "", minLinkedRequests: 1, windowMs: 999, now: NOW }).clients.has(
				"Small",
			),
		).toBe(false);
		const options = { config: "", minLinkedRequests: 1, windowMs: 1000 };
		expect(getJournaledGatewayPolicy(db, { ...options, now: NOW }).clients.has("Small")).toBe(true);
		expect(getJournaledGatewayPolicy(db, { ...options, now: NOW + 1 }).clients.has("Small")).toBe(true);
	});

	it("applies explicit includes and opt-outs over automatic identities with the last directive winning", async () => {
		const db = await database();
		evidence(db, "Auto", 20, 5);
		const policy = getJournaledGatewayPolicy(db, {
			now: NOW,
			config: " Auto, !Auto, Manual, !Manual, Manual, !Missing, , ! ",
		});
		expect([...policy.clients]).toEqual(["Manual"]);
		expect(policy.decisions.get("Auto")).toMatchObject({ source: "exclude", linkedRequests: 20, journaled: false });
		expect(policy.decisions.get("Manual")).toMatchObject({ source: "include", linkedRequests: 0, journaled: true });
		expect(policy.decisions.get("Missing")).toMatchObject({ source: "exclude", journaled: false });
		expect(getJournaledGatewayPolicy(db, { now: NOW + 31 * DAY, config: "!Auto" }).clients.has("Auto")).toBe(false);
		expect([...getJournaledGatewayPolicy(db, { now: NOW + 31 * DAY, config: "" }).clients]).toEqual(["Auto"]);
		expect(getJournaledGatewayPolicy(db, { now: NOW, config: "!Auto, Auto" }).clients.has("Auto")).toBe(true);
	});

	it("never treats a forced include alone as automatic proof", async () => {
		const db = await database();
		evidence(db, "Manual", 19);
		expect(getJournaledGatewayPolicy(db, { now: NOW, config: "Manual" }).clients.has("Manual")).toBe(true);
		expect(getJournaledGatewayPolicy(db, { now: NOW + 31 * DAY, config: "" }).clients.has("Manual")).toBe(false);
	});

	it("defaults to the environment, including defined-empty, while explicit options keep precedence", async () => {
		const db = await database();
		evidence(db, "Auto", 20);
		process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS = "!Auto, Manual";
		expect([...getJournaledGatewayPolicy(db, { now: NOW }).clients]).toEqual(["Manual"]);
		expect([...getJournaledGatewayPolicy(db, { now: NOW, config: "" }).clients]).toEqual(["Auto"]);
		process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS = "";
		expect([...getJournaledGatewayPolicy(db, { now: NOW }).clients]).toEqual(["Auto"]);
		expect([...getJournaledGatewayPolicy(db, { now: NOW, config: "!Auto, Forced" }).clients]).toEqual(["Forced"]);
		process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS = "!Auto, Manual";
		await spool("bifrost", [gateway("manual", { virtual_key_name: "Manual" })]);
		await syncExternalSources(db, { directory: root(), now: NOW });
		expect(request(db, "manual").accounting_status).toBe("unjournaled");
		expect(messages(db)).toHaveLength(20);
	});
});

describe("journaled gateway canonical suppression", () => {
	it("never inserts unmatched journaled observations, even before grace or with failed/unknown usage", async () => {
		const db = await database();
		await refreshRollups();
		trackGatewayInsertions(db);
		await spool("bifrost", [
			gateway("old"),
			gateway("recent", { timestamp: NOW - 1 }),
			gateway("failed", { status: "error", stop_reason: "error" }),
			gateway("unknown", { prompt_tokens: null, completion_tokens: null, total_tokens: null }),
			gateway("zero", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
		]);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toEqual({
			agentsview: 0,
			gateway: 5,
			linked: 0,
			promoted: 0,
			removed: 0,
			metadataChanges: 5,
		});
		expect(requests(db)).toHaveLength(5);
		// Excluded observations still register session facts, never canonical usage.
		expect(db.query("SELECT COUNT(*) AS count FROM source_sessions WHERE origin = 'gateway'").get()).toEqual({
			count: 5,
		});
		expect(requests(db).every(row => row.accounting_status === "unjournaled")).toBe(true);
		expect(requests(db).every(row => row.linked_message_id === null && row.promoted_message_id === null)).toBe(true);
		expect(request(db, "failed").status).toBe("error");
		expect(messages(db)).toEqual([]);
		expect(gatewayInsertions(db)).toBe(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 0, totalInputTokens: 0, totalCost: 0 });
		expect(getRollupStatus().dirtyHours).toBe(0);
		await refreshRollups();
		expect(getOverallStats(null).totalRequests).toBe(0);
		const settled = requests(db);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toEqual({
			agentsview: 0,
			gateway: 0,
			linked: 0,
			promoted: 0,
			removed: 0,
		});
		expect(requests(db)).toEqual(settled);
		expect(gatewayInsertions(db)).toBe(0);
	});

	it("uses links established in the same pass before deciding whether any unmatched row can be canonical", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		for (let index = 0; index < 20; index++) {
			local(db, `linked:${index}`);
			seedGateway(db, `linked:${index}`);
		}
		for (let index = 0; index < 5; index++) seedGateway(db, `unmatched:${index}`, { timestamp: BASE - 1 });
		expect(getJournaledGatewayPolicy(db, { now: NOW, config: "" }).clients.has("Journaled")).toBe(false);
		expect(reconcile(db)).toEqual({ linked: 20, promoted: 0, removed: 0 });
		expect(requests(db).filter(row => row.accounting_status === "linked")).toHaveLength(20);
		expect(requests(db).filter(row => row.accounting_status === "unjournaled")).toHaveLength(5);
		expect(
			new Set(
				requests(db)
					.filter(row => row.linked_message_id !== null)
					.map(row => row.linked_message_id),
			).size,
		).toBe(20);
		expect(messages(db)).toHaveLength(20);
		expect(gatewayInsertions(db)).toBe(0);
		const settled = requests(db);
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(requests(db)).toEqual(settled);
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 20, totalInputTokens: 2000, totalCost: 2.5 });
	});

	it("detects twenty newly linked chat requests despite one hundred unmatched native judge calls", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		for (let index = 0; index < 20; index++) {
			local(db, `chat-owner:${index}`);
			seedGateway(db, `chat-owner:${index}`);
		}
		for (let index = 0; index < 100; index++) {
			seedGateway(db, `native:${index}`, {
				object_type: "decisions",
				request_class: "unknown",
			});
		}
		seedGateway(db, "missing-chat");
		expect(reconcile(db)).toEqual({ linked: 20, promoted: 100, removed: 0 });
		const policy = getJournaledGatewayPolicy(db, { now: NOW, config: "" });
		expect(policy.clients.has("Journaled")).toBe(true);
		expect(policy.decisions.get("Journaled")).toMatchObject({ linkedRequests: 20 });
		expect(request(db, "missing-chat")).toMatchObject({ request_class: "chat", accounting_status: "unjournaled" });
		expect(
			requests(db).filter(row => row.request_class === "native-judge" && row.accounting_status === "gateway"),
		).toHaveLength(100);
		expect(messages(db)).toHaveLength(120);
		expect(gatewayInsertions(db)).toBe(100);
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 120, totalInputTokens: 12000, totalCost: 52.5 });
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
	});

	it("keeps auto suppression as unmatched traffic grows and links late owners exactly once", async () => {
		const db = await database();
		evidence(db, "Auto", 20, 5);
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(requests(db).filter(row => row.accounting_status === "unjournaled")).toHaveLength(5);
		seedGateway(db, "extra", { virtual_key_name: "Auto" });
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(requests(db).filter(row => row.accounting_status === "unjournaled")).toHaveLength(6);
		expect(requests(db).filter(row => row.accounting_status === "linked")).toHaveLength(20);
		expect(messages(db)).toHaveLength(20);
		const owner = local(db, "late-owner", "scope:extra");
		expect(reconcile(db)).toEqual({ linked: 1, promoted: 0, removed: 0 });
		expect(request(db, "extra").linked_message_id).toBe(owner.id);
		expect(requests(db).filter(row => row.accounting_status === "linked")).toHaveLength(21);
		expect(requests(db).filter(row => row.accounting_status === "unjournaled")).toHaveLength(5);
		expect(messages(db)).toHaveLength(21);
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
	});

	it("lets an explicit opt-out override eligible automatic coverage without changing linked ownership", async () => {
		const db = await database();
		evidence(db, "Auto", 20, 5);
		const owners = requests(db)
			.filter(row => row.linked_message_id !== null)
			.map(row => row.linked_message_id);
		expect(reconcile(db, { journaledGatewayClients: "!Auto" })).toEqual({ linked: 0, promoted: 5, removed: 0 });
		expect(reconcile(db, { journaledGatewayClients: "!Auto,Auto" })).toEqual({ linked: 0, promoted: 0, removed: 5 });
		expect(
			requests(db)
				.filter(row => row.linked_message_id !== null)
				.map(row => row.linked_message_id),
		).toEqual(owners);
		expect(reconcile(db, { journaledGatewayClients: "Auto,!Auto" })).toEqual({ linked: 0, promoted: 5, removed: 0 });
		expect(messages(db)).toHaveLength(25);
	});

	it("recovers suppressed usage after restart only when the last ninety-day canonical link expires", async () => {
		let db = await database();
		evidence(db, "Aging", 20, 0, NOW - 30 * DAY);
		seedGateway(db, "still-unmatched", { virtual_key_name: "Aging" });
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(request(db, "still-unmatched").accounting_status).toBe("unjournaled");
		closeDb();
		db = await database();
		expect(reconcile(db, { now: NOW + 60 * DAY })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(request(db, "still-unmatched").accounting_status).toBe("unjournaled");
		expect(reconcile(db, { now: NOW + 60 * DAY + 1 })).toEqual({ linked: 0, promoted: 1, removed: 0 });
		expect(request(db, "still-unmatched").accounting_status).toBe("gateway");
		expect(requests(db).filter(row => row.accounting_status === "linked")).toHaveLength(20);
	});

	it("uses newly linked unscoped native proof before promoting unmatched chat in the same pass", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		for (let index = 0; index < 20; index++) {
			const id = `native-proof:${index}`;
			const timestamp = NOW - (index + 1) * DAY;
			const owner = local(db, id, `scope:${id}`, timestamp);
			db.query("UPDATE messages SET api = 'typesafe', is_model_usage = 1 WHERE id = ?").run(owner.id);
			seedGateway(db, id, {
				virtual_key_name: "OMP",
				object_type: "decisions",
				session_id: null,
				model: "different-requested-native-model",
				timestamp,
			});
		}
		seedGateway(db, "missing-native-client-chat", { virtual_key_name: "OMP" });
		expect(reconcile(db)).toEqual({ linked: 20, promoted: 0, removed: 0 });
		expect(request(db, "missing-native-client-chat").accounting_status).toBe("unjournaled");
		expect(requests(db).filter(row => row.accounting_status === "linked")).toHaveLength(20);
		expect(messages(db)).toHaveLength(20);
		expect(gatewayInsertions(db)).toBe(0);
	});

	it("links late local and AgentsView owners without collapsing identical independent requests", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		await spool("bifrost", [
			gateway("local-a", { session_id: "scope:local" }),
			gateway("local-b", { session_id: "scope:local" }),
			gateway("remote", { session_id: "claude:late" }),
		]);
		await sync(db, { journaledGatewayClients: "Journaled" });
		expect(requests(db).every(row => row.accounting_status === "unjournaled" && row.needs_reconcile === 0)).toBe(
			true,
		);
		const first = local(db, "first-local", "scope:local");
		expect(request(db, "local-a").needs_reconcile).toBe(1);
		await spool("agentsview", [
			{
				source_id: "late-view",
				session_id: "claude:late",
				ordinal: 0,
				agent: "claude",
				machine: "remote",
				project: "/work/remote",
				timestamp: BASE,
				model: "coverage-model",
				input_tokens: 100,
				output_tokens: 40,
				cache_read_tokens: 30,
				cache_write_tokens: 20,
				cost: 0.25,
			},
		]);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toMatchObject({
			linked: 2,
			promoted: 0,
			removed: 0,
		});
		expect(request(db, "local-a")).toMatchObject({ linked_message_id: first.id, accounting_status: "linked" });
		expect(request(db, "local-b").accounting_status).toBe("unjournaled");
		expect(request(db, "remote").accounting_status).toBe("linked");
		const second = local(db, "second-local", "scope:local");
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 1, promoted: 0, removed: 0 });
		expect(request(db, "local-b").linked_message_id).toBe(second.id);
		expect(
			messages(db)
				.map(row => row.source)
				.sort(),
		).toEqual(["agentsview", "omp", "omp"]);
		expect(gatewayInsertions(db)).toBe(0);
		const settled = requests(db);
		expect(reconcile(db, { journaledGatewayClients: "!Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(requests(db)).toEqual(settled);
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 3, totalInputTokens: 300, totalCost: 0.5 });
	});

	it("removes existing rolled promotions on an explicit flip while retaining every raw gateway fact", async () => {
		const db = await database();
		await spool("bifrost", [gateway("successful"), gateway("failed", { status: "error" })]);
		expect(await sync(db)).toMatchObject({ linked: 0, promoted: 2, removed: 0 });
		const originalFacts = facts(db);
		const promotedIds = requests(db).map(row => row.promoted_message_id);
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalInputTokens: 200, totalCost: 1 });
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 2 });
		expect(messages(db)).toEqual([]);
		expect(requests(db)).toHaveLength(2);
		expect(
			requests(db).every(row => row.accounting_status === "unjournaled" && row.promoted_message_id === null),
		).toBe(true);
		for (const id of promotedIds) expect(db.query("SELECT id FROM messages WHERE id = ?").get(id)).toBeNull();
		expect(facts(db)).toEqual(originalFacts);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 0, totalInputTokens: 0, totalCost: 0 });
		await refreshRollups();
		expect(getOverallStats(null).totalRequests).toBe(0);
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(reconcile(db, { journaledGatewayClients: "Journaled,!Journaled" })).toEqual({
			linked: 0,
			promoted: 2,
			removed: 0,
		});
		expect(requests(db).every(row => row.accounting_status === "gateway")).toBe(true);
		expect(facts(db)).toEqual(originalFacts);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalInputTokens: 200, totalCost: 1 });
		await refreshRollups();
		expect(getOverallStats(null).totalRequests).toBe(2);
	});

	it("retroactively removes promotions when newly linked evidence turns automatic suppression on", async () => {
		const db = await database();
		seedGateway(db, "already-promoted");
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 1, removed: 0 });
		await refreshRollups();
		for (let index = 0; index < 20; index++) {
			local(db, `new-link:${index}`);
			seedGateway(db, `new-link:${index}`);
		}
		expect(reconcile(db)).toEqual({ linked: 20, promoted: 0, removed: 1 });
		expect(request(db, "already-promoted")).toMatchObject({
			accounting_status: "unjournaled",
			promoted_message_id: null,
		});
		expect(messages(db)).toHaveLength(20);
		expect(messages(db).every(row => row.source === "omp")).toBe(true);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 20, totalInputTokens: 2000, totalCost: 2.5 });
	});

	it("honors grace again after an explicit opt-out and after removing an include", async () => {
		const db = await database();
		seedGateway(db, "recent", { timestamp: NOW - 5 * MINUTE });
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(request(db, "recent").accounting_status).toBe("unjournaled");
		expect(reconcile(db, { journaledGatewayClients: "!Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(request(db, "recent").accounting_status).toBe("pending");
		expect(reconcile(db, { now: NOW + 25 * MINUTE })).toEqual({ linked: 0, promoted: 1, removed: 0 });
		expect(request(db, "recent").accounting_status).toBe("gateway");
		expect(messages(db)).toHaveLength(1);
	});

	it("counts canonical insertions rather than trigger writes or an already existing promotion", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		seedGateway(db, "existing");
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 1, removed: 0 });
		const original = messages(db)[0]!;
		db.run(`UPDATE gateway_requests SET promoted_message_id = NULL, accounting_status = 'pending', needs_reconcile = 1
			WHERE source_id = 'existing'`);
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(messages(db)).toEqual([original]);
		expect(request(db, "existing")).toMatchObject({ accounting_status: "gateway", promoted_message_id: original.id });
		expect(gatewayInsertions(db)).toBe(1);
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 1 });
		expect(requests(db)).toHaveLength(1);
	});
});

describe("gateway request-class accounting", () => {
	it("classifies every supported object type before interpreting native judge identities", () => {
		expect(Object.keys(INFERENCE_OBJECT_TYPES).sort()).toEqual(
			REQUEST_CLASSES.filter(([kind]) => kind !== "unrecognized-kind")
				.map(([kind]) => kind)
				.sort(),
		);
		for (const [objectType, requestClass] of REQUEST_CLASSES) {
			expect(classifyGatewayRequest({ object_type: objectType })).toBe(requestClass);
			expect(isPossiblyJournaledGatewayRequestClass(requestClass)).toBe(TRANSCRIPT_CLASSES[requestClass] === true);
		}
		expect(classifyGatewayRequest({ object_type: "embedding", provider: "typesafe", model: "jev-latest" })).toBe(
			"embedding",
		);
		expect(classifyGatewayRequest({ object_type: "image_generation", provider: "Drex", model: "drex-latest" })).toBe(
			"image",
		);
	});

	it("recognizes explicit native identities without treating generic small or unscoped chat as auxiliary", () => {
		const native: GatewayRow[] = [
			{ provider: "typesafe", model: "jev-latest" },
			{ provider: "Drex", model: "drex-latest" },
			{ provider: "Classifier", model: "native-version" },
			{ provider: "ExperientalLabs", model: "clev" },
			{ provider: "coverage-provider", model: "jev-1.13.0" },
			{ provider: "coverage-provider", model: "jev-preview" },
			{ provider: "coverage-provider", model: "drex-latest" },
			{ provider: "coverage-provider", model: "clev" },
			{ provider: "bifrost", model: "Drex/drex-latest" },
			{ provider: "bifrost", model: "bifrost/team-gateway/ExperientalLabs/clev" },
			{ provider: "openrouter", model: "~typesafe/jev-latest" },
		];
		for (const metadata of native) {
			expect(classifyGatewayRequest({ object_type: "chat_completion", ...metadata })).toBe("native-judge");
		}
		for (const model of ["title-model", "classifier-experiment", "vendor/drex-latest", "qwen/jev-1.13.0"]) {
			expect(
				classifyGatewayRequest({
					object_type: "chat_completion",
					provider: "coverage-provider",
					model,
					app: "coverage-app",
					user_agent: "coverage-agent",
				}),
			).toBe("chat");
		}
		expect(classifyGatewayRequest({})).toBe("unknown");
		expect(classifyGatewayRequest({ object_type: "toString" })).toBe("unknown");
	});

	it("does not mistake a mixed provider's chat models for native judgment", () => {
		for (const model of ["glm-5.3-uncensored:free", "ExperientalLabs/glm-5.3-flash-abliterated"]) {
			expect(classifyGatewayRequest({ object_type: "chat_completion", provider: "ExperientalLabs", model })).toBe(
				"chat",
			);
		}
		for (const model of ["jev-latest", "ExperientalLabs/clef", "bifrost/team-gateway/ExperientalLabs/clev"]) {
			expect(classifyGatewayRequest({ object_type: "chat_completion", provider: "ExperientalLabs", model })).toBe(
				"native-judge",
			);
		}
		expect(
			classifyGatewayRequest({
				object_type: "decisions",
				provider: "ExperientalLabs",
				model: "arbitrary-native-selector",
			}),
		).toBe("native-judge");
	});

	it("guards mixed-provider chat while retaining its explicit decision traffic", async () => {
		const db = await database();
		seedGateway(db, "mixed-chat", {
			provider: "ExperientalLabs",
			model: "glm-5.3-uncensored:free",
		});
		seedGateway(db, "mixed-native", {
			object_type: "decisions",
			provider: "ExperientalLabs",
			model: "glm-5.3-uncensored:free",
		});
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({
			linked: 0,
			promoted: 1,
			removed: 0,
		});
		expect(request(db, "mixed-chat")).toMatchObject({
			request_class: "chat",
			accounting_status: "unjournaled",
			promoted_message_id: null,
		});
		expect(request(db, "mixed-native")).toMatchObject({
			request_class: "native-judge",
			accounting_status: "gateway",
		});
	});

	it("keeps ambiguous OpenCode flash-lite and unscoped small chat guarded rather than inventing title purpose", async () => {
		const db = await database();
		for (const [id, sessionId] of [
			["scoped", "opencode-session"],
			["unscoped", null],
		] as const) {
			seedGateway(db, id, {
				provider: "gemini",
				model: "gemini-2.5-flash-lite",
				app: "OpenCode",
				user_agent: "opencode/coverage",
				session_id: sessionId,
				prompt_tokens: 10,
				completion_tokens: 5,
				total_tokens: 15,
				cache_read_tokens: 0,
				cache_write_tokens: 0,
				request_class: "auxiliary",
			});
		}
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(requests(db).every(row => row.request_class === "chat" && row.accounting_status === "unjournaled")).toBe(
			true,
		);
		expect(messages(db)).toEqual([]);
	});

	it("updates persisted classes on corrected facts and recovers or removes the corresponding promotion", async () => {
		const db = await database();
		await spool("bifrost", [gateway("corrected-kind")]);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toMatchObject({ promoted: 0, removed: 0 });
		expect(request(db, "corrected-kind")).toMatchObject({ request_class: "chat", accounting_status: "unjournaled" });
		await spool("bifrost", [gateway("corrected-kind", { object_type: "image_generation" })]);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toMatchObject({ promoted: 1, removed: 0 });
		expect(request(db, "corrected-kind")).toMatchObject({ request_class: "image", accounting_status: "gateway" });
		await spool("bifrost", [gateway("corrected-kind", { object_type: "responses" })]);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toMatchObject({ promoted: 0, removed: 1 });
		expect(request(db, "corrected-kind")).toMatchObject({
			request_class: "responses",
			accounting_status: "unjournaled",
		});
		expect(messages(db)).toEqual([]);
		expect(requests(db)).toHaveLength(1);
		expect(await sync(db, { journaledGatewayClients: "Journaled" })).toMatchObject({ promoted: 0, removed: 0 });
	});

	it("recovers previously suppressed native/nonchat classes but never inserts transcript-backed classes", async () => {
		const db = await database();
		trackGatewayInsertions(db);
		for (const [objectType] of REQUEST_CLASSES) {
			seedGateway(db, objectType, {
				object_type: objectType,
				request_class: "unknown",
				accounting_status: "unjournaled",
				needs_reconcile: 0,
			});
		}
		const counted = REQUEST_CLASSES.filter(([, requestClass]) => !TRANSCRIPT_CLASSES[requestClass]).length;
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({
			linked: 0,
			promoted: counted,
			removed: 0,
		});
		for (const [objectType, requestClass] of REQUEST_CLASSES) {
			const row = request(db, objectType);
			expect(row.request_class).toBe(requestClass);
			expect(row.status).toBe("success");
			expect(row.accounting_status).toBe(TRANSCRIPT_CLASSES[requestClass] ? "unjournaled" : "gateway");
			expect(row.promoted_message_id !== null).toBe(!TRANSCRIPT_CLASSES[requestClass]);
		}
		expect(requests(db)).toHaveLength(REQUEST_CLASSES.length);
		expect(messages(db)).toHaveLength(counted);
		expect(gatewayInsertions(db)).toBe(counted);
		await refreshRollups();
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: counted,
			totalInputTokens: counted * 100,
			totalCost: counted * 0.5,
		});
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
	});

	it("keeps existing native/nonchat promotions while a policy flip demotes only chat, responses and unknown", async () => {
		const db = await database();
		for (const [objectType] of REQUEST_CLASSES) seedGateway(db, objectType, { object_type: objectType });
		expect(reconcile(db)).toEqual({ linked: 0, promoted: REQUEST_CLASSES.length, removed: 0 });
		const originalFacts = facts(db);
		const originalIds = new Map(requests(db).map(row => [row.source_id, row.promoted_message_id]));
		await refreshRollups();
		const excluded = REQUEST_CLASSES.filter(([, requestClass]) => TRANSCRIPT_CLASSES[requestClass]).length;
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({
			linked: 0,
			promoted: 0,
			removed: excluded,
		});
		for (const [objectType, requestClass] of REQUEST_CLASSES) {
			if (!TRANSCRIPT_CLASSES[requestClass]) {
				expect(request(db, objectType).promoted_message_id).toBe(originalIds.get(objectType)!);
			}
		}
		expect(facts(db)).toEqual(originalFacts);
		expect(getOverallStats(null).totalRequests).toBe(REQUEST_CLASSES.length - excluded);
		expect(reconcile(db, { journaledGatewayClients: "!Journaled" })).toEqual({
			linked: 0,
			promoted: excluded,
			removed: 0,
		});
		expect(facts(db)).toEqual(originalFacts);
	});

	it("still honors grace for definitive native/nonchat requests and persists class when authoritative usage links", async () => {
		const db = await database();
		seedGateway(db, "young-image", { object_type: "image_generation", timestamp: NOW - 1 });
		const owner = local(db, "native-owner");
		db.query("UPDATE messages SET api = 'typesafe' WHERE id = ?").run(owner.id);
		seedGateway(db, "native-linked", { object_type: "decisions", session_id: "scope:native-owner" });
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 1, promoted: 0, removed: 0 });
		expect(request(db, "native-linked")).toMatchObject({
			request_class: "native-judge",
			accounting_status: "linked",
			linked_message_id: owner.id,
		});
		expect(request(db, "young-image")).toMatchObject({ request_class: "image", accounting_status: "pending" });
		expect(reconcile(db, { now: NOW + 30 * MINUTE - 1, journaledGatewayClients: "Journaled" })).toEqual({
			linked: 0,
			promoted: 1,
			removed: 0,
		});
		expect(request(db, "young-image").accounting_status).toBe("gateway");
		expect(messages(db)).toHaveLength(2);
	});
});

describe("gateway accounting schema cutover", () => {
	it("backfills accounting status and rechecks every old unlinked row exactly once", async () => {
		const db = await database();
		evidence(db, "Linked", 1);
		seedGateway(db, "promoted");
		seedGateway(db, "pending", { timestamp: NOW - 1 });
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 1, removed: 0 });
		const existingOwner = local(db, "pre-cutover-owner", "scope:promoted");
		db.run("UPDATE gateway_requests SET needs_reconcile = 0");
		const before = messages(db);
		db.run(`DROP TRIGGER source_reconcile_gateway_unlink;
			DROP TRIGGER source_reconcile_delete;
			ALTER TABLE gateway_requests DROP COLUMN accounting_status`);
		ensureSourceSchema(db);
		expect(request(db, "Linked:0")).toMatchObject({ accounting_status: "linked", needs_reconcile: 0 });
		expect(request(db, "promoted")).toMatchObject({ accounting_status: "gateway", needs_reconcile: 1 });
		expect(request(db, "pending")).toMatchObject({ accounting_status: "pending", needs_reconcile: 1 });
		expect(messages(db)).toEqual(before);
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 1, promoted: 0, removed: 1 });
		expect(request(db, "promoted")).toMatchObject({
			accounting_status: "linked",
			linked_message_id: existingOwner.id,
			promoted_message_id: null,
		});
		ensureSourceSchema(db);
		expect(requests(db).every(row => row.needs_reconcile === 0)).toBe(true);
		const owner = request(db, "Linked:0").linked_message_id;
		db.query("DELETE FROM messages WHERE id = ?").run(owner);
		expect(request(db, "Linked:0")).toMatchObject({
			linked_message_id: null,
			accounting_status: "pending",
			needs_reconcile: 1,
		});
		expect(reconcile(db, { journaledGatewayClients: "Linked" })).toEqual({ linked: 0, promoted: 0, removed: 0 });
		expect(request(db, "Linked:0").accounting_status).toBe("unjournaled");
	});

	it("backfills request classes and recovers old excluded native usage without demoting nonchat promotions", async () => {
		const db = await database();
		evidence(db, "Linked", 1);
		seedGateway(db, "speech", { object_type: "speech" });
		expect(reconcile(db)).toEqual({ linked: 0, promoted: 1, removed: 0 });
		seedGateway(db, "old-native", {
			object_type: "decisions",
			accounting_status: "unjournaled",
			needs_reconcile: 0,
		});
		seedGateway(db, "old-chat", { accounting_status: "unjournaled", needs_reconcile: 0 });
		const originalFacts = facts(db);
		db.run(`ALTER TABLE gateway_requests DROP COLUMN request_class;
			DELETE FROM meta WHERE key = 'gateway_request_classes_v2'`);
		ensureSourceSchema(db);
		expect(request(db, "old-native")).toMatchObject({ request_class: "native-judge", needs_reconcile: 1 });
		expect(request(db, "old-chat")).toMatchObject({ request_class: "chat", needs_reconcile: 1 });
		expect(request(db, "speech")).toMatchObject({ request_class: "speech", needs_reconcile: 1 });
		expect(request(db, "Linked:0")).toMatchObject({ request_class: "chat", accounting_status: "linked" });
		expect(reconcile(db, { journaledGatewayClients: "Journaled" })).toEqual({ linked: 0, promoted: 1, removed: 0 });
		expect(request(db, "old-native").accounting_status).toBe("gateway");
		expect(request(db, "old-chat").accounting_status).toBe("unjournaled");
		expect(request(db, "speech").accounting_status).toBe("gateway");
		expect(facts(db)).toEqual(originalFacts);
		expect(messages(db)).toHaveLength(3);
		ensureSourceSchema(db);
		expect(request(db, "old-native").needs_reconcile).toBe(0);
	});
});
