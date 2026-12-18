import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { getMessageById, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import type { MessageStatsInput } from "@oh-my-pi/omp-stats/types";
import { ensureSourceSchema } from "../src/sources/schema";
import { NATIVE_CLIENT_CANDIDATES_SQL } from "../src/sources/zero-usage";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-native-journal-access-");

const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const UPDATE_TRIGGER_KEY = "source_reconcile_identity_updates_v1";

interface GatewayOwner {
	source_id: string;
	linked_message_id: number | null;
	accounting_status: string;
	needs_reconcile: number;
}

async function seededOwners(): Promise<{ db: Database; id: number }> {
	const db = await initDb();
	const journal: MessageStatsInput = {
		sessionFile: "/native-access/session.jsonl",
		entryId: "native-judge",
		folder: "/native-access",
		model: "drex-v1.5",
		provider: "bifrost",
		api: "typesafe",
		timestamp: BASE,
		duration: null,
		ttft: null,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 30,
			cacheWrite: 20,
			totalTokens: 190,
			cost: { input: 0.125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 },
		},
		agentType: "main",
		isModelUsage: true,
	};
	insertMessageStats([journal]);
	const owner = db.query<{ id: number }, [string]>("SELECT id FROM messages WHERE entry_id = ?").get(journal.entryId);
	if (!owner) throw new Error("Native access fixture failed to insert its journal");
	const insert = db.query(`INSERT INTO gateway_requests (
		source_id, timestamp, object_type, request_class, provider, virtual_key_name,
		prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens,
		status, accounting_status, linked_message_id, needs_reconcile, ingested_at
	) VALUES (?, ?, 'decisions', 'native-judge', 'drex', 'OMP', 150, 40, 190, 30, 20,
		'success', ?, ?, 0, ?)`);
	insert.run("owner", BASE, "linked", owner.id, BASE);
	insert.run("neighbor", BASE + 1, "pending", null, BASE);
	return { db, id: owner.id };
}

function owners(db: Database): GatewayOwner[] {
	return db
		.query<GatewayOwner, []>(`SELECT source_id, linked_message_id, accounting_status, needs_reconcile
			FROM gateway_requests ORDER BY source_id`)
		.all();
}

describe("bounded native journal candidate access", () => {
	for (const [source, sql] of Object.entries(NATIVE_CLIENT_CANDIDATES_SQL)) {
		it(`range-seeks the eligible native index for ${source} before ownership/session lookups`, async () => {
			const db = await initDb();
			const plan = db
				.query<{ detail: string }, [number, number]>(`EXPLAIN QUERY PLAN ${sql}`)
				.all(BASE - 3000, BASE + 3000)
				.map(row => row.detail);
			const range = plan.find(detail =>
				detail.includes("SEARCH m USING INDEX idx_messages_native_journal_candidates"),
			);
			expect(range).toBeDefined();
			expect(range).toMatch(/source=\?.*timestamp>\?.*timestamp<\?/);
			expect(plan.some(detail => detail.includes("MULTI-INDEX OR"))).toBe(false);
			expect(plan.some(detail => detail.startsWith("SCAN m"))).toBe(false);
		});
	}

	it("indexes only un-enriched model_usage journals by source and timestamp", async () => {
		const db = await initDb();
		const columns = db
			.query<{ name: string }, []>("PRAGMA index_info(idx_messages_native_journal_candidates)")
			.all()
			.map(column => column.name);
		expect(columns).toEqual(["source", "timestamp"]);
		const index = db
			.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
			.get("idx_messages_native_journal_candidates");
		expect(index?.sql).toContain("WHERE is_model_usage = 1 AND tokens_from_gateway = 0");
	});
});

describe("native gateway outcome metadata invalidation", () => {
	it("keeps the owner and nearby requests settled when only gateway_status changes", async () => {
		const { db, id } = await seededOwners();
		const beforeOwners = owners(db);
		const beforeJournal = getMessageById(id);
		if (!beforeJournal) throw new Error("Native access fixture lost its journal");
		db.query("UPDATE messages SET gateway_status = ? WHERE id = ?").run("success", id);
		expect(owners(db)).toEqual(beforeOwners);
		expect(getMessageById(id)).toEqual({ ...beforeJournal, gatewayStatus: "success" });
		db.query("UPDATE messages SET gateway_status = ? WHERE id = ?").run("error", id);
		expect(owners(db)).toEqual(beforeOwners);
		expect(getMessageById(id)).toEqual({ ...beforeJournal, gatewayStatus: "error" });
	});

	it("replaces the legacy unconditional update trigger on existing databases", async () => {
		const { db, id } = await seededOwners();
		db.run("DROP TRIGGER source_reconcile_update");
		db.run(`CREATE TRIGGER source_reconcile_update AFTER UPDATE ON messages
			WHEN NEW.source <> 'gateway' BEGIN
				UPDATE gateway_requests SET linked_message_id = NULL, needs_reconcile = 1
				WHERE linked_message_id = NEW.id;
				UPDATE gateway_requests SET needs_reconcile = 1
				WHERE timestamp BETWEEN NEW.timestamp - 900000 AND NEW.timestamp + 900000;
			END`);
		db.query("DELETE FROM meta WHERE key = ?").run(UPDATE_TRIGGER_KEY);
		ensureSourceSchema(db);
		const before = owners(db);
		db.query("UPDATE messages SET gateway_status = ? WHERE id = ?").run("success", id);
		expect(owners(db)).toEqual(before);
		expect(db.query("SELECT value FROM meta WHERE key = ?").get(UPDATE_TRIGGER_KEY)).toEqual({ value: "complete" });
	});

	for (const [field, assignment] of [
		["usage", "input_tokens = input_tokens + 1"],
		["cost", "cost_total = cost_total + 0.5"],
		["mode", "tokens_from_gateway = 1"],
		["kind", "is_model_usage = 0"],
		["provider", "provider = 'typesafe'"],
		["local outcome", "stop_reason = 'error'"],
	] as const) {
		it(`still invalidates ownership and neighbors for true ${field} updates`, async () => {
			const { db, id } = await seededOwners();
			db.query(`UPDATE messages SET ${assignment} WHERE id = ?`).run(id);
			expect(owners(db)).toEqual([
				{ source_id: "neighbor", linked_message_id: null, accounting_status: "pending", needs_reconcile: 1 },
				{ source_id: "owner", linked_message_id: null, accounting_status: "pending", needs_reconcile: 1 },
			]);
		});
	}
});
