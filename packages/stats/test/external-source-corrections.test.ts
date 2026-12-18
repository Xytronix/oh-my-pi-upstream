import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { closeDb, initDb, insertMessageStats, repriceRequestCosts } from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getRollupStatus, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { syncExternalSources } from "../src/sources/ingest";
import type { SourceRecord } from "../src/sources/records";
import { ensureSourceSchema, registerLocalSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-source-corrections-");
const BASE = Date.parse("2026-10-25T12:00:00.000Z");
const NOW = BASE + 60 * 60_000;
const UUID = "33333333-3333-4333-8333-333333333333";

interface StoredMessage {
	id: number;
	session_file: string;
	entry_id: string;
	source: string;
	model: string;
	provider: string;
	api: string;
	timestamp: number;
	stop_reason: string;
	cost_provenance: string | null;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	cost_total: number;
	cost_unpriced: number;
	tokens_known: number;
}

interface StoredRequest {
	source_id: string;
	linked_message_id: number | null;
	promoted_message_id: number | null;
	ingested_at: number;
	needs_reconcile: number;
	cost: number | null;
}

function root(): string {
	const temp = isolation.current();
	if (!temp) throw new Error("Source corrections require isolated storage");
	return temp.join("sources");
}

async function database(): Promise<Database> {
	const db = await initDb();
	ensureSourceSchema(db);
	return db;
}

function gateway(id: string, over: SourceRecord = {}) {
	return {
		source_id: id,
		timestamp: BASE,
		object_type: "chat_completion",
		provider: "coverage-provider",
		model: "coverage-model",
		session_id: `scope:${id}`,
		virtual_key_name: "original-key",
		user_agent: "original-client",
		app: "original-app",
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
		number_of_retries: 0,
		fallback_index: 0,
		...over,
	};
}

function agentsview(id: string, over: SourceRecord = {}) {
	return {
		source_id: id,
		session_id: `claude:${id}`,
		ordinal: 0,
		agent: "claude",
		machine: "remote",
		project: "/work/external",
		timestamp: BASE,
		model: "coverage-model",
		input_tokens: 100,
		output_tokens: 40,
		cache_read_tokens: 30,
		cache_write_tokens: 20,
		cost: 0.25,
		...over,
	};
}

function local(db: Database, entryId: string, over: Partial<MessageStats> = {}, register = true): StoredMessage {
	const record: MessageStats = {
		sessionFile: path.join(root(), "local", `${entryId}.jsonl`),
		entryId,
		folder: "/work/local",
		model: "coverage-model",
		provider: "bifrost",
		api: "openai-responses",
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
	if (register) registerLocalSession(db, record.sessionFile, UUID);
	insertMessageStats([record]);
	return db
		.query<StoredMessage, [string, string]>("SELECT * FROM messages WHERE session_file = ? AND entry_id = ?")
		.get(record.sessionFile, record.entryId)!;
}

function messages(db: Database): StoredMessage[] {
	return db.query<StoredMessage, []>("SELECT * FROM messages ORDER BY session_file, entry_id").all();
}

function request(db: Database, id: string): StoredRequest | null {
	return db.query<StoredRequest, [string]>("SELECT * FROM gateway_requests WHERE source_id = ?").get(id);
}

async function spool(source: "agentsview" | "bifrost", rows: readonly unknown[], day = "20261025"): Promise<string> {
	const directory = path.join(root(), source);
	await fs.mkdir(directory, { recursive: true });
	const file = path.join(directory, `${day}.jsonl`);
	const content = rows.length ? `${rows.map(row => JSON.stringify(row)).join("\n")}\n` : "";
	await Bun.write(`${file}.next`, content);
	await fs.rename(`${file}.next`, file);
	return file;
}

async function publishSnapshot(names: readonly string[]): Promise<string> {
	const directory = path.join(root(), "agentsview");
	await fs.mkdir(directory, { recursive: true });
	const files = [];
	for (const name of [...names].sort()) {
		const bytes = new Uint8Array(await Bun.file(path.join(directory, name)).arrayBuffer());
		files.push({ name, size: bytes.byteLength, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
	}
	const file = path.join(directory, ".snapshot.json");
	await Bun.write(`${file}.next`, JSON.stringify({ version: 1, files }));
	await fs.rename(`${file}.next`, file);
	return file;
}

function sync(db: Database, now = NOW) {
	return syncExternalSources(db, { directory: root(), now });
}

describe("gateway corrections", () => {
	it("updates an existing promotion and all mutable metadata without duplicating the request", async () => {
		const db = await database();
		await spool("bifrost", [gateway("corrected")]);
		await sync(db);
		const original = messages(db)[0]!;
		const ingestedAt = request(db, "corrected")!.ingested_at;
		await refreshRollups();
		await spool("bifrost", [
			gateway("corrected", {
				timestamp: BASE + 1000,
				object_type: "responses_stream",
				provider: "updated-provider",
				model: "updated-model",
				session_id: "updated-scope",
				virtual_key_name: "updated-key",
				user_agent: "updated-client",
				app: "updated-app",
				prompt_tokens: 230,
				completion_tokens: 50,
				total_tokens: 280,
				cache_read_tokens: 20,
				cache_write_tokens: 10,
				cost: 0.75,
				latency: 3500,
				upstream_latency: 3000,
				status: "error",
				stop_reason: "error",
				error_details: "private upstream payload",
				number_of_retries: 2,
				fallback_index: 1,
			}),
		]);
		await sync(db, NOW + 1000);
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]).toMatchObject({
			id: original.id,
			source: "gateway",
			entry_id: "corrected",
			api: "responses_stream",
			model: "updated-model",
			provider: "updated-provider",
			timestamp: BASE + 1000,
			input_tokens: 200,
			output_tokens: 50,
			cache_read_tokens: 20,
			cache_write_tokens: 10,
			total_tokens: 280,
			cost_total: 0.75,
			cost_unpriced: 0,
			duration: 3500,
			stop_reason: "error",
		});
		expect(request(db, "corrected")).toMatchObject({
			promoted_message_id: original.id,
			linked_message_id: null,
			needs_reconcile: 0,
			ingested_at: ingestedAt,
			session_id: "updated-scope",
			virtual_key_name: "updated-key",
			user_agent: "updated-client",
			app: "updated-app",
			upstream_latency: 3000,
			number_of_retries: 2,
			fallback_index: 1,
			error_details: null,
		});
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 200,
			totalOutputTokens: 50,
			totalCost: 0.75,
		});
		const settled = { messages: messages(db), request: request(db, "corrected") };
		expect(await sync(db, NOW + 2000)).toMatchObject({ gateway: 0, promoted: 0, removed: 0 });
		expect({ messages: messages(db), request: request(db, "corrected") }).toEqual(settled);
	});

	it("does not import processing records before a single terminal success", async () => {
		const db = await database();
		const pending = ["processing", " pending ", "QUEUED", "in_progress", "running"].map((status, index) =>
			gateway(index === 0 ? "transition" : `pending-${index}`, {
				status,
				prompt_tokens: null,
				completion_tokens: null,
				cost: null,
			}),
		);
		const file = await spool("bifrost", pending);
		await sync(db);
		expect(messages(db)).toEqual([]);
		expect(request(db, "transition")).toBeNull();
		await fs.appendFile(file, `${JSON.stringify(gateway("transition"))}\n`);
		await sync(db);
		const canonical = messages(db)[0]!;
		expect(messages(db)).toHaveLength(1);
		expect(request(db, "transition")).toMatchObject({ status: "success", promoted_message_id: canonical.id });
		await fs.appendFile(file, `${JSON.stringify(gateway("transition"))}\n`);
		expect(await sync(db)).toMatchObject({ gateway: 0, promoted: 0 });
		expect(messages(db)).toEqual([canonical]);
		expect(db.query("SELECT COUNT(*) AS count FROM gateway_requests").get()).toEqual({ count: 1 });
	});

	it("retains finished failures with null, unknown and timeout statuses", async () => {
		const db = await database();
		await spool(
			"bifrost",
			[null, "unknown", "timeout"].map((status, index) => gateway(`finished-${index}`, { status })),
		);
		await sync(db);
		expect(messages(db)).toHaveLength(3);
		expect(db.query("SELECT COUNT(*) AS count FROM gateway_requests").get()).toEqual({ count: 3 });
	});

	it("demotes corrected usage when a previously ineligible authoritative row now matches", async () => {
		const db = await database();
		await spool("bifrost", [gateway("late-correction", { session_id: `omp:${UUID}` })]);
		await sync(db);
		const promotion = request(db, "late-correction")!.promoted_message_id;
		const authoritative = local(db, "late-corrected", {
			usage: {
				input: 200,
				output: 50,
				cacheRead: 20,
				cacheWrite: 10,
				totalTokens: 280,
				cost: { input: 0.1, output: 0.1, cacheRead: 0.025, cacheWrite: 0.025, total: 0.25 },
			},
		});
		await sync(db);
		expect(messages(db)).toHaveLength(2);
		await spool("bifrost", [
			gateway("late-correction", {
				session_id: `omp:${UUID}`,
				prompt_tokens: 230,
				completion_tokens: 50,
				total_tokens: 280,
				cache_read_tokens: 20,
				cache_write_tokens: 10,
				cost: 0.9,
			}),
		]);
		await sync(db);
		expect(messages(db)).toEqual([{ ...authoritative, provider: "coverage-provider" }]);
		expect(request(db, "late-correction")).toMatchObject({
			linked_message_id: authoritative.id,
			promoted_message_id: null,
			cost: 0.9,
		});
		expect(db.query("SELECT id FROM messages WHERE id = ?").get(promotion)).toBeNull();
	});

	it("releases stale links and reconsiders another promotion that can claim the freed row", async () => {
		const db = await database();
		const authoritative = local(db, "released");
		await spool("bifrost", [gateway("a-linked", { session_id: UUID }), gateway("b-promoted", { session_id: UUID })]);
		await sync(db);
		expect(request(db, "a-linked")!.linked_message_id).toBe(authoritative.id);
		expect(request(db, "b-promoted")!.promoted_message_id).not.toBeNull();
		await spool("bifrost", [
			gateway("a-linked", { session_id: UUID, prompt_tokens: 160, completion_tokens: 41, total_tokens: 201 }),
			gateway("b-promoted", { session_id: UUID }),
		]);
		expect(await sync(db)).toMatchObject({ gateway: 1 });
		expect(request(db, "a-linked")).toMatchObject({ linked_message_id: null });
		expect(request(db, "a-linked")!.promoted_message_id).not.toBeNull();
		expect(request(db, "b-promoted")).toMatchObject({
			linked_message_id: authoritative.id,
			promoted_message_id: null,
		});
		expect(messages(db)).toHaveLength(2);
	});

	it("distinguishes confirmed no-usage attempts from unknown spend and retains positive charges", async () => {
		const db = await database();
		await spool("agentsview", [agentsview("missing-cost", { cost: undefined }), agentsview("free", { cost: 0 })]);
		const unknown = gateway("unknown-cost", {
			prompt_tokens: null,
			completion_tokens: null,
			total_tokens: null,
			cache_read_tokens: null,
			cache_write_tokens: null,
			cost: null,
		});
		const free = gateway("free", {
			prompt_tokens: 0,
			completion_tokens: 0,
			total_tokens: 0,
			cache_read_tokens: 0,
			cache_write_tokens: 0,
			cost: 0,
		});
		await spool("bifrost", [unknown, free]);
		await sync(db);
		expect(messages(db).find(row => row.session_file === "agentsview:claude:missing-cost")).toMatchObject({
			cost_total: 0,
			cost_unpriced: 1,
			tokens_known: 1,
		});
		expect(messages(db).find(row => row.session_file === "agentsview:claude:free")).toMatchObject({
			cost_total: 0,
			cost_unpriced: 1,
		});
		expect(messages(db).find(row => row.session_file === "bifrost:unknown-cost")).toMatchObject({
			cost_total: 0,
			cost_unpriced: 1,
			tokens_known: 0,
			total_tokens: 0,
		});
		expect(messages(db).find(row => row.session_file === "bifrost:free")).toMatchObject({
			cost_total: 0,
			cost_unpriced: 0,
			cost_provenance: "no-usage",
			tokens_known: 1,
		});
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 4, totalCost: 0, unpricedRequests: 3 });
		await refreshRollups();
		expect(getOverallStats(null).unpricedRequests).toBe(3);
		await spool("agentsview", [agentsview("missing-cost", { cost: 0 }), agentsview("free", { cost: 0 })]);
		await spool("bifrost", [{ ...unknown, cost: 0.25 }, free]);
		await sync(db);
		expect(messages(db).filter(row => row.cost_unpriced === 0)).toHaveLength(2);
		expect(getOverallStats(null)).toMatchObject({ totalCost: 0.25, unpricedRequests: 2 });
	});

	for (const objectType of ["embedding", "rerank"]) {
		it(`normalizes and reprices total-only ${objectType} usage consistently`, async () => {
			const db = await database();
			await spool("bifrost", [
				gateway("total-only", {
					object_type: objectType,
					provider: "Voyage AI",
					model: "voyage-4-large",
					prompt_tokens: 0,
					completion_tokens: null,
					total_tokens: 400,
					cache_read_tokens: null,
					cache_write_tokens: null,
					cost: null,
				}),
			]);
			await sync(db);
			const normalized = messages(db)[0]!;
			expect(normalized).toMatchObject({
				input_tokens: 400,
				output_tokens: 0,
				total_tokens: 400,
				cache_read_tokens: 0,
				cache_write_tokens: 0,
				tokens_known: 1,
			});
			await repriceRequestCosts(db);
			expect(messages(db)[0]).toEqual(normalized);
		});
	}

	for (const [status, stopReason, expected] of [
		["error", "error", "error"],
		["aborted", null, "aborted"],
		["cancelled", null, "aborted"],
		["failed", null, "error"],
		["success", "error", "error"],
	] as const) {
		it(`classifies unreported empty ${status}/${stopReason} as no usage without losing failure`, async () => {
			const db = await database();
			await spool("bifrost", [
				gateway("failed-empty", {
					status,
					stop_reason: stopReason,
					prompt_tokens: null,
					completion_tokens: null,
					total_tokens: null,
					cache_read_tokens: null,
					cache_write_tokens: null,
					cost: null,
				}),
			]);
			await sync(db);
			expect(messages(db)[0]).toMatchObject({
				stop_reason: expected,
				cost_provenance: "no-usage",
				cost_unpriced: 0,
				cost_total: 0,
			});
			await repriceRequestCosts(db);
			expect(messages(db)[0]).toMatchObject({ stop_reason: expected, cost_provenance: "no-usage" });
		});
	}

	it("does not treat successful missing streams or unknown models as no usage", async () => {
		const db = await database();
		await spool(
			"bifrost",
			["gemini-3.5-flash-lite", "unknown"].map(model =>
				gateway(model, {
					provider: "Raycast",
					model,
					prompt_tokens: null,
					completion_tokens: null,
					total_tokens: null,
					cache_read_tokens: null,
					cache_write_tokens: null,
					cost: 0,
				}),
			),
		);
		await sync(db);
		for (const row of messages(db)) {
			expect(row).toMatchObject({ stop_reason: "stop", cost_unpriced: 1, cost_provenance: "unpriced" });
		}
		await repriceRequestCosts(db);
		expect(messages(db).every(row => row.cost_unpriced === 1)).toBe(true);
	});
});

describe("AgentsView snapshot ownership", () => {
	it("retracts removed rows and partitions only after publication while retaining other-file owners", async () => {
		const db = await database();
		const keep = agentsview("keep");
		const gone = agentsview("gone");
		const shared = agentsview("shared");
		await spool("agentsview", [keep, gone, shared]);
		await spool("agentsview", [shared, agentsview("other")], "20261026");
		const removedFile = await spool("agentsview", [agentsview("removed-partition")], "20261027");
		await publishSnapshot(["20261025.jsonl", "20261026.jsonl", "20261027.jsonl"]);
		await spool("bifrost", [gateway("gone", { session_id: gone.session_id })]);
		await sync(db);
		const sharedId = messages(db).find(row => row.session_file === "agentsview:claude:shared")!.id;
		const goneId = request(db, "gone")!.linked_message_id;
		expect(messages(db)).toHaveLength(5);
		await refreshRollups();
		await spool("agentsview", [keep]);
		await fs.unlink(removedFile);
		expect(await sync(db)).toMatchObject({ agentsview: 0, removed: 0 });
		expect(messages(db)).toHaveLength(5);
		await publishSnapshot(["20261025.jsonl", "20261026.jsonl"]);
		expect(await sync(db)).toMatchObject({ removed: 2, promoted: 1 });
		expect(
			messages(db)
				.filter(row => row.source === "agentsview")
				.map(row => row.session_file),
		).toEqual(["agentsview:claude:keep", "agentsview:claude:other", "agentsview:claude:shared"]);
		expect(messages(db).find(row => row.session_file === "agentsview:claude:shared")!.id).toBe(sharedId);
		expect(db.query("SELECT id FROM messages WHERE id = ?").get(goneId)).toBeNull();
		expect(request(db, "gone")).toMatchObject({ linked_message_id: null });
		expect(request(db, "gone")!.promoted_message_id).not.toBeNull();
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 4, totalCost: 1.25 });
		expect(db.query("SELECT path FROM source_snapshot_files WHERE path = ?").get(removedFile)).toBeNull();
		expect(db.query("SELECT path FROM source_file_offsets WHERE path = ?").get(removedFile)).toBeNull();
	});

	it("preserves partial replacement ownership across restart and still accepts incremental appends", async () => {
		let db = await database();
		const keep = agentsview("keep");
		const file = await spool("agentsview", [keep, agentsview("removed")]);
		await sync(db);
		const next = JSON.stringify(agentsview("next"));
		const split = Math.floor(next.length / 2);
		await Bun.write(`${file}.next`, `${JSON.stringify(keep)}\n${next.slice(0, split)}`);
		await fs.rename(`${file}.next`, file);
		await sync(db);
		expect(messages(db).map(row => row.session_file)).toEqual([
			"agentsview:claude:keep",
			"agentsview:claude:removed",
		]);
		closeDb();
		db = await database();
		await fs.appendFile(file, `${next.slice(split)}\n`);
		expect(await sync(db)).toMatchObject({ agentsview: 1, removed: 1 });
		expect(messages(db).map(row => row.session_file)).toEqual(["agentsview:claude:keep", "agentsview:claude:next"]);
		await fs.appendFile(file, `${JSON.stringify(agentsview("appended"))}\n`);
		await sync(db);
		expect(messages(db)).toHaveLength(3);
		expect(db.query("SELECT COUNT(*) AS count FROM source_file_memberships").get()).toEqual({ count: 3 });
	});

	it("ignores a matching-hash manifest with an incomplete final line until a complete generation arrives", async () => {
		const db = await database();
		const file = await spool("agentsview", [agentsview("old")]);
		await publishSnapshot(["20261025.jsonl"]);
		await sync(db);
		const original = messages(db);
		const content = `${JSON.stringify(agentsview("first"))}\n${JSON.stringify(agentsview("last"))}`;
		await Bun.write(`${file}.next`, content);
		await fs.rename(`${file}.next`, file);
		await publishSnapshot(["20261025.jsonl"]);
		expect(await sync(db)).toMatchObject({ agentsview: 0, removed: 0 });
		expect(messages(db)).toEqual(original);
		await fs.appendFile(file, "\n");
		await publishSnapshot(["20261025.jsonl"]);
		expect(await sync(db)).toMatchObject({ agentsview: 2, removed: 1 });
		expect(messages(db).map(row => row.session_file)).toEqual(["agentsview:claude:first", "agentsview:claude:last"]);
	});

	it("does not retract a missing optional root or guard, but commits a deliberately empty snapshot", async () => {
		const db = await database();
		const file = await spool("agentsview", [agentsview("retained")]);
		const guard = await publishSnapshot(["20261025.jsonl"]);
		await sync(db);
		const original = messages(db);
		const directory = path.dirname(file);
		await fs.rename(directory, `${directory}.offline`);
		expect(await sync(db)).toMatchObject({ removed: 0 });
		expect(messages(db)).toEqual(original);
		await fs.rename(`${directory}.offline`, directory);
		await fs.unlink(file);
		await fs.unlink(guard);
		expect(await sync(db)).toMatchObject({ removed: 0 });
		expect(messages(db)).toEqual(original);
		await publishSnapshot([]);
		expect(await sync(db)).toMatchObject({ removed: 1 });
		expect(messages(db)).toEqual([]);
	});

	it("removes unguarded deleted partitions but not usage still owned by another spool root", async () => {
		const db = await database();
		const row = agentsview("shared-root");
		const file = await spool("agentsview", [row]);
		await sync(db);
		const otherRoot = `${root()}-other`;
		await fs.mkdir(path.join(otherRoot, "agentsview"), { recursive: true });
		await Bun.write(path.join(otherRoot, "agentsview", "20261025.jsonl"), `${JSON.stringify(row)}\n`);
		await syncExternalSources(db, { directory: otherRoot, now: NOW });
		const original = messages(db);
		await fs.unlink(file);
		expect(await sync(db)).toMatchObject({ removed: 0 });
		expect(messages(db)).toEqual(original);
		await fs.unlink(path.join(otherRoot, "agentsview", "20261025.jsonl"));
		expect(await syncExternalSources(db, { directory: otherRoot, now: NOW })).toMatchObject({ removed: 1 });
		expect(messages(db)).toEqual([]);
	});

	it("keeps cursors, generations, membership, freshness and canonical identities stable when unchanged", async () => {
		const db = await database();
		await spool("agentsview", [agentsview("stable")]);
		await publishSnapshot(["20261025.jsonl"]);
		await spool("bifrost", [gateway("stable")]);
		await sync(db);
		const stored = () => ({
			messages: messages(db),
			offsets: db.query("SELECT * FROM source_file_offsets ORDER BY path").all(),
			files: db.query("SELECT * FROM source_snapshot_files ORDER BY path").all(),
			members: db.query("SELECT * FROM source_file_memberships ORDER BY path, session_file, entry_id").all(),
			roots: db.query("SELECT * FROM source_snapshot_roots ORDER BY directory").all(),
			ingests: db.query("SELECT * FROM source_ingests ORDER BY source").all(),
			requests: db.query("SELECT * FROM gateway_requests ORDER BY source_id").all(),
		});
		const original = stored();
		expect(await sync(db, NOW + 1000)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
		expect(stored()).toEqual(original);
	});
});

describe("source discovery and narrow unscoped model matching", () => {
	it("discovers offset-only sessions and directly inserted messages with the covering index", async () => {
		const db = await database();
		const directory = path.join(root(), "local");
		await fs.mkdir(directory, { recursive: true });
		const offsetFile = path.join(directory, "offset-only.jsonl");
		await Bun.write(offsetFile, `${JSON.stringify({ type: "session", id: UUID })}\n`);
		db.query("INSERT INTO file_offsets (session_file, offset, last_modified) VALUES (?, 0, 0)").run(offsetFile);
		await sync(db);
		expect(db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(offsetFile)).toEqual({
			session_id: UUID,
		});
		const direct = local(db, "direct", {}, false);
		await Bun.write(direct.session_file, `${JSON.stringify({ type: "session", id: "direct-header-uuid" })}\n`);
		await sync(db);
		expect(
			db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(direct.session_file),
		).toEqual({ session_id: "direct-header-uuid" });
		expect(
			db
				.query<{ name: string }, []>("PRAGMA index_info(idx_messages_source_session_file)")
				.all()
				.map(column => column.name),
		).toEqual(["source", "session_file"]);
	});

	for (const [qualified, wire, api, provider] of [
		["factory/gpt-6-luna", "gpt-6-luna", "openai-completions", "coverage-provider"],
		["openai/gpt-5.6-luna", "gpt-5.6-luna", "openai-completions", "coverage-provider"],
		["Drex/drex-latest", "drex-latest", "typesafe", "Drex"],
		["factory-droid/meta-llama/Llama", "meta-llama/Llama", "openai-completions", "coverage-provider"],
		["anthropic/model", "model", "openai-completions", "coverage-provider"],
		["Classifier/model", "model", "openai-completions", "coverage-provider"],
		["ExperientalLabs/model", "model", "openai-completions", "coverage-provider"],
		["typesafe/model", "model", "openai-completions", "coverage-provider"],
		["gemini/model", "model", "openai-completions", "coverage-provider"],
		["team-gateway/model", "model", "openai-completions", "coverage-provider"],
		["bifrost/model", "model", "openai-completions", "coverage-provider"],
		["actual-vendor/nested/model", "actual-vendor/nested/model", "openai-completions", "coverage-provider"],
	] as const) {
		it(`links the known transport/provider route for ${qualified}`, async () => {
			const db = await database();
			const authoritative = local(db, "qualified", { model: qualified, api });
			await spool("bifrost", [gateway("qualified", { session_id: null, model: wire, provider })]);
			await sync(db);
			expect(request(db, "qualified")).toMatchObject({
				linked_message_id: authoritative.id,
				promoted_message_id: null,
			});
			expect(messages(db)).toEqual([
				authoritative.provider === "unknown" ? { ...authoritative, provider } : authoritative,
			]);
		});
	}

	for (const [qualified, wire] of [
		["unrelated/model", "model"],
		["factory/meta-llama/Llama", "Llama"],
		["bifrost/factory/model", "model"],
		["factory/Model", "model"],
		["meta-llama/Llama", "Llama"],
	] as const) {
		it(`does not collapse the actual identity ${qualified} into ${wire}`, async () => {
			const db = await database();
			local(db, "different-model", { model: qualified });
			await spool("bifrost", [gateway("different-model", { session_id: null, model: wire })]);
			await sync(db);
			expect(request(db, "different-model")!.linked_message_id).toBeNull();
			expect(messages(db)).toHaveLength(2);
		});
	}

	it("preserves exact tokens, the time window and one-to-one nearest ordering for qualified matches", async () => {
		const db = await database();
		const farther = local(db, "farther", { model: "factory/gpt-6-luna", timestamp: BASE - 1000 });
		const nearest = local(db, "nearest", { model: "factory/gpt-6-luna", timestamp: BASE + 1 });
		await spool("bifrost", [
			gateway("a-nearest", { session_id: null, model: "gpt-6-luna" }),
			gateway("b-farther", { session_id: null, model: "gpt-6-luna" }),
			gateway("c-different-count", { session_id: null, model: "gpt-6-luna", prompt_tokens: 100 }),
			gateway("d-outside-window", { session_id: null, model: "gpt-6-luna", timestamp: BASE + 16 * 60_000 }),
		]);
		await sync(db);
		expect(request(db, "a-nearest")!.linked_message_id).toBe(nearest.id);
		expect(request(db, "b-farther")!.linked_message_id).toBe(farther.id);
		expect(request(db, "c-different-count")!.linked_message_id).toBeNull();
		expect(request(db, "d-outside-window")!.linked_message_id).toBeNull();
	});

	it("does not impose model equality on scoped matches", async () => {
		const db = await database();
		const authoritative = local(db, "scoped", { model: "unrelated/local-model" });
		await spool("bifrost", [gateway("scoped", { session_id: UUID, model: "different-upstream-model" })]);
		await sync(db);
		expect(request(db, "scoped")!.linked_message_id).toBe(authoritative.id);
	});
});

describe("external source correction migration", () => {
	it("retains pre-membership usage on absence and adopts only a complete replacement snapshot", async () => {
		const db = await database();
		const keep = agentsview("legacy-keep");
		const file = await spool("agentsview", [keep, agentsview("legacy-retracted")]);
		await sync(db);
		const keepId = messages(db).find(row => row.session_file === "agentsview:claude:legacy-keep")!.id;
		db.run("DELETE FROM source_file_memberships");
		db.run("DELETE FROM source_snapshot_files");
		db.run("DELETE FROM source_snapshot_roots");
		db.query("DELETE FROM meta WHERE key = ?").run("external_source_corrections_v1");
		const transcript = path.join(root(), "offset-only.jsonl");
		await Bun.write(transcript, `${JSON.stringify({ type: "session", id: UUID })}\n`);
		db.query("INSERT INTO file_offsets (session_file, offset, last_modified) VALUES (?, 0, 0)").run(transcript);
		ensureSourceSchema(db);
		expect(db.query("SELECT path FROM source_file_offsets").all()).toEqual([]);
		expect(db.query("SELECT session_file FROM file_offsets WHERE session_file = ?").get(transcript)).toEqual({
			session_file: transcript,
		});
		const directory = path.dirname(file);
		await fs.rename(directory, `${directory}.offline`);
		await sync(db);
		expect(messages(db)).toHaveLength(2);
		await fs.mkdir(directory);
		await sync(db);
		expect(messages(db)).toHaveLength(2);
		await fs.rmdir(directory);
		await fs.rename(`${directory}.offline`, directory);
		await spool("agentsview", [keep]);
		expect(await sync(db)).toMatchObject({ removed: 1 });
		expect(messages(db)).toHaveLength(1);
		expect(messages(db)[0]!.id).toBe(keepId);
		const cursors = db.query("SELECT * FROM source_file_offsets").all();
		ensureSourceSchema(db);
		expect(db.query("SELECT * FROM source_file_offsets").all()).toEqual(cursors);
	});

	it("removes previously promoted processing rows during the one-time external replay", async () => {
		const db = await database();
		await spool("bifrost", [gateway("legacy-processing")]);
		await sync(db);
		expect(messages(db)).toHaveLength(1);
		db.query("UPDATE gateway_requests SET status = 'processing' WHERE source_id = ?").run("legacy-processing");
		await spool("bifrost", [gateway("legacy-processing", { status: "processing" })]);
		db.query("DELETE FROM meta WHERE key = ?").run("external_source_corrections_v1");
		ensureSourceSchema(db);
		expect(await sync(db)).toMatchObject({ removed: 1 });
		expect(messages(db)).toEqual([]);
		expect(request(db, "legacy-processing")).toBeNull();
	});
});

describe("guarded in-place snapshot replacement", () => {
	it("replays corrected prefix rows even when growth leaves the old byte checkpoint unchanged", async () => {
		const db = await database();
		// Keep the corrected cost before a long, unchanged metadata field.
		const { cost, ...metadata } = agentsview("in-place");
		const first = { cost, ...metadata, project: `/work/${"x".repeat(2000)}` };
		const file = await spool("agentsview", [first]);
		await publishSnapshot(["20261025.jsonl"]);
		await sync(db);
		const originalId = messages(db)[0]!.id;
		const handle = await fs.open(file, "r+");
		try {
			await handle.writeFile(
				`${JSON.stringify({ ...first, cost: 0.75 })}\n${JSON.stringify(agentsview("appended"))}\n`,
			);
		} finally {
			await handle.close();
		}
		await publishSnapshot(["20261025.jsonl"]);
		await sync(db);
		expect(messages(db)).toHaveLength(2);
		expect(messages(db).find(row => row.session_file === "agentsview:claude:in-place")).toMatchObject({
			id: originalId,
			cost_total: 0.75,
			cost_unpriced: 0,
		});
		expect(getOverallStats(null).totalCost).toBe(1);
	});
});

describe("legacy multi-root snapshot ownership", () => {
	it("does not remove unowned legacy usage while another recorded optional root is absent", async () => {
		const db = await database();
		await spool("agentsview", [agentsview("first-keep"), agentsview("first-retracted")]);
		await sync(db);
		const otherRoot = `${root()}-legacy`;
		const otherDirectory = path.join(otherRoot, "agentsview");
		await fs.mkdir(otherDirectory, { recursive: true });
		await Bun.write(path.join(otherDirectory, "20261025.jsonl"), `${JSON.stringify(agentsview("other-keep"))}\n`);
		await syncExternalSources(db, { directory: otherRoot, now: NOW });
		db.run("DELETE FROM source_file_memberships");
		db.run("DELETE FROM source_snapshot_files");
		db.run("DELETE FROM source_snapshot_roots");
		db.query("DELETE FROM meta WHERE key = ?").run("external_source_corrections_v1");
		ensureSourceSchema(db);
		await fs.rename(otherDirectory, `${otherDirectory}.offline`);
		await spool("agentsview", [agentsview("first-keep")]);
		await sync(db);
		expect(messages(db)).toHaveLength(3);
		await fs.rename(`${otherDirectory}.offline`, otherDirectory);
		expect(await syncExternalSources(db, { directory: otherRoot, now: NOW })).toMatchObject({ removed: 1 });
		expect(messages(db).map(row => row.session_file)).toEqual([
			"agentsview:claude:first-keep",
			"agentsview:claude:other-keep",
		]);
	});
});

describe("snapshot hash publication guard", () => {
	it("ignores same-size corrections until the final matching manifest is published", async () => {
		const db = await database();
		await spool("agentsview", [agentsview("hash-guard", { cost: 0.25 })]);
		await publishSnapshot(["20261025.jsonl"]);
		await sync(db);
		const original = messages(db);
		const cursors = db.query("SELECT * FROM source_file_offsets").all();
		await spool("agentsview", [agentsview("hash-guard", { cost: 0.75 })]);
		expect(await sync(db)).toMatchObject({ agentsview: 0, removed: 0 });
		expect(messages(db)).toEqual(original);
		expect(db.query("SELECT * FROM source_file_offsets").all()).toEqual(cursors);
		await publishSnapshot(["20261025.jsonl"]);
		expect(await sync(db)).toMatchObject({ agentsview: 1, removed: 0 });
		expect(messages(db)[0]).toMatchObject({ id: original[0]!.id, cost_total: 0.75 });
	});
});
