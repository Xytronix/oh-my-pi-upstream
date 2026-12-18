import type { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "../src/aggregator";
import {
	applySessionParseResults,
	getFileOffset,
	initDb,
	insertMessageStats,
	repriceRequestCosts,
	setFileOffset,
} from "../src/db";
import { StatsLive } from "../src/live";
import { extractFolderFromPath, parseSessionFile } from "../src/parser";
import { withSourceFilter } from "../src/sources/filter";
import { syncExternalSources } from "../src/sources/ingest";
import { getJournaledGatewayPolicy, hostGatewayClients } from "../src/sources/journaled";
import { getGatewayStats } from "../src/sources/queries";
import { canonicalHost, ensureSourceSchema, registerLocalSession, sourceSessionWinner } from "../src/sources/schema";
import type { LiveStatus } from "../src/shared-types";
import type { MessageStatsInput } from "../src/types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";
import { hostname } from "node:os";

const isolation = installStatsTestIsolation("@pi-stats-session-ledger-");
const BASE = Date.parse("2026-10-26T12:00:00Z");
const NOW = BASE + 3_600_000;
const ID = "83ae8ef3-cd54-4c6b-8faf-10f8404f9321";
const PARENT = "5db727e5-52e5-4763-a8f8-7bb708785e80";

type Row = Record<string, unknown>;
function sources(): string {
	const temporary = isolation.current();
	if (!temporary) throw new Error("Missing stats test isolation");
	return temporary.join("stats-sources");
}

async function publish(relative: string, rows: Row[], guarded = true): Promise<string> {
	const directory = path.join(sources(), relative);
	await fs.mkdir(directory, { recursive: true });
	const name = relative.startsWith("hosts/") || relative === "supervisor" ? "ledger.jsonl" : "20261026.jsonl";
	const body = rows.length ? `${rows.map(row => JSON.stringify(row)).join("\n")}\n` : "";
	const file = path.join(directory, name);
	await Bun.write(file, body);
	if (guarded) {
		const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
		await Bun.write(
			path.join(directory, ".snapshot.json"),
			JSON.stringify({ version: 1, files: [{ name, size: Buffer.byteLength(body), sha256 }] }),
		);
	}
	return file;
}

function session(host = "farm", over: Row = {}): Row {
	return {
		schema_version: 1,
		kind: "session",
		session_id: ID,
		host,
		agent: "Worker",
		parent_session_id: PARENT,
		cwd: "/work/repo",
		git_root: "/work/repo",
		git_remote: "git@github.com:owner/repo.git",
		started_at: BASE - 1000,
		ended_at: BASE + 1000,
		...over,
	};
}
function supervisor(over: Row = {}): Row {
	return {
		schema_version: 1,
		kind: "session",
		session_id: ID,
		host: "mac",
		agent: "omp",
		parent_session_id: PARENT,
		title: "Supervisor title",
		cwd: "/recorded/supervisor-project",
		started_at: BASE - 1000,
		ended_at: BASE + 1000,
		metadata: {
			supervisor_only: true,
			supervisor_job_id: "sub_fixture",
			supervisor_job_ids: ["sub_fixture"],
			supervisor_machine: "mac",
			supervisor_status: "completed",
			root_session_id: PARENT,
			transcript_fidelity: "supervisor-metadata",
		},
		...over,
	};
}
function usage(host = "farm", over: Row = {}): Row {
	return {
		schema_version: 1,
		kind: "message",
		session_id: ID,
		host,
		entry_id: "usage",
		timestamp: BASE,
		provider: "fixture-provider",
		model: "fixture-model",
		api: "openai-responses",
		input_tokens: 10,
		output_tokens: 5,
		cache_read_tokens: 2,
		cache_write_tokens: 0,
		total_tokens: 17,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0, total: 0.35 },
		stop_reason: "stop",
		...over,
	};
}
function av(over: Row = {}): Row {
	return {
		session_id: `omp:${ID}`,
		ordinal: 1,
		agent: "omp",
		machine: "Mac",
		project: "/work/repo",
		timestamp: BASE,
		provider: "fixture-provider",
		model: "fixture-model",
		input_tokens: 999,
		output_tokens: 5,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
		cost: 3,
		...over,
	};
}
function wire(sourceId: string, over: Row = {}): Row {
	return {
		source_id: sourceId,
		timestamp: BASE + 50,
		object_type: "chat_completion",
		provider: "fixture-provider",
		model: "fixture-model",
		virtual_key_name: "fixture-client",
		session_id: ID,
		prompt_tokens: 12,
		completion_tokens: 5,
		total_tokens: 17,
		cache_read_tokens: 2,
		cache_write_tokens: 0,
		cost: 2,
		status: "success",
		...over,
	};
}
function local(file: string, over: Partial<MessageStatsInput> = {}): MessageStatsInput {
	return {
		sessionFile: file,
		entryId: "usage",
		folder: "/work/repo",
		provider: "fixture-provider",
		model: "fixture-model",
		api: "openai-responses",
		timestamp: BASE,
		duration: null,
		ttft: null,
		stopReason: "stop",
		errorMessage: null,
		agentType: "main",
		usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17, cost: { total: 0.35 } },
		...over,
	};
}
function sync(db: Database) {
	return syncExternalSources(db, { directory: sources(), now: NOW, graceMs: 0 });
}

async function header(file: string, over: Row = {}): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(
		file,
		[
			{ type: "title", title: "Bounded local session" },
			{
				type: "session",
				version: 3,
				id: ID,
				timestamp: new Date(BASE).toISOString(),
				cwd: "/work/repo",
				parentSession: PARENT,
				...over,
			},
		]
			.map(row => JSON.stringify(row))
			.join("\n") + "\n",
	);
	const parsed = await parseSessionFile(file);
	setFileOffset(file, parsed.newOffset, parsed.parserState!.mtimeMs, parsed.parserState);
}

describe("host session ledger ingestion", () => {
	it("registers header-only local sessions and never guesses lossy folder identities", async () => {
		const db = await initDb();
		const file = path.join(getSessionsDir(), "-a-project-with-hyphens", "renamed.jsonl");
		await header(file, { gitRoot: "/work/repo", gitRemote: "git@github.com:owner/repo.git" });
		await sync(db);
		expect(
			db
				.query(
					"SELECT session_id, host, origin, title, cwd, parent_session_id, project_id FROM source_sessions WHERE session_file = ?",
				)
				.get(file),
		).toEqual({
			session_id: ID,
			host: canonicalHost(hostname()),
			origin: "transcript",
			title: "Bounded local session",
			cwd: "/work/repo",
			parent_session_id: PARENT,
			project_id: "git:github.com/owner/repo",
		});
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
		expect(extractFolderFromPath(file)).toBe("-a-project-with-hyphens");
	});

	it("ingests metadata, numeric/object costs and tool errors without payloads", async () => {
		const db = await initDb();
		await publish("hosts/farm", [
			session("farm", { title: "x".repeat(400), metadata: { compaction_count: 2, content: "secret" } }),
			// The exporter's bounded error class lands in error_message, capped again on ingest.
			usage("farm", { stop_reason: "error", error_class: `402 monthly limit reached ${"x".repeat(300)}` }),
			{
				schema_version: 1,
				kind: "tool",
				session_id: ID,
				host: "farm",
				entry_id: "usage",
				tool_call_id: "tool-1",
				tool: "read",
				timestamp: BASE + 1,
				is_error: true,
				duration_ms: 123,
				arguments: { secret: "never retained" },
			},
		]);
		await sync(db);
		expect(
			db
				.query(
					"SELECT source, origin, host, agent, agent_name, project_id, length(title) AS n FROM source_sessions WHERE origin = 'ledger'",
				)
				.get(),
		).toEqual({
			source: "omp",
			origin: "ledger",
			host: "farm",
			agent: "omp",
			agent_name: "Worker",
			project_id: "git:github.com/owner/repo",
			n: 200,
		});
		expect(
			db.query("SELECT source, cost_total, input_tokens, stop_reason, error_message FROM messages").get(),
		).toEqual({
			source: "omp",
			cost_total: 0.35,
			input_tokens: 10,
			stop_reason: "error",
			error_message: `402 monthly limit reached ${"x".repeat(300)}`.slice(0, 160),
		});
		// The ledger carries no tool result size; null is unknown, 0 would claim an empty result.
		expect(db.query("SELECT tool_name, is_error, duration_ms, result_chars FROM tool_calls").get()).toEqual({
			tool_name: "read",
			is_error: 1,
			duration_ms: 123,
			result_chars: null,
		});
		const rows = db.query<{ row_json: string }, []>("SELECT row_json FROM source_external_records").all();
		expect(rows.every(row => !row.row_json.includes("secret") && !row.row_json.includes("arguments"))).toBe(true);
		await publish("hosts/farm", [session(), usage("farm", { cost: 0.75 })]);
		await sync(db);
		expect(db.query("SELECT cost_total FROM messages").get()).toEqual({ cost_total: 0.75 });
		expect(db.query("SELECT COUNT(*) AS n FROM tool_calls").get()).toEqual({ n: 0 });
	});

	for (const ledgerFirst of [true, false]) {
		it(`enforces transcript > ledger > AV with ${ledgerFirst ? "ledger" : "AV"} arriving first`, async () => {
			const db = await initDb();
			if (ledgerFirst) await publish("hosts/mac", [session("mac"), usage("mac")]);
			else await publish("agentsview", [av()]);
			await sync(db);
			if (ledgerFirst) await publish("agentsview", [av({ title: "AV title enrichment" })]);
			else await publish("hosts/mac", [session("mac"), usage("mac")]);
			await sync(db);
			expect(db.query("SELECT source, session_file, input_tokens FROM messages").all()).toEqual([
				{ source: "omp", session_file: `ledger:mac:${ID}`, input_tokens: 10 },
			]);
			const file = path.join(getSessionsDir(), "-real-project", `${ID}.jsonl`);
			await header(file);
			insertMessageStats([local(file)]);
			await sync(db);
			expect(db.query("SELECT source, session_file, input_tokens FROM messages").all()).toEqual([
				{ source: "omp", session_file: file, input_tokens: 10 },
			]);
			await sync(db);
			expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
		});
	}

	it("restores consumed AV usage after a complete ledger retraction, not a missing guard", async () => {
		const db = await initDb();
		await publish("agentsview", [av()]);
		await publish("hosts/mac", [session("mac"), usage("mac")]);
		await sync(db);
		const directory = path.join(sources(), "hosts/mac");
		await fs.unlink(path.join(directory, ".snapshot.json"));
		await Bun.write(path.join(directory, "ledger.jsonl"), "");
		await sync(db);
		expect(db.query("SELECT input_tokens FROM messages").get()).toEqual({ input_tokens: 10 });
		await publish("hosts/mac", []);
		await sync(db);
		expect(db.query("SELECT source, input_tokens FROM messages").all()).toEqual([
			{ source: "agentsview", input_tokens: 999 },
		]);
		expect(db.query("SELECT COUNT(*) AS n FROM source_sessions WHERE origin = 'ledger'").get()).toEqual({ n: 0 });
	});

	it("retains the committed ledger if the guarded publication has a wrong hash", async () => {
		const db = await initDb();
		const file = await publish("hosts/business", [session("business"), usage("business")]);
		await sync(db);
		await Bun.write(file, `${JSON.stringify(session("business"))}\n`);
		await sync(db);
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
		await publish("hosts/business", [session("business")]);
		await sync(db);
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM source_sessions WHERE origin = 'ledger'").get()).toEqual({ n: 1 });
	});

	it("does not discard distinct authoritative entries under relocated transcript aliases", async () => {
		const db = await initDb();
		for (const [index, prefix] of ["old", "new"].entries()) {
			const file = `/${prefix}/sessions/${ID}.jsonl`;
			registerLocalSession(db, file, ID);
			insertMessageStats([local(file, { entryId: `unique-${index}`, timestamp: BASE + index })]);
		}
		await publish("hosts/farm", [session(), usage()]);
		await sync(db);
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 2 });
	});

	it("imports zero-message AV sessions and only bounded allowlisted metadata", async () => {
		const db = await initDb();
		await publish("agentsview", [
			{
				schema_version: 1,
				kind: "session",
				session_id: `omp:${ID}`,
				agent: "omp",
				machine: "Mac",
				parent_session_id: PARENT,
				title: "z".repeat(300),
				cwd: "/Users/test/repo",
				git_remote: "https://github.com/owner/repo.git",
				started_at: BASE,
				ended_at: BASE + 1000,
				metadata: { tool_retry_count: 3, labels: ["review"], content: "private" },
			},
		]);
		await sync(db);
		expect(
			db.query("SELECT source, origin, host, parent_session_id, length(title) AS n FROM source_sessions").get(),
		).toEqual({ source: "agentsview", origin: "agentsview", host: "mac", parent_session_id: PARENT, n: 200 });
		const row = db.query<{ metadata_json: string }, []>("SELECT metadata_json FROM source_sessions").get()!;
		expect(JSON.parse(row.metadata_json)).toMatchObject({ tool_retry_count: 3, labels: ["review"] });
		expect(row.metadata_json).not.toContain("private");
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
	});
});

describe("explicit gateway correlation", () => {
	it("lets the result id beat conflicting tokens, scope and time and never adds retry observations", async () => {
		const db = await initDb();
		const file = "/local/correlated.jsonl";
		registerLocalSession(db, file, ID);
		insertMessageStats([
			local(file, { gatewayRequestId: "final", gatewayRequestIds: ["failed", "final", "failed"] }),
			local("/local/distractor.jsonl", { entryId: "distractor", timestamp: BASE + 50 }),
		]);
		await publish(
			"bifrost",
			[
				wire("failed", { status: "error" }),
				wire("final", {
					timestamp: BASE + 60 * 60_000,
					session_id: "wrong-scope",
					prompt_tokens: 400,
					completion_tokens: 20,
					total_tokens: 420,
				}),
			],
			false,
		);
		await sync(db);
		const canonical = db.query<{ id: number }, []>("SELECT id FROM messages WHERE entry_id = 'usage'").get()!;
		expect(
			db
				.query(
					"SELECT linked_message_id, retry_message_id, accounting_status FROM gateway_requests WHERE source_id = 'final'",
				)
				.get(),
		).toEqual({ linked_message_id: canonical.id, retry_message_id: null, accounting_status: "linked" });
		expect(
			db
				.query(
					"SELECT linked_message_id, retry_message_id, accounting_status FROM gateway_requests WHERE source_id = 'failed'",
				)
				.get(),
		).toEqual({ linked_message_id: null, retry_message_id: canonical.id, accounting_status: "retry" });
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE source = 'gateway'").get()).toEqual({ n: 0 });
		expect(
			db.query("SELECT input_tokens, cost_total, gateway_request_ids FROM messages WHERE id = ?").get(canonical.id),
		).toEqual({ input_tokens: 10, cost_total: 0.35, gateway_request_ids: '["failed","final"]' });
		const gateway = await withSourceFilter(["omp"], () => getGatewayStats());
		expect(gateway.totals).toMatchObject({
			totalRequests: 2,
			linkedRequests: 1,
			retryRequests: 1,
			gatewayOnlyRequests: 0,
			pendingRequests: 0,
			unjournaledRequests: 0,
			retryCost: 2,
		});
		await sync(db);
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 2 });
	});

	it("recovers wire usage for a zero-usage exact owner without native or timing heuristics", async () => {
		const db = await initDb();
		const file = "/local/zero.jsonl";
		registerLocalSession(db, file, ID);
		insertMessageStats([
			local(file, {
				gatewayRequestId: "zero-result",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			}),
		]);
		await publish("bifrost", [wire("zero-result", { timestamp: BASE + 100 * 60_000, session_id: null })], false);
		await sync(db);
		expect(
			db.query("SELECT input_tokens, output_tokens, tokens_from_gateway, cost_total FROM messages").get(),
		).toEqual({ input_tokens: 10, output_tokens: 5, tokens_from_gateway: 1, cost_total: 2 });
		await repriceRequestCosts(db);
		await sync(db);
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
	});

	it("keeps metadata-only gateway sessions and opaque raw project identities", async () => {
		const db = await initDb();
		const hash = "a".repeat(40);
		await publish(
			"bifrost",
			[
				wire("metadata", {
					prompt_tokens: 0,
					completion_tokens: 0,
					total_tokens: 0,
					cache_read_tokens: 0,
					cost: 0,
					metadata: {
						host: "business",
						"parent-session": PARENT,
						project: hash,
						agent: "Agent%2FName",
						purpose: "compaction",
						content: "private",
					},
				}),
			],
			false,
		);
		await sync(db);
		expect(
			db.query("SELECT host, raw_host, project, parent_session_id, agent_name, purpose FROM gateway_requests").get(),
		).toEqual({
			host: "business",
			raw_host: "business",
			project: hash,
			parent_session_id: PARENT,
			agent_name: "Agent%2FName",
			purpose: "compaction",
		});
		expect(
			db
				.query(
					"SELECT session_id, origin, host, project_id, project_name, cwd FROM source_sessions WHERE origin = 'gateway'",
				)
				.get(),
		).toEqual({
			session_id: ID,
			origin: "gateway",
			host: "business",
			project_id: `inference:${hash}`,
			project_name: null,
			cwd: null,
		});
	});

	for (const host of ["farm", "business", "windows", "mac"]) {
		it(`activates the verified ${host} journal client from an empty session ledger`, async () => {
			const db = await initDb();
			await publish(`hosts/${host}`, [session(host)]);
			await publish(
				"bifrost",
				[
					wire("missing-journal", { session_id: null, virtual_key_name: hostGatewayClients()[host] }),
					wire("unrelated-client", { session_id: null, virtual_key_name: "unmapped-client" }),
				],
				false,
			);
			await sync(db);
			expect(getJournaledGatewayPolicy(db, { now: NOW }).clients.has(hostGatewayClients()[host]!)).toBe(true);
			expect(
				db.query("SELECT accounting_status FROM gateway_requests WHERE source_id = 'missing-journal'").get(),
			).toEqual({ accounting_status: "unjournaled" });
			expect(
				db.query("SELECT accounting_status FROM gateway_requests WHERE source_id = 'unrelated-client'").get(),
			).toEqual({ accounting_status: "gateway" });
			expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
		});
	}

	it("correlates assistant and journal IDs once when compaction details repeat billed usage", async () => {
		const db = await initDb();
		const file = path.join(getSessionsDir(), "-parser", `${ID}.jsonl`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		const counters = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };
		const compactionUsage = { ...counters, cost: { total: 0.17 } };
		await Bun.write(
			file,
			[
				{ type: "session", id: ID, cwd: "/actual/project-with-hyphen" },
				{
					type: "message",
					id: "assistant",
					timestamp: new Date(BASE).toISOString(),
					message: {
						role: "assistant",
						provider: "fixture-provider",
						model: "fixture-model",
						api: "openai-responses",
						usage: counters,
						gatewayRequestId: "answer",
						gatewayRequestIds: ["retry", "answer"],
					},
				},
				{
					type: "model_usage",
					id: "native",
					timestamp: new Date(BASE).toISOString(),
					purpose: "judge",
					role: "judge",
					provider: "drex",
					model: "drex-v1.5",
					api: "typesafe",
					usage: counters,
					stopReason: "stop",
					gatewayRequestId: "native-answer",
					gatewayRequestIds: ["native-retry", "native-answer"],
				},
				{
					type: "model_usage",
					id: "compaction-usage",
					timestamp: new Date(BASE).toISOString(),
					purpose: "compaction",
					role: "smol",
					provider: "fixture-provider",
					model: "fixture-model",
					api: "openai-responses",
					usage: compactionUsage,
					stopReason: "stop",
					gatewayRequestId: "compaction-answer",
					gatewayRequestIds: ["compaction-retry", "compaction-answer"],
				},
				{
					type: "compaction",
					id: "compaction",
					timestamp: new Date(BASE).toISOString(),
					summary: "PRIVATE-COMPACTION-SUMMARY",
					firstKeptEntryId: "assistant",
					tokensBefore: 12_000,
					tokensAfter: 1_200,
					details: {
						gatewayRequestId: "compaction-answer",
						gatewayRequestIds: ["compaction-retry", "compaction-answer"],
					},
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
		const parsed = await parseSessionFile(file);
		expect(parsed.stats.map(row => [row.folder, row.gatewayRequestId, row.gatewayRequestIds])).toEqual([
			["/actual/project-with-hyphen", "answer", ["retry", "answer"]],
			["/actual/project-with-hyphen", "native-answer", ["native-retry", "native-answer"]],
			["/actual/project-with-hyphen", "compaction-answer", ["compaction-retry", "compaction-answer"]],
		]);
		expect(parsed.stats.filter(row => row.isModelUsage).map(row => row.entryId)).toEqual([
			"native",
			"compaction-usage",
		]);
		expect(JSON.stringify(parsed.stats)).not.toContain("PRIVATE-COMPACTION-SUMMARY");
		applySessionParseResults([{ sessionFile: file, result: parsed }]);
		await publish(
			"bifrost",
			[
				wire("compaction-retry", { status: "error", metadata: { purpose: "compaction" } }),
				wire("compaction-answer", { metadata: { purpose: "compaction" } }),
			],
			false,
		);
		await sync(db);
		const canonical = db
			.query<{ id: number }, []>("SELECT id FROM messages WHERE entry_id = 'compaction-usage'")
			.get()!;
		expect(
			db
				.query(
					"SELECT source_id, linked_message_id, retry_message_id, accounting_status FROM gateway_requests ORDER BY source_id",
				)
				.all(),
		).toEqual([
			{
				source_id: "compaction-answer",
				linked_message_id: canonical.id,
				retry_message_id: null,
				accounting_status: "linked",
			},
			{
				source_id: "compaction-retry",
				linked_message_id: null,
				retry_message_id: canonical.id,
				accounting_status: "retry",
			},
		]);
		expect(
			db
				.query(
					"SELECT is_model_usage, gateway_request_id, gateway_request_ids, cost_total FROM messages WHERE id = ?",
				)
				.get(canonical.id),
		).toEqual({
			is_model_usage: 1,
			gateway_request_id: "compaction-answer",
			gateway_request_ids: '["compaction-retry","compaction-answer"]',
			cost_total: 0.17,
		});
		expect(
			db
				.query(
					"SELECT COUNT(*) AS n, SUM(input_tokens) AS input_tokens, SUM(total_tokens) AS total_tokens FROM messages",
				)
				.get(),
		).toEqual({ n: 3, input_tokens: 30, total_tokens: 45 });
	});
});

describe("session evidence and incremental metadata", () => {
	it("hard-gates legacy matching while explicit primary or retry ids are not yet published", async () => {
		const db = await initDb();
		registerLocalSession(db, "/local/explicit-primary.jsonl", ID);
		registerLocalSession(db, "/local/explicit-attempts.jsonl", PARENT);
		insertMessageStats([
			local("/local/explicit-primary.jsonl", { entryId: "primary", gatewayRequestId: "not-yet-exported" }),
			local("/local/explicit-attempts.jsonl", { entryId: "attempts", gatewayRequestIds: ["also-not-exported"] }),
		]);
		await publish("bifrost", [wire("tempting-neighbor")], false);
		await sync(db);
		expect(
			db.query("SELECT linked_message_id FROM gateway_requests WHERE source_id = 'tempting-neighbor'").get(),
		).toEqual({ linked_message_id: null });
	});

	it("uses stronger remote evidence across transcript aliases and factual same-host roots", async () => {
		const db = await initDb();
		for (const prefix of ["old-copy", "new-copy"]) {
			registerLocalSession(db, `/${prefix}/session.jsonl`, ID, [], { host: "local", cwd: "/work/repo" });
		}
		const macId = "9590c297-959a-47ed-b34d-cd0d1d426dec";
		const historicId = "b7965415-8a93-49b1-8704-c49883d10a4f";
		await publish("hosts/local", [session("local")]);
		await publish("hosts/mac", [
			session("mac", {
				session_id: macId,
				cwd: "/Users/test/repo",
				git_root: "/Users/test/repo",
				git_remote: "https://github.com/owner/mac-repo.git",
			}),
		]);
		await publish("agentsview", [
			{
				schema_version: 1,
				kind: "session",
				session_id: `omp:${historicId}`,
				agent: "omp",
				machine: "Mac",
				project: "/Users/test/repo/subdirectory",
			},
		]);
		await sync(db);
		expect(db.query("SELECT DISTINCT project_id FROM source_sessions WHERE session_id = ?").all(ID)).toEqual([
			{ project_id: "git:github.com/owner/repo" },
		]);
		expect(db.query("SELECT project_id FROM source_sessions WHERE session_id = ?").get(historicId)).toEqual({
			project_id: "git:github.com/owner/mac-repo",
		});
	});

	it("does not guess which remote owned a reused host root", async () => {
		const db = await initDb();
		const historicId = "e4e04e43-e736-4ce1-bbf3-0a8074b5d983";
		await publish("hosts/farm", [
			session("farm"),
			session("farm", { session_id: PARENT, git_remote: "https://github.com/owner/different-repo.git" }),
		]);
		await publish("agentsview", [
			{
				schema_version: 1,
				kind: "session",
				session_id: `omp:${historicId}`,
				agent: "omp",
				machine: "farm",
				project: "/work/repo/subdirectory",
			},
		]);
		await sync(db);
		expect(
			db.query("SELECT project_id, git_remote FROM source_sessions WHERE session_id = ?").get(historicId),
		).toEqual({ project_id: "path:farm:/work/repo/subdirectory", git_remote: null });
		expect(db.query("SELECT project_id FROM source_sessions WHERE session_id = ?").get(PARENT)).toEqual({
			project_id: "git:github.com/owner/different-repo",
		});
	});

	it("reports metadata-only and tool-only changes without inventing processed requests", async () => {
		const db = await initDb();
		await publish("hosts/windows", [session("windows", { title: "first" })]);
		expect((await sync(db)).metadataChanges).toBeGreaterThan(0);
		expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
		const tool = {
			schema_version: 1,
			kind: "tool",
			session_id: ID,
			host: "windows",
			entry_id: "turn",
			tool_call_id: "call",
			tool: "read",
			timestamp: BASE,
			is_error: false,
			duration_ms: 5,
		};
		await publish("hosts/windows", [session("windows", { title: "second" }), tool]);
		const changed = await sync(db);
		expect(changed.metadataChanges).toBeGreaterThan(0);
		expect(changed.ledger).toBeUndefined();
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
		await publish("hosts/windows", [
			session("windows", { title: "second" }),
			{ ...tool, is_error: true, duration_ms: 10 },
		]);
		expect((await sync(db)).metadataChanges).toBeGreaterThan(0);
		expect(db.query("SELECT is_error, duration_ms FROM tool_calls").get()).toEqual({ is_error: 1, duration_ms: 10 });
		expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
	});

	it("learns raw producer host aliases from live ledgers, not copied collection hosts", async () => {
		const db = await initDb();
		await publish("hosts/mac", [session("mac", { metadata: { producer_hostname: "Observed-Laptop.local" } })]);
		await publish("bifrost", [wire("host-alias", { metadata: { host: "Observed-Laptop.local" } })], false);
		await sync(db);
		expect(db.query("SELECT host, raw_host FROM gateway_requests").get()).toEqual({
			host: "mac",
			raw_host: "Observed-Laptop.local",
		});
		expect(db.query("SELECT alias, host FROM source_host_aliases").all()).toEqual([
			{ alias: "observed-laptop.local", host: "mac" },
		]);
	});

	it("keeps recorded selectors separate from answered models across incremental native journals", async () => {
		const file = path.join(getSessionsDir(), "-selector", `${ID}.jsonl`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		const counters = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
		const native = (id: string, over: Row = {}) => ({
			type: "model_usage",
			id,
			provider: "drex",
			model: "answered-native",
			api: "typesafe",
			timestamp: new Date(BASE).toISOString(),
			usage: counters,
			role: "judge",
			...over,
		});
		await Bun.write(
			file,
			[
				{ type: "session", id: ID, cwd: "/work/repo" },
				{
					type: "session_init",
					resolvedModel: "bifrost/team-gateway/requested:high",
					modelRole: "slow",
					agent: "Reviewer",
				},
				{
					type: "message",
					id: "assistant",
					timestamp: new Date(BASE).toISOString(),
					message: {
						role: "assistant",
						model: "answered-model",
						provider: "fixture-provider",
						api: "openai-responses",
						usage: counters,
					},
				},
				native("unrecorded-judge"),
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
		const initial = await parseSessionFile(file);
		expect(initial.stats.map(row => [row.model, row.modelSelector])).toEqual([
			["answered-model", "bifrost/team-gateway/requested:high"],
			["answered-native", undefined],
		]);
		await fs.appendFile(
			file,
			[
				{ type: "model_change", model: "bifrost/team-gateway/judge-selector", role: "judge" },
				native("recorded-judge"),
				native("explicit", { model_selector: "bifrost/team-gateway/explicit-selector" }),
				native("unrelated", { role: "other" }),
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
		const tail = await parseSessionFile(file, initial.newOffset, initial.parserState);
		expect(tail.stats.map(row => row.modelSelector)).toEqual([
			"bifrost/team-gateway/judge-selector",
			"bifrost/team-gateway/explicit-selector",
			undefined,
		]);
	});

	it("reapplies no-usage provenance during historical repricing", async () => {
		const db = await initDb();
		insertMessageStats([
			local("/local/no-usage.jsonl", {
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			}),
		]);
		db.run("UPDATE messages SET cost_unpriced = 1, cost_provenance = 'unpriced'");
		await repriceRequestCosts(db);
		expect(db.query("SELECT cost_unpriced, cost_provenance, cost_total FROM messages").get()).toEqual({
			cost_unpriced: 0,
			cost_provenance: "no-usage",
			cost_total: 0,
		});
	});
});

describe("ledger historical ownership", () => {
	it("deduplicates real fork entries but never globalizes synthetic line identities", async () => {
		const db = await initDb();
		await publish("hosts/farm", [
			session(),
			session("farm", { session_id: PARENT }),
			usage(),
			usage("farm", { session_id: PARENT }),
			usage("farm", { entry_id: "line:7" }),
			usage("farm", { session_id: PARENT, entry_id: "line:7" }),
			{
				schema_version: 1,
				kind: "tool",
				session_id: ID,
				host: "farm",
				entry_id: "usage:tool:0",
				tool_call_id: "same-tool",
				tool: "read",
				timestamp: BASE,
				is_error: false,
			},
			{
				schema_version: 1,
				kind: "tool",
				session_id: PARENT,
				host: "farm",
				entry_id: "usage:tool:0",
				tool_call_id: "same-tool",
				tool: "read",
				timestamp: BASE,
				is_error: false,
			},
		]);
		await sync(db);
		expect(
			db.query("SELECT entry_id, COUNT(*) AS n FROM messages GROUP BY entry_id ORDER BY entry_id").all(),
		).toEqual([
			{ entry_id: "line:7", n: 2 },
			{ entry_id: "usage", n: 1 },
		]);
		expect(db.query("SELECT entry_id, tool_call_id FROM tool_calls").all()).toEqual([
			{ entry_id: "usage", tool_call_id: "same-tool" },
		]);
	});

	it("reconsiders an inferred root alias when later evidence makes it ambiguous", async () => {
		const db = await initDb();
		const historical = "ad7fbbec-14c0-44b0-865b-8665f8bdcaed";
		await publish("hosts/farm", [session()]);
		await publish("agentsview", [
			{
				schema_version: 1,
				kind: "session",
				session_id: `omp:${historical}`,
				agent: "omp",
				machine: "farm",
				project: "/work/repo/subdir",
			},
		]);
		await sync(db);
		expect(
			db.query("SELECT project_id, git_remote FROM source_sessions WHERE session_id = ?").get(historical),
		).toEqual({ project_id: "git:github.com/owner/repo", git_remote: null });
		await publish("hosts/farm", [
			session(),
			session("farm", { session_id: PARENT, git_remote: "https://github.com/owner/reused-root.git" }),
		]);
		await sync(db);
		expect(
			db.query("SELECT project_id, git_remote FROM source_sessions WHERE session_id = ?").get(historical),
		).toEqual({ project_id: "path:farm:/work/repo/subdir", git_remote: null });
	});
});

describe("metadata enrichment without ownership transfer", () => {
	it("recovers exact request/retry facts from a ledger without overwriting local usage", async () => {
		const db = await initDb();
		const file = "/local/old-transcript.jsonl";
		registerLocalSession(db, file, ID);
		insertMessageStats([local(file)]);
		await publish("hosts/farm", [
			session(),
			usage("farm", {
				input_tokens: 999,
				gateway_request_id: "enriched-result",
				gateway_request_ids: ["enriched-retry", "enriched-result"],
				model_selector: "bifrost/team-gateway/requested:high",
			}),
		]);
		await publish("bifrost", [wire("enriched-result"), wire("enriched-retry", { status: "error" })], false);
		await sync(db);
		expect(
			db
				.query("SELECT session_file, input_tokens, cost_total, gateway_request_id, model_selector FROM messages")
				.all(),
		).toEqual([
			{
				session_file: file,
				input_tokens: 10,
				cost_total: 0.35,
				gateway_request_id: "enriched-result",
				model_selector: "bifrost/team-gateway/requested:high",
			},
		]);
		expect(db.query("SELECT source_id, accounting_status FROM gateway_requests ORDER BY source_id").all()).toEqual([
			{ source_id: "enriched-result", accounting_status: "linked" },
			{ source_id: "enriched-retry", accounting_status: "retry" },
		]);
		expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
	});

	it("resolves named parent files from their headers rather than inventing a basename identity", async () => {
		const db = await initDb();
		const parentFile = path.join(getSessionsDir(), "-parents", "Reviewer.jsonl");
		await fs.mkdir(path.dirname(parentFile), { recursive: true });
		await Bun.write(parentFile, `${JSON.stringify({ type: "session", id: PARENT, cwd: "/work/repo" })}\n`);
		const child = path.join(getSessionsDir(), "-children", `${ID}.jsonl`);
		await header(child, { parentSession: parentFile });
		await sync(db);
		expect(db.query("SELECT parent_session_id FROM source_sessions WHERE session_file = ?").get(child)).toEqual({
			parent_session_id: PARENT,
		});
	});
});

it("retracts heuristic wire enrichment when its observation is later proved to be a retry", async () => {
	const db = await initDb();
	const oldFile = "/local/old-native.jsonl";
	registerLocalSession(db, oldFile, ID);
	insertMessageStats([
		local(oldFile, {
			entryId: "old-native",
			provider: "drex",
			model: "drex-v1.5",
			api: "typesafe",
			isModelUsage: true,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		}),
	]);
	const retry = wire("proved-retry", { object_type: "decisions", provider: "drex", model: "drex-v1.5" });
	await publish("bifrost", [retry], false);
	await sync(db);
	expect(
		db.query("SELECT tokens_from_gateway, input_tokens FROM messages WHERE entry_id = 'old-native'").get(),
	).toEqual({ tokens_from_gateway: 1, input_tokens: 10 });
	const finalFile = "/local/final-native.jsonl";
	registerLocalSession(db, finalFile, ID);
	insertMessageStats([
		local(finalFile, {
			entryId: "final-native",
			provider: "drex",
			model: "drex-v1.5",
			api: "typesafe",
			isModelUsage: true,
			gatewayRequestId: "proved-result",
			gatewayRequestIds: ["proved-retry", "proved-result"],
		}),
	]);
	await publish(
		"bifrost",
		[retry, wire("proved-result", { object_type: "decisions", provider: "drex", model: "drex-v1.5" })],
		false,
	);
	await sync(db);
	expect(
		db
			.query("SELECT tokens_from_gateway, input_tokens, cost_total FROM messages WHERE entry_id = 'old-native'")
			.get(),
	).toEqual({ tokens_from_gateway: 0, input_tokens: 0, cost_total: 0 });
	expect(db.query("SELECT accounting_status FROM gateway_requests WHERE source_id = 'proved-retry'").get()).toEqual({
		accounting_status: "retry",
	});
});

it("retains per-turn tool allocation when a ledger emits separate tool records", async () => {
	const db = await initDb();
	await publish("hosts/farm", [
		session(),
		usage(),
		...[0, 1].map(index => ({
			schema_version: 1,
			kind: "tool",
			session_id: ID,
			host: "farm",
			entry_id: `usage:tool:${index}`,
			tool_call_id: `call-${index}`,
			tool: "read",
			timestamp: BASE,
			is_error: index === 1,
		})),
	]);
	await sync(db);
	expect(db.query("SELECT entry_id, calls_in_turn, is_error FROM tool_calls ORDER BY tool_call_id").all()).toEqual([
		{ entry_id: "usage", calls_in_turn: 2, is_error: 0 },
		{ entry_id: "usage", calls_in_turn: 2, is_error: 1 },
	]);
});

describe("single-read local metadata replay", () => {
	it("carries the actual header and title through appended parser state", async () => {
		const db = await initDb();
		const file = path.join(getSessionsDir(), "-metadata-tail", `${ID}.jsonl`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(
			file,
			[
				{ type: "title", title: "Original title" },
				{ type: "session", id: ID, cwd: "/actual/project-with-hyphens", timestamp: new Date(BASE).toISOString() },
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
		const first = await parseSessionFile(file);
		setFileOffset(file, first.newOffset, first.parserState!.mtimeMs, first.parserState);
		await fs.appendFile(file, `${JSON.stringify({ type: "title_change", title: "Updated title" })}\n`);
		const next = await parseSessionFile(file, first.newOffset, first.parserState);
		expect(next.newOffset).toBeGreaterThan(first.newOffset);
		expect(next.parserState?.localMetadata).toMatchObject({
			header: { id: ID, cwd: "/actual/project-with-hyphens" },
			title: "Updated title",
		});
		setFileOffset(file, next.newOffset, next.parserState!.mtimeMs, next.parserState);
		await sync(db);
		expect(db.query("SELECT session_id, cwd, title FROM source_sessions WHERE session_file = ?").get(file)).toEqual({
			session_id: ID,
			cwd: "/actual/project-with-hyphens",
			title: "Updated title",
		});
	});

	it("replays correlation facts without deleting cursors or replacing retained request ids", async () => {
		const db = await initDb();
		const file = path.join(getSessionsDir(), "-metadata-replay", `${ID}.jsonl`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(
			file,
			[
				{ type: "session", id: ID, cwd: "/actual/replay" },
				{
					type: "message",
					id: "retained",
					timestamp: new Date(BASE).toISOString(),
					message: {
						role: "assistant",
						api: "openai-responses",
						provider: "fixture-provider",
						model: "answered",
						modelSelector: "bifrost/team-gateway/requested",
						gatewayRequestId: "result",
						gatewayRequestIds: ["retry", "result"],
						stopReason: "stop",
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
					},
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
		applySessionParseResults([{ sessionFile: file, result: await parseSessionFile(file) }]);
		const original = db.query<{ id: number }, []>("SELECT id FROM messages").get()!;
		const offset = getFileOffset(file)!;
		db.run("UPDATE messages SET gateway_request_id = NULL, gateway_request_ids = NULL, model_selector = NULL");
		db.query("DELETE FROM meta WHERE key = ?").run("external_source_sessions_v1");
		ensureSourceSchema(db);
		expect(getFileOffset(file)).toEqual(offset);
		const replay = await parseSessionFile(file, offset.offset, offset.parserState, true);
		applySessionParseResults([{ sessionFile: file, result: replay, replay: true }]);
		expect(
			db.query("SELECT id, gateway_request_id, gateway_request_ids, model_selector FROM messages").get(),
		).toEqual({
			id: original.id,
			gateway_request_id: "result",
			gateway_request_ids: '["retry","result"]',
			model_selector: "bifrost/team-gateway/requested",
		});
	});

	it("keeps malformed or missing raw usage unknown after numeric coercion", async () => {
		const file = path.join(getSessionsDir(), "-unknown-usage", `${ID}.jsonl`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(
			file,
			[{ input: "10", output: 0 }, { output: 0 }, { input: 0, output: 0 }]
				.map((usage, index) =>
					JSON.stringify({
						type: "message",
						id: `usage-${index}`,
						timestamp: new Date(BASE).toISOString(),
						message: {
							role: "assistant",
							api: "openai-responses",
							provider: "fixture-provider",
							model: "answered",
							usage,
						},
					}),
				)
				.join("\n") + "\n",
		);
		const parsed = await parseSessionFile(file);
		expect(parsed.stats.map(row => row.tokensKnown)).toEqual([false, false, true]);
	});
});

describe("Supervisor metadata publications", () => {
	it("retains only bounded session facts and never infers a title or usage", async () => {
		const db = await initDb();
		await publish("supervisor", [
			supervisor({
				session_id: ID.toUpperCase(),
				host: "controller",
				title: "s".repeat(300),
				git_root: "/untrusted/root",
				git_remote: "https://github.com/untrusted/repo.git",
				input_tokens: 999,
				output_tokens: 999,
				cost: 999,
				metadata: {
					supervisor_job_id: "sub_fixture",
					supervisor_job_ids: ["sub_fixture", 123],
					supervisor_machine: "controller",
					supervisor_status: "completed",
					root_session_id: PARENT.toUpperCase(),
					model_selector: "bifrost/team-gateway/recorded:high",
					model_selectors: ["bifrost/team-gateway/recorded:high"],
					transcript_fidelity: "fabricated",
					producer_hostname: "untrusted-host",
					content: "discarded-payload",
				},
			}),
			supervisor({
				session_id: PARENT,
				host: "",
				parent_session_id: null,
				title: null,
				cwd: null,
				first_message: "discarded-payload",
				prompt: "discarded-payload",
				report: "discarded-payload",
			}),
		]);
		const result = await sync(db);
		expect(result.metadataChanges).toBeGreaterThan(0);
		expect(result).toMatchObject({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
		expect(result.ledger).toBeUndefined();
		expect(
			db
				.query(`SELECT session_file, session_id, source, origin, host, length(title) AS title_length,
				cwd, git_root, git_remote FROM source_sessions WHERE session_id = ?`)
				.get(ID),
		).toEqual({
			session_file: `supervisor:${ID}`,
			session_id: ID,
			source: "omp",
			origin: "supervisor",
			host: "controller",
			title_length: 200,
			cwd: "/recorded/supervisor-project",
			git_root: null,
			git_remote: null,
		});
		expect(
			db.query("SELECT host, title, cwd, project_id FROM source_sessions WHERE session_id = ?").get(PARENT),
		).toEqual({ host: "unknown", title: null, cwd: null, project_id: null });
		const metadata = db
			.query<{ metadata_json: string }, [string]>("SELECT metadata_json FROM source_sessions WHERE session_id = ?")
			.get(ID)!;
		expect(JSON.parse(metadata.metadata_json)).toEqual({
			supervisor_only: true,
			transcript_fidelity: "supervisor-metadata",
			supervisor_job_id: "sub_fixture",
			supervisor_job_ids: ["sub_fixture"],
			supervisor_machine: "controller",
			supervisor_status: "completed",
			root_session_id: PARENT,
			model_selector: "bifrost/team-gateway/recorded:high",
			model_selectors: ["bifrost/team-gateway/recorded:high"],
		});
		for (const row of db.query<{ row_json: string }, []>("SELECT row_json FROM source_external_records").all()) {
			expect(row.row_json).not.toContain("discarded-payload");
			expect(row.row_json).not.toContain("input_tokens");
			expect(row.row_json).not.toContain("cost");
			expect(row.row_json).not.toContain("untrusted");
		}
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM tool_calls").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM source_host_aliases").get()).toEqual({ n: 0 });
		expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
	});

	it("imports the six real valid IDs while skipping missing, empty and placeholder IDs", async () => {
		const db = await initDb();
		const ids = [
			"01a0b86c-11e9-775d-ac76-e974fce3bf0e",
			"01a0b86c-22a3-7629-a48f-5eed09da6d44",
			"01a0b871-8765-71e5-9a8d-aec488b0ab5e",
			"01a100ba-48dc-73bd-9909-8476410c2fec",
			"01a15993-fd71-77be-8561-c42a246de58a",
			"01a17000-ae81-7c38-9630-c29aabb56f35",
		];
		await publish("supervisor", [
			...ids.map(session_id => supervisor({ session_id })),
			...[undefined, null, "", "01a0ffe7-unknown", `omp:${ID}`].map(session_id => supervisor({ session_id })),
		]);
		await sync(db);
		expect(
			db.query<{ session_id: string }, []>("SELECT session_id FROM source_sessions ORDER BY session_id").all(),
		).toEqual(ids.map(session_id => ({ session_id })));
		expect(db.query("SELECT COUNT(*) AS n FROM source_external_records").get()).toEqual({ n: 6 });
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
	});

	for (const origin of ["agentsview", "ledger", "transcript"] as const) {
		for (const supervisorFirst of [true, false]) {
			it(`retains ${origin} authority with Supervisor arriving ${supervisorFirst ? "first" : "last"}`, async () => {
				const db = await initDb();
				const file = path.join(getSessionsDir(), "-supervisor-precedence", `${ID}.jsonl`);
				const actual = async () => {
					if (origin === "agentsview") {
						await publish("agentsview", [
							av({
								title: "Actual title",
								cwd: "/actual/project",
								parent_session_id: PARENT,
								git_remote: "https://github.com/actual/project.git",
								metadata: { transcript_fidelity: "actual", model_selector: "actual-selector" },
							}),
						]);
					} else if (origin === "ledger") {
						await publish("hosts/mac", [
							session("mac", { title: "Actual title", cwd: "/actual/project" }),
							usage("mac"),
						]);
					} else {
						await header(file, { cwd: "/actual/project", gitRemote: "https://github.com/actual/project.git" });
						insertMessageStats([local(file)]);
					}
				};
				if (supervisorFirst) await publish("supervisor", [supervisor({ host: "controller" })]);
				else await actual();
				await sync(db);
				if (supervisorFirst) await actual();
				else await publish("supervisor", [supervisor({ host: "controller" })]);
				await sync(db);
				const owner =
					origin === "transcript" ? file : origin === "ledger" ? `ledger:mac:${ID}` : `agentsview:omp:${ID}`;
				expect(sourceSessionWinner(db, ID)).toBe(owner);
				expect(db.query("SELECT source, session_file, input_tokens, cost_total FROM messages").all()).toEqual([
					{
						source: origin === "agentsview" ? "agentsview" : "omp",
						session_file: owner,
						input_tokens: origin === "agentsview" ? 999 : 10,
						cost_total: origin === "agentsview" ? 3 : 0.35,
					},
				]);
				expect(db.query("SELECT title, cwd FROM source_sessions WHERE session_file = ?").get(owner)).toEqual({
					title: origin === "transcript" ? "Bounded local session" : "Actual title",
					cwd: "/actual/project",
				});
				expect(
					db
						.query("SELECT host, cwd, git_root, git_remote FROM source_sessions WHERE origin = 'supervisor'")
						.get(),
				).toEqual({ host: "controller", cwd: "/recorded/supervisor-project", git_root: null, git_remote: null });
				expect(
					db.query("SELECT COUNT(DISTINCT project_id) AS n FROM source_sessions WHERE session_id = ?").get(ID),
				).toEqual({ n: 1 });
				expect(
					db
						.query("SELECT COUNT(*) AS n FROM source_session_scopes WHERE session_file = ? AND scope = ?")
						.get(owner, PARENT),
				).toEqual({ n: 1 });
				expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
			});
		}
	}

	for (const supervisorFirst of [true, false]) {
		it(`keeps one canonical project over gateway aliases with Supervisor arriving ${supervisorFirst ? "first" : "last"}`, async () => {
			const db = await initDb();
			const gateway = [
				wire("project-alias", {
					metadata: { project: "opaque-observed-project", host: "farm" },
				}),
			];
			if (supervisorFirst) await publish("supervisor", [supervisor()]);
			else await publish("bifrost", gateway, false);
			await sync(db);
			if (supervisorFirst) await publish("bifrost", gateway, false);
			else await publish("supervisor", [supervisor()]);
			await sync(db);
			expect(sourceSessionWinner(db, ID)).toBe(`supervisor:${ID}`);
			expect(db.query("SELECT DISTINCT project_id FROM source_sessions").all()).toEqual([
				{ project_id: "path:mac:/recorded/supervisor-project" },
			]);
			expect(
				db.query("SELECT cwd, git_root, git_remote FROM source_sessions WHERE origin = 'gateway'").get(),
			).toEqual({ cwd: null, git_root: null, git_remote: null });
			const usageBefore = db.query("SELECT id, source, input_tokens, cost_total FROM messages").all();
			expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
			await publish("supervisor", []);
			await sync(db);
			expect(db.query("SELECT project_id FROM source_sessions WHERE origin = 'gateway'").get()).toEqual({
				project_id: "inference:opaque-observed-project",
			});
			expect(db.query("SELECT id, source, input_tokens, cost_total FROM messages").all()).toEqual(usageBefore);
			expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
		});
	}

	it("does not propagate Supervisor parent scopes or persist its fallback facts on stronger aliases", async () => {
		const db = await initDb();
		await publish("supervisor", [supervisor()]);
		await publish("agentsview", [av({ project: null, machine: "Mac" })]);
		await sync(db);
		const actual = `agentsview:omp:${ID}`;
		expect(
			db
				.query("SELECT parent_session_id, title, cwd, metadata_json FROM source_sessions WHERE session_file = ?")
				.get(actual),
		).toMatchObject({ parent_session_id: null, title: null, cwd: null });
		expect(
			db.query("SELECT scope FROM source_session_scopes WHERE session_file = ? ORDER BY scope").all(actual),
		).toEqual([{ scope: ID }]);
		await publish("supervisor", []);
		const removed = await sync(db);
		expect(removed.metadataChanges).toBeGreaterThan(0);
		expect(removed.removed).toBe(0);
		expect(db.query("SELECT source, input_tokens, cost_total FROM messages").all()).toEqual([
			{ source: "agentsview", input_tokens: 999, cost_total: 3 },
		]);
		expect(
			db.query("SELECT parent_session_id, title, cwd FROM source_sessions WHERE session_file = ?").get(actual),
		).toEqual({ parent_session_id: null, title: null, cwd: null });
	});

	it("never cleans legacy cached AV usage, tools or metadata without an AV publication", async () => {
		const db = await initDb();
		await publish("agentsview", [
			av({ title: "Legacy AV title" }),
			av({ kind: "tool", tool: "read", tool_call_id: "legacy-tool", entry_id: "usage" }),
		]);
		await sync(db);
		const before = db.query("SELECT id, session_file, input_tokens, cost_total FROM messages").all();
		for (const table of [
			"source_file_memberships",
			"source_external_records",
			"source_snapshot_files",
			"source_snapshot_roots",
			"source_file_offsets",
		])
			db.run(`DELETE FROM ${table}`);
		await fs.rm(path.join(sources(), "agentsview"), { recursive: true });
		await publish("supervisor", [supervisor()]);
		await sync(db);
		expect(db.query("SELECT id, session_file, input_tokens, cost_total FROM messages").all()).toEqual(before);
		expect(db.query("SELECT tool_call_id FROM tool_calls").all()).toEqual([{ tool_call_id: "legacy-tool" }]);
		await publish("supervisor", []);
		await sync(db);
		expect(db.query("SELECT id, session_file, input_tokens, cost_total FROM messages").all()).toEqual(before);
		expect(db.query("SELECT tool_call_id FROM tool_calls").all()).toEqual([{ tool_call_id: "legacy-tool" }]);
		expect(db.query("SELECT origin, title FROM source_sessions").all()).toEqual([
			{ origin: "agentsview", title: "Legacy AV title" },
		]);
	});

	for (const emptyPartitions of [false, true]) {
		it(`requires a complete guard and retracts only explicit empty ${emptyPartitions ? "partitions" : "ledger"}`, async () => {
			const db = await initDb();
			const directory = path.join(sources(), "supervisor");
			const file = await publish("supervisor", [supervisor()], false);
			await sync(db);
			expect(db.query("SELECT COUNT(*) AS n FROM source_sessions").get()).toEqual({ n: 0 });
			await publish("supervisor", [supervisor()]);
			await sync(db);
			await fs.rename(directory, `${directory}-absent`);
			expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
			await fs.rename(`${directory}-absent`, directory);
			await fs.unlink(path.join(directory, ".snapshot.json"));
			await Bun.write(file, "");
			expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
			expect(db.query("SELECT title FROM source_sessions").get()).toEqual({ title: "Supervisor title" });
			await publish("supervisor", [supervisor()]);
			const incomplete = JSON.stringify(supervisor({ title: "Incomplete update" }));
			await Bun.write(file, incomplete);
			await Bun.write(
				path.join(directory, ".snapshot.json"),
				JSON.stringify({
					version: 1,
					files: [
						{
							name: "ledger.jsonl",
							size: Buffer.byteLength(incomplete),
							sha256: new Bun.CryptoHasher("sha256").update(incomplete).digest("hex"),
						},
					],
				}),
			);
			expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
			expect(db.query("SELECT title FROM source_sessions").get()).toEqual({ title: "Supervisor title" });
			if (emptyPartitions) {
				await fs.unlink(file);
				await Bun.write(path.join(directory, ".snapshot.json"), JSON.stringify({ version: 1, files: [] }));
			} else await publish("supervisor", []);
			const result = await sync(db);
			expect(result.metadataChanges).toBeGreaterThan(0);
			expect(result.removed).toBe(0);
			for (const table of [
				"source_sessions",
				"source_external_records",
				"source_session_scopes",
				"source_session_owners",
			]) {
				expect(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
			}
			expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
			expect(await sync(db)).toEqual({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
		});
	}

	for (const kind of ["message", "tool", "request", "model_usage"]) {
		it(`rejects a late ${kind} row atomically, including bifrost-agent injection`, async () => {
			const db = await initDb();
			await publish("supervisor", [supervisor()]);
			await sync(db);
			const before = db.query("SELECT * FROM source_file_offsets").all();
			await publish("supervisor", [
				...Array.from({ length: 513 }, () => supervisor({ title: "Uncommitted update" })),
				usage("mac", { kind, agent: "bifrost", tool: "read", tool_call_id: "injected" }),
			]);
			await expect(sync(db)).rejects.toThrow("kind=session only");
			expect(db.query("SELECT title FROM source_sessions").get()).toEqual({ title: "Supervisor title" });
			expect(db.query("SELECT * FROM source_file_offsets").all()).toEqual(before);
			expect(db.query("SELECT COUNT(*) AS n FROM source_external_records").get()).toEqual({ n: 1 });
			expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
			expect(db.query("SELECT COUNT(*) AS n FROM tool_calls").get()).toEqual({ n: 0 });
			await publish("supervisor", [supervisor({ title: "Committed update" })]);
			expect((await sync(db)).metadataChanges).toBeGreaterThan(0);
			expect(db.query("SELECT title FROM source_sessions").get()).toEqual({ title: "Committed update" });
		});
	}

	it("replaces its own missing fields and parent membership on a complete snapshot", async () => {
		const db = await initDb();
		await publish("supervisor", [supervisor()]);
		await sync(db);
		await publish("supervisor", [supervisor({ title: null, cwd: null, parent_session_id: null, metadata: {} })]);
		expect((await sync(db)).metadataChanges).toBeGreaterThan(0);
		expect(db.query("SELECT title, cwd, parent_session_id, project_id FROM source_sessions").get()).toEqual({
			title: null,
			cwd: null,
			parent_session_id: null,
			project_id: null,
		});
		expect(db.query("SELECT scope FROM source_session_scopes").all()).toEqual([{ scope: ID }]);
		const metadata = db.query<{ metadata_json: string }, []>("SELECT metadata_json FROM source_sessions").get()!;
		expect(JSON.parse(metadata.metadata_json)).toEqual({
			supervisor_only: true,
			transcript_fidelity: "supervisor-metadata",
		});
	});

	for (const host of ["local", "mac", "business", "windows", "farm"]) {
		it(`does not activate the ${host} mapped journal client or erase its gateway usage`, async () => {
			const db = await initDb();
			await publish("supervisor", [supervisor({ host })]);
			await sync(db);
			expect(getJournaledGatewayPolicy(db, { now: NOW }).clients.has(hostGatewayClients()[host]!)).toBe(false);
			await publish(
				"bifrost",
				[
					wire("not-journaled", {
						virtual_key_name: hostGatewayClients()[host],
						session_id: null,
					}),
				],
				false,
			);
			await sync(db);
			expect(db.query("SELECT accounting_status FROM gateway_requests").get()).toEqual({
				accounting_status: "gateway",
			});
			const before = db.query("SELECT id, source, input_tokens, cost_total FROM messages").all();
			expect(before).toHaveLength(1);
			await publish("supervisor", []);
			await sync(db);
			expect(db.query("SELECT id, source, input_tokens, cost_total FROM messages").all()).toEqual(before);
			expect(getJournaledGatewayPolicy(db, { now: NOW }).clients.has(hostGatewayClients()[host]!)).toBe(false);
		});
	}

	it("counts metadata-only sync/SSE changes without processed requests or transcript files", async () => {
		const previous = process.env.PI_STATS_SOURCES_DIR;
		process.env.PI_STATS_SOURCES_DIR = sources();
		vi.useFakeTimers();
		let now = NOW;
		vi.spyOn(Date, "now").mockImplementation(() => (now += 10_000));
		const live = new StatsLive();
		const run = async () => {
			const { promise, resolve, reject } = Promise.withResolvers<{ status: LiveStatus; frame: string }>();
			const before = live.status().sync.lastSyncedAt;
			const unsubscribe = live.subscribe((status, frame) => {
				if (status.sync.phase === "error") reject(new Error(status.sync.error ?? "Unexpected sync failure"));
				else if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== before) resolve({ status, frame });
			});
			try {
				live.requestSync();
				return await promise;
			} finally {
				unsubscribe();
			}
		};
		try {
			await publish("supervisor", [supervisor()]);
			const initial = await syncAllSessions({ workers: 1, files: [] });
			expect(initial).toMatchObject({ processed: 0, files: 0 });
			expect(initial.externalChanges).toBeGreaterThan(0);
			// Targeted syncs leave a fresh database's reconciliation replay pending, so both passes still run.
			expect(await syncAllSessions({ workers: 1, files: [] })).toEqual({
				processed: 0,
				files: 0,
				passes: { reconcile: true, reprice: true },
			});
			await run();
			vi.advanceTimersByTime(5_000);
			const baseline = live.status().version;
			await publish("supervisor", [supervisor({ title: "SSE metadata update" })]);
			const changed = await run();
			vi.advanceTimersByTime(5_000);
			expect(changed.status.sync).toMatchObject({ processed: 0, current: 0, total: 0, error: null });
			expect(JSON.parse(changed.frame).sync.processed).toBe(0);
			expect(live.status().version).toBeGreaterThan(baseline);
			const updated = live.status().version;
			await run();
			vi.advanceTimersByTime(5_000);
			expect(live.status().version).toBe(updated);
		} finally {
			live.stop();
			vi.restoreAllMocks();
			vi.useRealTimers();
			if (previous === undefined) delete process.env.PI_STATS_SOURCES_DIR;
			else process.env.PI_STATS_SOURCES_DIR = previous;
		}
	});
});
