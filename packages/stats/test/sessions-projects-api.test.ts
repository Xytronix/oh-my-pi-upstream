import { describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { initDb, insertMessageStats, insertToolCalls } from "../src/db";
import { handleApi } from "../src/server";
import type { UnifiedProjectsStats, UnifiedSessionDetail, UnifiedSessionsStats } from "../src/shared-types";
import { syncExternalSources } from "../src/sources/ingest";
import { canonicalProject, inferenceProjectIdForRemote } from "../src/sources/projects";
import { type SourceSessionMetadata, upsertSourceSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-sessions-projects-api-");
const SUPERVISOR_IDS = [
	"01a0b86c-11e9-775d-ac76-e974fce3bf0e",
	"01a0b86c-22a3-7629-a48f-5eed09da6d44",
	"01a0b871-8765-71e5-9a8d-aec488b0ab5e",
	"01a100ba-48dc-73bd-9909-8476410c2fec",
	"01a15993-fd71-77be-8561-c42a246de58a",
	"01a17000-ae81-7c38-9630-c29aabb56f35",
] as const;

type FixtureRow = Record<string, unknown> & { metadata?: Record<string, unknown> };

function supervisorRow(id: string, now: number, over: FixtureRow = {}): FixtureRow {
	return {
		schema_version: 1,
		kind: "session",
		session_id: id,
		host: "mac",
		agent: "omp",
		title: "Supervisor fixture",
		cwd: "/Users/dev/supervisor",
		started_at: now - 60_000,
		ended_at: now - 1_000,
		...over,
		metadata: {
			supervisor_only: true,
			supervisor_job_id: `job-${id}`,
			supervisor_job_ids: [`job-${id}`],
			supervisor_machine: "mac",
			supervisor_status: "finished",
			root_session_id: id,
			transcript_fidelity: "supervisor-metadata",
			...over.metadata,
		},
	};
}

async function publishSource(source: "supervisor" | "agentsview", rows: FixtureRow[]): Promise<string> {
	const temporary = isolation.current();
	if (!temporary) throw new Error("Missing stats test isolation");
	const root = temporary.join("stats-sources");
	const directory = path.join(root, source);
	await fs.mkdir(directory, { recursive: true });
	const name = "ledger.jsonl";
	const body = rows.length ? `${rows.map(row => JSON.stringify(row)).join("\n")}\n` : "";
	await Bun.write(path.join(directory, name), body);
	await Bun.write(
		path.join(directory, ".snapshot.json"),
		JSON.stringify({
			version: 1,
			files: [
				{ name, size: Buffer.byteLength(body), sha256: new Bun.CryptoHasher("sha256").update(body).digest("hex") },
			],
		}),
	);
	return root;
}

async function api<T>(route: string): Promise<T> {
	const response = await handleApi(new Request(`http://stats.test${route}`));
	expect(response.status).toBe(200);
	return response.json() as Promise<T>;
}

function addMessage(
	database: Database,
	sessionFile: string,
	entryId: string,
	timestamp: number,
	options: {
		source?: "omp" | "agentsview" | "gateway";
		model?: string;
		provider?: string;
		route?: string;
		input?: number;
		cost?: number;
		provenance?: string;
		unpriced?: boolean;
		tokensKnown?: boolean;
		stop?: string;
	} = {},
): number {
	const input = options.input ?? 100;
	insertMessageStats([
		{
			sessionFile,
			entryId,
			folder: "/fixture",
			timestamp,
			model: options.model ?? "model-a",
			provider: options.provider ?? "provider-a",
			api: "openai-completions",
			duration: 100,
			ttft: 10,
			stopReason: options.stop ?? "stop",
			errorMessage: null,
			agentType: "main",
			usage: {
				input,
				output: Math.floor(input / 5),
				cacheRead: Math.floor(input / 10),
				cacheWrite: Math.floor(input / 20),
				totalTokens: input + Math.floor(input / 5) + Math.floor(input / 10) + Math.floor(input / 20),
				cost: { input: options.cost ?? 0, output: 0, cacheRead: 0, cacheWrite: 0, total: options.cost ?? 0 },
			},
		},
	]);
	database
		.query(`UPDATE messages SET source=?, model=?, provider=?, route=?, cost_total=?, cost_unpriced=?,
		cost_provenance=?, tokens_known=? WHERE session_file=? AND entry_id=?`)
		.run(
			options.source ?? "omp",
			options.model ?? "model-a",
			options.provider ?? "provider-a",
			options.route ?? "direct",
			options.cost ?? 0,
			options.unpriced ? 1 : 0,
			options.provenance ?? "source",
			options.tokensKnown === false ? 0 : 1,
			sessionFile,
			entryId,
		);
	const row = database
		.query("SELECT id FROM messages WHERE session_file=? AND entry_id=?")
		.get(sessionFile, entryId) as { id: number };
	return row.id;
}

async function seed() {
	const database = await initDb();
	const now = Date.now();
	const remote = "git@GitHub.com:Owner/Repo.git";
	const inferenceProject = inferenceProjectIdForRemote(remote)!;
	const register = (file: string, id: string, metadata: SourceSessionMetadata) =>
		upsertSourceSession(database, file, id, {
			startedAt: now - 60_000,
			endedAt: now - 1_000,
			...metadata,
		});
	register("/sessions/root.jsonl", "root", {
		source: "omp",
		origin: "transcript",
		host: "local",
		agent: "omp",
		title: "Primary root title",
		cwd: "/work/repo/packages/stats",
		gitRoot: "/work/repo",
		gitRemote: remote,
		metadata: {
			inference_project: inferenceProject,
			role: "task",
			model_selector: "bifrost/team-gateway/model-b",
			initial_model_selector: "bifrost/team-gateway/model-a",
			model_selectors: ["bifrost/team-gateway/model-a", "bifrost/team-gateway/model-b"],
			producer_hostname: "local.internal",
			supervisor_job_id: "job-root",
			root_session_id: "root",
			supervisor_status: "finished",
		},
	});
	register("ledger:windows:root", "omp:root", {
		source: "omp",
		origin: "ledger",
		host: "windows",
		agent: "Ledger Agent",
		title: "Wrong ledger title",
		cwd: "C:/repo",
	});
	register("agentsview:omp:root", "omp:root", {
		source: "agentsview",
		origin: "agentsview",
		host: "mac",
		agent: "omp",
		title: "Wrong AV title",
		cwd: "/Users/dev/repo",
		parentSessionId: "wrong-av-parent",
		metadata: {
			message_count: 50,
			user_message_count: 10,
			outcome: "success",
			outcome_confidence: 0.95,
			health_score: 92,
			health_grade: "A",
			tool_failure_signal_count: 3,
			compaction_count: 2,
			agent_label: "Root AV",
			labels: { team: "backend", content: "SECRET nested content" },
			first_message: "SECRET first user message",
			messages: [{ content: "SECRET transcript" }],
			prompt: "SECRET system prompt",
			output: "SECRET completion",
		},
	});
	register("ledger:windows:child", "child", {
		source: "omp",
		origin: "ledger",
		host: "windows",
		agent: "Scout",
		title: "Child investigation",
		parentSessionId: "omp:root",
		cwd: "C:/work/repo-feature",
		gitRoot: "C:/work/repo-feature",
		gitRemote: "https://github.com/owner/repo.git",
	});
	register("agentsview:empty", "zero", {
		source: "agentsview",
		origin: "agentsview",
		host: "mac",
		agent: "claude",
		title: "Quiet metadata-only session",
		cwd: "/Users/dev/empty",
		metadata: {
			message_count: 0,
			has_tool_calls: false,
			health_grade: "B",
			health_score: 81,
			outcome: "abandoned",
			termination_status: "completed",
		},
	});
	register("agentsview:one", "av-one", {
		source: "agentsview",
		origin: "agentsview",
		host: "mac",
		agent: "claude",
		title: "AV priced zero",
		cwd: "/Users/dev/shared",
		gitRoot: "/Users/dev/shared",
		gitRemote: remote,
	});
	register("ledger:business:other", "other", {
		source: "omp",
		origin: "ledger",
		host: "business",
		agent: "omp",
		title: "Unknown project",
	});
	register("agentsview:old", "old", {
		source: "agentsview",
		origin: "agentsview",
		host: "mac",
		agent: "claude",
		title: "Old session",
		cwd: "/old",
		startedAt: now - 49 * 3_600_000,
		endedAt: now - 48 * 3_600_000,
	});
	register("bifrost:only", "gateway-real", {
		source: "gateway",
		origin: "gateway",
		host: "windows",
		agent: "omp",
		title: "Gateway project alias",
		project: inferenceProject,
		metadata: { inference_project: inferenceProject },
	});
	register("bifrost:loose", "gateway:loose", {
		source: "gateway",
		origin: "gateway",
		host: "local",
		agent: "bifrost",
		metadata: { virtual_key_name: "NOT A PROJECT" },
	});
	const first = addMessage(database, "/sessions/root.jsonl", "root-first", now - 10_000, {
		input: 100,
		cost: 2,
		route: "bifrost→team-gateway",
		provenance: "catalog-public",
	});
	const second = addMessage(database, "/sessions/root.jsonl", "root-second", now - 10_000, {
		input: 0,
		cost: 0,
		model: "model-b",
		provider: "provider-b",
		provenance: "no-usage",
		stop: "aborted",
	});
	addMessage(database, "ledger:windows:child", "child-first", now - 15_000, {
		input: 200,
		cost: 3,
		route: "bifrost→team-gateway",
		stop: "error",
	});
	addMessage(database, "agentsview:one", "av-first", now - 20_000, {
		source: "agentsview",
		input: 0,
		cost: 0,
		provenance: "no-usage",
	});
	addMessage(database, "ledger:business:other", "other-first", now - 25_000, {
		input: 50,
		cost: 0,
		model: "model-b",
		provider: "provider-b",
		unpriced: true,
		provenance: "unpriced",
		tokensKnown: false,
	});
	addMessage(database, "agentsview:old", "old-first", now - 48 * 3_600_000, {
		source: "agentsview",
		input: 100,
		cost: 1,
	});
	const promoted = addMessage(database, "bifrost:only", "only", now - 30_000, {
		source: "gateway",
		input: 25,
		cost: 4,
		route: "bifrost→team-gateway",
	});
	addMessage(database, "bifrost:loose", "loose", now - 5_000, { source: "gateway", input: 1000, cost: 99 });
	database
		.query(
			"UPDATE messages SET gateway_request_id='primary', gateway_request_ids=?, model_selector='bifrost/team-gateway/model-a' WHERE id=?",
		)
		.run(JSON.stringify(["primary", "retry"]), first);
	insertToolCalls([
		{
			sessionFile: "/sessions/root.jsonl",
			entryId: "root-first",
			toolCallId: "read-1",
			folder: "/work/repo",
			toolName: "read",
			model: "model-a",
			provider: "provider-a",
			timestamp: now - 9_000,
			agentType: "main",
			callsInTurn: 1,
			argsChars: 100,
		},
		{
			sessionFile: "/sessions/root.jsonl",
			entryId: "root-second",
			toolCallId: "shell-1",
			folder: "/work/repo",
			toolName: "bash",
			model: "model-b",
			provider: "provider-b",
			timestamp: now - 8_000,
			agentType: "main",
			callsInTurn: 1,
			argsChars: 100,
		},
	]);
	database
		.query("UPDATE tool_calls SET is_error=1, result_chars=10, duration_ms=50 WHERE tool_call_id='read-1'")
		.run();
	const observation =
		database.query(`INSERT INTO gateway_requests (source_id,timestamp,object_type,request_class,session_id,host,provider,model,route,status,
		accounting_status,linked_message_id,retry_message_id,promoted_message_id,prompt_tokens,completion_tokens,total_tokens,cost,ingested_at)
		VALUES (?,?,'text','chat',?,'local','transport-provider','transport-model','bifrost','success',?,?,?,?,100,20,120,?,?)`);
	observation.run("primary", now - 10_000, "root", "linked", first, null, null, 1000, now);
	observation.run("retry", now - 11_000, "root", "retry", null, first, null, 500, now);
	observation.run("excluded", now - 12_000, "root", "unjournaled", null, null, null, 250, now);
	observation.run("only", now - 30_000, "gateway-real", "gateway", null, null, promoted, 4, now);
	return { database, now, first, second, inferenceProject, projectId: canonicalProject({ gitRemote: remote }).id! };
}

describe("metadata-only unified sessions and projects", () => {
	it("lists zero-request sessions, authoritative metadata and additive usage without alias or gateway double-counts", async () => {
		await seed();
		const result = await api<UnifiedSessionsStats>("/api/stats/sessions?range=24h");
		expect(result.total).toBe(6);
		expect(result.items.reduce((sum, session) => sum + session.requests, 0)).toBe(6);
		expect(result.items.reduce((sum, session) => sum + session.totalCost, 0)).toBe(9);
		expect(result.items.some(session => session.id.startsWith("gateway:"))).toBe(false);
		const root = result.items.find(session => session.id === "root")!;
		expect(result.items.filter(session => session.id === "root")).toHaveLength(1);
		expect(root).toMatchObject({
			source: "omp",
			origin: "transcript",
			origins: ["transcript", "ledger", "agentsview"],
			host: "local",
			agent: "omp",
			title: "Primary root title",
			parentSessionId: null,
			requests: 2,
			totalInputTokens: 100,
			totalOutputTokens: 20,
			totalCacheReadTokens: 10,
			totalCacheWriteTokens: 5,
			totalTokens: 135,
			totalCost: 2,
			pricedRequests: 2,
			unpricedRequests: 0,
			freeRequests: 0,
			noUsageRequests: 1,
			successfulRequests: 1,
			failedRequests: 0,
			abortedRequests: 1,
			toolCalls: 2,
			toolErrors: 1,
			models: ["model-a", "model-b"],
			routes: ["bifrost→team-gateway", "direct"],
			outcome: "success",
			health: { score: 92, grade: "A" },
		});
		expect(root.costProvenance).toEqual({
			source: 0,
			"catalog-public": 1,
			"catalog-gateway": 0,
			"catalog-free": 0,
			"no-usage": 1,
			"non-billable": 0,
			unpriced: 0,
		});
		expect(result.items.find(session => session.id === "child")).toMatchObject({
			requests: 1,
			successfulRequests: 0,
			failedRequests: 1,
			abortedRequests: 0,
		});
		for (const session of result.items) {
			expect(session.successfulRequests + session.failedRequests + session.abortedRequests).toBe(session.requests);
		}
		expect(result.items.find(session => session.id === "zero")).toMatchObject({
			requests: 0,
			totalTokens: 0,
			totalCost: 0,
			source: "agentsview",
			host: "mac",
			outcome: "abandoned",
		});
	});

	it("filters source, host, project, agent, model, provider and routes using matching canonical requests", async () => {
		const { projectId } = await seed();
		const omp = await api<UnifiedSessionsStats>("/api/stats/sessions?range=24h&source=omp");
		expect(omp.items.map(session => session.id).sort()).toEqual(["child", "other", "root"]);
		expect(omp.items.reduce((sum, session) => sum + session.requests, 0)).toBe(4);
		const av = await api<UnifiedSessionsStats>("/api/stats/sessions?range=24h&source=agentsview");
		expect(av.items.map(session => session.id).sort()).toEqual(["av-one", "zero"]);
		expect(
			(await api<UnifiedSessionsStats>("/api/stats/sessions?host=WINDOWS&agent=Scout")).items.map(
				session => session.id,
			),
		).toEqual(["child"]);
		const project = await api<UnifiedSessionsStats>(`/api/stats/sessions?project=${encodeURIComponent(projectId)}`);
		expect(project.items.map(session => session.id).sort()).toEqual(["av-one", "child", "gateway-real", "root"]);
		expect(
			(await api<UnifiedSessionsStats>("/api/stats/sessions?project=unknown")).items.map(session => session.id),
		).toEqual(["other"]);
		const matched = await api<UnifiedSessionsStats>(
			"/api/stats/sessions?source=omp&model=model-a&provider=provider-a&route=bifrost-%3Eteam-gateway",
		);
		expect(matched.items.map(session => [session.id, session.requests, session.totalCost]).sort()).toEqual([
			["child", 1, 3],
			["root", 1, 2],
		]);
		expect(matched.items.find(session => session.id === "root")).toMatchObject({
			models: ["model-a"],
			routes: ["bifrost→team-gateway"],
			toolCalls: 1,
			toolErrors: 1,
		});
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?model=model-a&provider=provider-b")).items).toEqual(
			[],
		);
		expect(
			(await api<UnifiedSessionsStats>("/api/stats/sessions?source=agentsview&route=direct")).items.map(
				session => session.id,
			),
		).toEqual(["av-one"]);
	});

	it("never shows a stored harness preamble when a better session name is known", async () => {
		const { database, now } = await seed();
		upsertSourceSession(database, "/sessions/root/Scout.Repo.jsonl", "boiler-child", {
			source: "omp",
			origin: "transcript",
			host: "local",
			parentSessionId: "root",
			title: "Complete assignment thoroughly:",
			startedAt: now - 1_000,
		});
		upsertSourceSession(database, "ledger:farm:boiler-root", "boiler-root", {
			source: "omp",
			origin: "ledger",
			host: "farm",
			title: "Complete assignment thoroughly:",
			startedAt: now - 1_000,
		});
		upsertSourceSession(database, "agentsview:boiler-root", "boiler-root", {
			source: "agentsview",
			origin: "agentsview",
			host: "farm",
			title: "Rename the importer",
			startedAt: now - 1_000,
		});
		const result = await api<UnifiedSessionsStats>("/api/stats/sessions?range=24h&limit=200");
		expect(result.items.find(session => session.id === "boiler-child")?.title).toBe("Scout.Repo");
		expect(result.items.find(session => session.id === "boiler-root")?.title).toBe("Rename the importer");
		expect(
			(await api<UnifiedSessionsStats>("/api/stats/sessions?range=24h&q=scout.repo")).items.map(
				session => session.id,
			),
		).toEqual(["boiler-child"]);
	});

	it("narrows sessions to a tool and counts only that tool's calls, with the model filter", async () => {
		await seed();
		const read = await api<UnifiedSessionsStats>("/api/stats/sessions?tool=read&sort=toolErrors");
		expect(read.items.map(session => [session.id, session.toolCalls, session.toolErrors])).toEqual([["root", 1, 1]]);
		// Usage stays the session's own; only tool counts narrow.
		expect(read.items[0]).toMatchObject({ requests: 2, totalCost: 2 });
		const bashByModelA = await api<UnifiedSessionsStats>("/api/stats/sessions?tool=bash&model=model-a");
		expect(bashByModelA.items).toEqual([]);
		const bashByModelB = await api<UnifiedSessionsStats>("/api/stats/sessions?tool=bash&model=model-b");
		expect(bashByModelB.items.map(session => [session.id, session.toolCalls, session.toolErrors])).toEqual([
			["root", 1, 0],
		]);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?tool=read,bash")).items[0]).toMatchObject({
			id: "root",
			toolCalls: 2,
			toolErrors: 1,
		});
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?tool=missing")).total).toBe(0);
	});

	it("uses bounded literal title search, stable sorting and pagination with the existing range default", async () => {
		await seed();
		const first = await api<UnifiedSessionsStats>("/api/stats/sessions?sort=cost&order=desc&limit=2&offset=1");
		expect(first).toMatchObject({ total: 6, limit: 2, offset: 1, hasMore: true });
		expect(first.items.map(session => session.id)).toEqual(["child", "root"]);
		const tail = await api<UnifiedSessionsStats>("/api/stats/sessions?sort=cost&order=desc&limit=2&offset=4");
		expect(tail.items.map(session => session.id)).toEqual(["other", "zero"]);
		expect(tail.hasMore).toBe(false);
		expect(
			(await api<UnifiedSessionsStats>("/api/stats/sessions?q=PRIMARY")).items.map(session => session.id),
		).toEqual(["root"]);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?q=%25%27%20OR%201%3D1")).total).toBe(0);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?range=all")).total).toBe(7);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?range=unknown")).total).toBe(6);
	});

	it("reflects database writes made after a cached session list and keeps per-request filters on that list", async () => {
		await seed();
		const before = await api<UnifiedSessionsStats>("/api/stats/sessions?range=all&limit=200");
		expect(before.items.map(session => session.id)).not.toContain("late-arrival");
		const database = await initDb();
		const now = Date.now();
		upsertSourceSession(database, "/sessions/late-arrival.jsonl", "late-arrival", {
			source: "omp",
			origin: "transcript",
			host: "local",
			agent: "omp",
			title: "Late arrival",
			startedAt: now - 30_000,
			endedAt: now - 10_000,
		});
		const after = await api<UnifiedSessionsStats>("/api/stats/sessions?range=all&limit=200");
		expect(after.total).toBe(before.total + 1);
		expect(after.items.map(session => session.id)).toContain("late-arrival");
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?range=all&host=nowhere")).total).toBe(0);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?range=all&q=late")).items.map(s => s.id)).toEqual([
			"late-arrival",
		]);
	});

	it("returns paginated metadata-only requests, tool failures, subagent tree and non-additive linked/retry/excluded observations", async () => {
		const { first, second } = await seed();
		const detail = await api<UnifiedSessionDetail>("/api/stats/sessions/omp%3Aroot?requestLimit=1&gatewayLimit=2");
		expect(detail.session).toMatchObject({
			id: "root",
			requests: 2,
			successfulRequests: 1,
			failedRequests: 0,
			abortedRequests: 1,
			totalCost: 2,
		});
		expect(detail.requests).toMatchObject({ total: 2, limit: 1, offset: 0, hasMore: true });
		expect(detail.requests.items[0]?.id).toBe(second);
		expect(detail.requests.items[0]).toMatchObject({
			costProvenance: "no-usage",
			totalCost: 0,
			unpriced: false,
			stopReason: "aborted",
			modelSelector: null,
		});
		expect(detail.subagentTree.children.map(child => child.session.id)).toEqual(["child"]);
		expect(detail.subagentTree.children[0]?.session).toMatchObject({
			host: "windows",
			parentSessionId: "root",
			requests: 1,
		});
		expect(detail.cycleSessionIds).toEqual([]);
		expect(detail.tools).toEqual([
			{ tool: "bash", calls: 1, errors: 0, pending: 1, duration: null },
			{ tool: "read", calls: 1, errors: 1, pending: 0, duration: 50 },
		]);
		expect(detail.gateway).toMatchObject({ additive: false, total: 3, limit: 2, hasMore: true });
		expect(detail.gateway.items.map(row => [row.id, row.additive, row.accountingStatus])).toEqual([
			["primary", false, "linked"],
			["retry", false, "retry"],
		]);
		expect(detail.session.agentsView).toMatchObject({
			message_count: 50,
			outcome_confidence: 0.95,
			tool_failure_signal_count: 3,
			compaction_count: 2,
			labels: { team: "backend" },
		});
		expect(detail.session.metadata).toMatchObject({
			model_selector: "bifrost/team-gateway/model-b",
			initial_model_selector: "bifrost/team-gateway/model-a",
			model_selectors: ["bifrost/team-gateway/model-a", "bifrost/team-gateway/model-b"],
			producer_hostname: "local.internal",
			supervisor_job_id: "job-root",
			root_session_id: "root",
			supervisor_status: "finished",
		});
		const encoded = JSON.stringify(detail);
		expect(encoded).not.toContain("SECRET");
		for (const field of ["first_message", "messages", "prompt", "output", "arguments", "errorMessage"])
			expect(Object.hasOwn(detail.requests.items[0]!, field)).toBe(false);
		const next = await api<UnifiedSessionDetail>(
			"/api/stats/sessions/root?requestLimit=1&requestOffset=1&gatewayLimit=2&gatewayOffset=2",
		);
		expect(next.requests.items[0]).toMatchObject({
			id: first,
			gatewayRequestIds: ["primary", "retry"],
			model: "model-a",
			modelSelector: "bifrost/team-gateway/model-a",
		});
		expect(next.gateway.items.map(row => row.id)).toEqual(["excluded"]);
	});

	it("attributes gateway filters through canonical owners and never adds retry costs", async () => {
		await seed();
		const detail = await api<UnifiedSessionDetail>(
			"/api/stats/sessions/root?source=omp&model=model-a&provider=provider-a&route=bifrost-%3Eteam-gateway",
		);
		expect(detail.session).toMatchObject({ requests: 1, totalCost: 2, totalTokens: 135 });
		expect(detail.gateway.items.map(row => [row.id, row.source])).toEqual([
			["primary", "omp"],
			["retry", "omp"],
		]);
		expect(detail.gateway.items.reduce((sum, row) => sum + (row.cost ?? 0), 0)).toBe(1500);
		expect(detail.requests.total).toBe(1);
	});

	it("omits cyclic tree edges rather than recursing or producing circular JSON", async () => {
		const { database } = await seed();
		database.query("UPDATE source_sessions SET parent_session_id='child' WHERE session_id='root'").run();
		const detail = await api<UnifiedSessionDetail>("/api/stats/sessions/root");
		expect(detail.cycleSessionIds).toEqual(["root"]);
		expect(detail.subagentTree.children[0]?.children).toEqual([]);
	});

	it("rolls up canonical remote projects across hosts/worktrees exactly once, including metadata-only sessions", async () => {
		const { projectId } = await seed();
		const projects = await api<UnifiedProjectsStats>("/api/stats/projects?sort=cost&order=desc");
		expect(projects.total).toBe(3);
		const repository = projects.items.find(project => project.project.id === projectId)!;
		expect(repository).toMatchObject({
			project: { id: projectId, name: "repo", cwd: null, gitRoot: null },
			sessions: 4,
			rootSessions: 3,
			subagentSessions: 1,
			hosts: ["local", "mac", "windows"],
			requests: 5,
			successfulRequests: 3,
			failedRequests: 1,
			abortedRequests: 1,
			totalCost: 9,
			pricedRequests: 5,
			unpricedRequests: 0,
			noUsageRequests: 2,
			toolCalls: 2,
			toolErrors: 1,
		});
		expect(repository.cwds).toEqual(["/Users/dev/shared", "/work/repo/packages/stats", "C:/work/repo-feature"]);
		expect(repository.topModels).toEqual([
			{ model: "model-a", requests: 4 },
			{ model: "model-b", requests: 1 },
		]);
		expect(projects.items.reduce((sum, project) => sum + project.requests, 0)).toBe(6);
		expect(projects.items.some(project => JSON.stringify(project).includes("NOT A PROJECT"))).toBe(false);
		const local = await api<UnifiedProjectsStats>("/api/stats/projects?host=windows&source=omp");
		expect(local.items).toHaveLength(1);
		expect(local.items[0]).toMatchObject({ sessions: 1, requests: 1, totalCost: 3 });
		expect(local.items[0]?.topModels).toEqual([{ model: "model-a", requests: 1 }]);
		const one = await api<UnifiedProjectsStats>("/api/stats/projects?limit=1&offset=1&sort=cost");
		expect(one).toMatchObject({ total: 3, offset: 1, limit: 1, hasMore: true });
	});

	it("separates identical path-only projects on unrelated hosts and preserves unmapped explicit inference IDs without invented names", async () => {
		const { database, now } = await seed();
		for (const host of ["farm", "business"])
			upsertSourceSession(database, `ledger:${host}:path-${host}`, `path-${host}`, {
				source: "omp",
				origin: "ledger",
				host,
				cwd: "/same/path",
				startedAt: now,
			});
		const opaque = "f".repeat(40);
		upsertSourceSession(database, "bifrost:opaque", "opaque-session", {
			source: "gateway",
			origin: "gateway",
			host: "farm",
			project: opaque,
			metadata: { inference_project: opaque },
			startedAt: now,
		});
		const projects = await api<UnifiedProjectsStats>("/api/stats/projects?range=all");
		expect(
			projects.items
				.filter(project => project.project.name === "path")
				.map(project => project.project.id)
				.sort(),
		).toEqual(["path:business:/same/path", "path:farm:/same/path"]);
		const detail = await api<UnifiedSessionDetail>("/api/stats/sessions/opaque-session");
		expect(detail.session.project).toEqual({
			id: `inference:${opaque}`,
			name: null,
			cwd: null,
			gitRoot: null,
			gitRemote: null,
		});
		expect(detail.session.metadata.inference_project).toBe(opaque);
	});

	it("resolves observed cached/non-VCS project aliases only within their factual host", async () => {
		const { database, now } = await seed();
		const alias = "observed-cache-project-key";
		upsertSourceSession(database, "ledger:farm:known-path", "known-path", {
			source: "omp",
			origin: "ledger",
			host: "farm",
			cwd: "/same/path",
			metadata: { inference_project: alias },
			startedAt: now,
		});
		for (const host of ["farm", "business"]) {
			upsertSourceSession(database, `bifrost:path-${host}`, `gateway-path-${host}`, {
				source: "gateway",
				origin: "gateway",
				host,
				project: alias,
				metadata: { inference_project: alias },
				startedAt: now,
			});
		}
		const local = await api<UnifiedSessionDetail>("/api/stats/sessions/gateway-path-farm");
		const remote = await api<UnifiedSessionDetail>("/api/stats/sessions/gateway-path-business");
		expect(local.session.project).toMatchObject({ id: "path:farm:/same/path", name: "path", cwd: null });
		expect(remote.session.project).toEqual({
			id: `inference:${alias}`,
			name: null,
			cwd: null,
			gitRoot: null,
			gitRemote: null,
		});
	});

	it("respects persisted root-alias identities without inventing session remotes or roots", async () => {
		const database = await initDb();
		const now = Date.now();
		upsertSourceSession(database, "ledger:farm:mapped", "mapped", {
			source: "omp",
			origin: "ledger",
			host: "farm",
			title: "Mapped session",
			cwd: "/shared/checkout/packages/stats",
			startedAt: now,
		});
		upsertSourceSession(database, "ledger:farm:anchor", "anchor", {
			source: "omp",
			origin: "ledger",
			host: "farm",
			title: "Remote anchor",
			cwd: "/shared/checkout",
			gitRoot: "/shared/checkout",
			gitRemote: "https://github.com/owner/repo.git",
			startedAt: now,
		});
		database
			.query(
				"UPDATE source_sessions SET project_id='git:github.com/owner/repo', project_name='repo' WHERE session_id='mapped'",
			)
			.run();
		const detail = await api<UnifiedSessionDetail>("/api/stats/sessions/mapped");
		expect(detail.session.project).toEqual({
			id: "git:github.com/owner/repo",
			name: "repo",
			cwd: "/shared/checkout/packages/stats",
			gitRoot: null,
			gitRemote: null,
		});
		const projects = await api<UnifiedProjectsStats>("/api/stats/projects");
		expect(projects.total).toBe(1);
		expect(projects.items[0]).toMatchObject({
			sessions: 2,
			project: { id: "git:github.com/owner/repo", name: "repo", gitRemote: "https://github.com/owner/repo" },
		});
		const filtered = await api<UnifiedProjectsStats>("/api/stats/projects?q=Mapped");
		expect(filtered.items[0]).toMatchObject({
			sessions: 1,
			project: { id: "git:github.com/owner/repo", gitRoot: null, gitRemote: "https://github.com/owner/repo" },
		});
	});

	it("lists all standalone Supervisor UUIDs with factual metadata, trees and projects but no observed usage", async () => {
		const database = await initDb();
		const now = Date.now();
		const root = SUPERVISOR_IDS[0];
		const cases = [
			{ id: root, host: "mac", cwd: "/Users/dev/supervisor", parent: null, machine: "mac" },
			{ id: SUPERVISOR_IDS[1], host: "windows", cwd: "C:/work/supervisor", parent: null, machine: "windows" },
			{ id: SUPERVISOR_IDS[2], host: "mac", cwd: "/Users/dev/supervisor", parent: root, machine: "mac" },
			{ id: SUPERVISOR_IDS[3], host: "controller", cwd: "/work/supervisor", parent: null, machine: "controller" },
			{ id: SUPERVISOR_IDS[4], host: "controller", cwd: null, parent: null, machine: "controller" },
			{ id: SUPERVISOR_IDS[5], host: "farm", cwd: "/work/supervisor", parent: null, machine: "worker1" },
		];
		const rows = cases.map((item, index) =>
			supervisorRow(item.id, now, {
				host: item.host,
				cwd: item.cwd,
				parent_session_id: item.parent,
				title: index === 4 ? null : `Supervisor ${index} ${"x".repeat(210)}`,
				prompt: "SECRET synthetic prompt",
				report: "SECRET synthetic report",
				first_message: "SECRET synthetic first message",
				metadata: {
					supervisor_machine: item.machine,
					root_session_id: item.parent ?? item.id,
					model_selector: "bifrost/team-gateway/recorded-model",
					report: "SECRET synthetic metadata report",
				},
			}),
		);
		rows.push(supervisorRow("01a0ffe7-unknown", now), supervisorRow("", now), {
			schema_version: 1,
			kind: "session",
			host: "mac",
		});
		const directory = await publishSource("supervisor", rows);
		await syncExternalSources(database, { directory, now });
		const result = await api<UnifiedSessionsStats>("/api/stats/sessions?range=24h");
		expect(result.total).toBe(6);
		expect(result.items.map(session => session.id).sort()).toEqual([...SUPERVISOR_IDS].sort());
		for (const item of cases) {
			const session = result.items.find(session => session.id === item.id)!;
			expect(session).toMatchObject({
				source: "omp",
				sources: [],
				origin: "supervisor",
				origins: ["supervisor"],
				host: item.host,
				agent: "omp",
				parentSessionId: item.parent,
				project: { cwd: item.cwd, gitRoot: null, gitRemote: null },
				startedAt: now - 60_000,
				endedAt: now - 1_000,
				duration: 59_000,
				requests: 0,
				totalTokens: 0,
				totalCost: 0,
				estimatedRequests: 0,
				unknownTokenRequests: 0,
				noUsageRequests: 0,
				toolCalls: 0,
				models: [],
				providers: [],
				routes: [],
				agentsView: null,
				metadata: {
					supervisor_only: true,
					supervisor_job_id: `job-${item.id}`,
					supervisor_job_ids: [`job-${item.id}`],
					supervisor_machine: item.machine,
					supervisor_status: "finished",
					root_session_id: item.parent ?? item.id,
					transcript_fidelity: "supervisor-metadata",
					model_selector: "bifrost/team-gateway/recorded-model",
				},
			});
			expect(session.title?.length ?? 0).toBe(item.cwd === null ? 0 : 200);
			expect(session.costProvenance).toEqual({
				source: 0,
				"catalog-public": 0,
				"catalog-gateway": 0,
				"catalog-free": 0,
				"no-usage": 0,
				"non-billable": 0,
				unpriced: 0,
			});
		}
		expect(JSON.stringify(result)).not.toContain("SECRET");
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?host=controller")).total).toBe(2);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?source=agentsview")).total).toBe(0);
		expect((await api<UnifiedSessionsStats>("/api/stats/sessions?model=recorded-model")).total).toBe(0);
		const detail = await api<UnifiedSessionDetail>(`/api/stats/sessions/omp%3A${root}`);
		expect(detail.requests).toMatchObject({ total: 0, items: [] });
		expect(detail.tools).toEqual([]);
		expect(detail.gateway).toMatchObject({ total: 0, items: [], additive: false });
		expect(detail.subagentTree.children.map(child => child.session.id)).toEqual([SUPERVISOR_IDS[2]]);
		const projects = await api<UnifiedProjectsStats>("/api/stats/projects?source=omp");
		expect(projects.total).toBe(5);
		expect(projects.items.reduce((sum, project) => sum + project.sessions, 0)).toBe(6);
		expect(projects.items.reduce((sum, project) => sum + project.requests, 0)).toBe(0);
		expect(projects.items.reduce((sum, project) => sum + project.totalCost, 0)).toBe(0);
		expect(projects.items.find(project => project.project.id === "path:mac:/Users/dev/supervisor")).toMatchObject({
			sessions: 2,
			rootSessions: 1,
			subagentSessions: 1,
		});
		expect(projects.items.find(project => project.project.id === null)?.project).toEqual({
			id: null,
			name: null,
			cwd: null,
			gitRoot: null,
			gitRemote: null,
		});
		for (const id of ["01a0ffe7-unknown", "01a00000-0000-7000-8000-000000000000"]) {
			expect((await handleApi(new Request(`http://stats.test/api/stats/sessions/${id}`))).status).toBe(404);
		}
	});

	for (const supervisorFirst of [true, false]) {
		it(`keeps AgentsView authoritative when Supervisor metadata is ingested ${supervisorFirst ? "first" : "last"}`, async () => {
			const database = await initDb();
			const now = Date.now();
			const [known, missing, parent, wrongParent] = SUPERVISOR_IDS;
			const supervisor = [
				supervisorRow(known, now, {
					host: "controller",
					title: "Wrong Supervisor title",
					cwd: "/wrong-supervisor",
					parent_session_id: wrongParent,
					started_at: now - 120_000,
					ended_at: now,
					metadata: { root_session_id: parent, model_selector: "wrong-supervisor-selector" },
				}),
				supervisorRow(missing, now, {
					title: "Supervisor fills missing title",
					cwd: "/Users/dev/fill",
					parent_session_id: parent,
					metadata: { root_session_id: parent, model_selector: "recorded-missing-selector" },
				}),
			];
			const agentsview: FixtureRow[] = [
				{
					kind: "session",
					session_id: `omp:${known}`,
					host: "mac",
					agent: "omp",
					title: "Observed AV title",
					cwd: "/Users/dev/actual",
					parent_session_id: parent,
					started_at: now - 30_000,
					ended_at: now - 5_000,
					metadata: { model_selector: "known-av-selector", transcript_fidelity: "row-level" },
				},
				{
					kind: "session",
					session_id: `omp:${missing}`,
					host: "mac",
					agent: "omp",
				},
				...[known, missing].map(id => ({
					kind: "message",
					session_id: `omp:${id}`,
					host: "mac",
					agent: "omp",
					entry_id: "observed",
					timestamp: now - 5_000,
					provider: "fixture-provider",
					model: "fixture-model",
					input_tokens: 100,
					output_tokens: 20,
					cache_read_tokens: 10,
					cache_write_tokens: 5,
					total_tokens: 135,
					cost: 2,
					stop_reason: "stop",
				})),
			];
			const sourceRows = { supervisor, agentsview };
			const order: ("supervisor" | "agentsview")[] = supervisorFirst
				? ["supervisor", "agentsview"]
				: ["agentsview", "supervisor"];
			for (const source of order) {
				const directory = await publishSource(source, sourceRows[source]);
				await syncExternalSources(database, { directory, now });
			}
			const result = await api<UnifiedSessionsStats>("/api/stats/sessions");
			expect(result.total).toBe(2);
			expect(result.items.reduce((sum, session) => sum + session.requests, 0)).toBe(2);
			expect(result.items.reduce((sum, session) => sum + session.totalTokens, 0)).toBe(270);
			expect(result.items.reduce((sum, session) => sum + session.totalCost, 0)).toBe(4);
			for (const session of result.items) {
				expect(session).toMatchObject({
					source: "agentsview",
					sources: ["agentsview"],
					origin: "agentsview",
					origins: ["agentsview", "supervisor"],
					host: "mac",
					parentSessionId: parent,
					startedAt: now - (session.id === known ? 30_000 : 5_000),
					endedAt: now - 5_000,
					requests: 1,
					totalTokens: 135,
					totalCost: 2,
					models: ["fixture-model"],
				});
				expect(Object.hasOwn(session.metadata, "supervisor_only")).toBe(false);
				expect(session.metadata.supervisor_job_id).toBe(`job-${session.id}`);
			}
			expect(result.items.find(session => session.id === known)).toMatchObject({
				title: "Observed AV title",
				project: { cwd: "/Users/dev/actual" },
				metadata: { model_selector: "known-av-selector", transcript_fidelity: "row-level" },
			});
			const filled = result.items.find(session => session.id === missing)!;
			expect(filled).toMatchObject({
				title: "Supervisor fills missing title",
				project: { cwd: "/Users/dev/fill" },
				metadata: { model_selector: "recorded-missing-selector" },
			});
			expect(Object.hasOwn(filled.metadata, "transcript_fidelity")).toBe(false);
			expect((await api<UnifiedSessionsStats>("/api/stats/sessions?source=omp")).total).toBe(0);
			const detail = await api<UnifiedSessionDetail>(`/api/stats/sessions/${known}`);
			expect(detail.requests).toMatchObject({ total: 1 });
			expect(detail.requests.items[0]).toMatchObject({ source: "agentsview", totalTokens: 135, totalCost: 2 });
			const projects = await api<UnifiedProjectsStats>("/api/stats/projects");
			expect(projects.items.reduce((sum, project) => sum + project.sessions, 0)).toBe(2);
			expect(projects.items.reduce((sum, project) => sum + project.requests, 0)).toBe(2);
			expect(projects.items.reduce((sum, project) => sum + project.totalCost, 0)).toBe(4);
		});
	}

	it("projects only allowlisted scalar and string-array Supervisor metadata without inferring unknown fields", async () => {
		const database = await initDb();
		const id = SUPERVISOR_IDS[0];
		upsertSourceSession(database, `supervisor:${id}`, id, {
			source: "omp",
			origin: "supervisor",
			title: "Metadata visibility",
			startedAt: Date.now(),
			metadata: {
				supervisor_only: true,
				supervisor_job_id: "job-visible",
				supervisor_job_ids: ["job-resume", { private: "SECRET synthetic nested payload" }],
				supervisor_machine: { private: "SECRET synthetic machine payload" },
				supervisor_status: { private: "SECRET synthetic status payload" },
				root_session_id: { private: "SECRET synthetic root payload" },
				transcript_fidelity: "supervisor-metadata",
				model_selector: { private: "SECRET synthetic selector payload" },
				initial_model_selector: "known-initial-selector",
				model_selectors: ["known-selector", { private: "SECRET synthetic array payload" }],
				producer_hostname: "SECRET forbidden producer",
				inference_project: "SECRET forbidden alias",
				purpose: "SECRET forbidden purpose",
				labels: { private: "SECRET forbidden labels" },
				prompt: "SECRET synthetic prompt",
				report: "SECRET synthetic report",
				captured_logs: "SECRET synthetic logs",
			},
		});
		const detail = await api<UnifiedSessionDetail>(`/api/stats/sessions/${id}`);
		expect(detail.session).toMatchObject({
			source: "omp",
			origin: "supervisor",
			host: "unknown",
			parentSessionId: null,
			project: { id: null, name: null, cwd: null, gitRoot: null, gitRemote: null },
			models: [],
			requests: 0,
			totalTokens: 0,
			totalCost: 0,
		});
		expect(detail.session.metadata).toEqual({
			initial_model_selector: "known-initial-selector",
			model_selectors: ["known-selector"],
			supervisor_only: true,
			supervisor_job_id: "job-visible",
			supervisor_job_ids: ["job-resume"],
			transcript_fidelity: "supervisor-metadata",
		});
		expect(JSON.stringify(detail)).not.toContain("SECRET");
	});

	for (const origin of ["transcript", "ledger"] as const) {
		for (const supervisorFirst of [true, false]) {
			it(`retains ${origin} ownership with Supervisor metadata registered ${supervisorFirst ? "first" : "last"}`, async () => {
				const database = await initDb();
				const now = Date.now();
				const id = SUPERVISOR_IDS[0];
				const wrongParent = SUPERVISOR_IDS[1];
				const sessionFile = origin === "transcript" ? "/sessions/authority.jsonl" : `ledger:windows:${id}`;
				const actual: SourceSessionMetadata = {
					source: "omp",
					origin,
					host: "windows",
					agent: "Actual Worker",
					title: "Actual session title",
					cwd: "C:/work/actual",
					startedAt: now - 30_000,
					endedAt: now - 5_000,
					metadata: { root_session_id: id, model_selector: "actual-selector" },
				};
				const supervisor: SourceSessionMetadata = {
					source: "omp",
					origin: "supervisor",
					host: "controller",
					title: "Wrong Supervisor title",
					cwd: "/wrong-supervisor",
					parentSessionId: wrongParent,
					startedAt: now - 120_000,
					endedAt: now,
					metadata: {
						supervisor_only: true,
						supervisor_job_id: "job-authority",
						supervisor_machine: "controller",
						root_session_id: wrongParent,
						transcript_fidelity: "supervisor-metadata",
						model_selector: "wrong-supervisor-selector",
					},
				};
				const registrations: [string, SourceSessionMetadata][] = [
					[sessionFile, actual],
					[`supervisor:${id}`, supervisor],
				];
				if (supervisorFirst) registrations.reverse();
				for (const [file, metadata] of registrations) upsertSourceSession(database, file, id, metadata);
				upsertSourceSession(database, `bifrost:authority-${origin}`, id, {
					source: "gateway",
					origin: "gateway",
					host: "local",
					title: "Wrong gateway title",
				});
				addMessage(database, sessionFile, "actual-request", now - 5_000, { cost: 3 });
				const result = await api<UnifiedSessionsStats>("/api/stats/sessions");
				expect(result.total).toBe(1);
				expect(result.items[0]).toMatchObject({
					id,
					source: "omp",
					sources: ["omp"],
					origin,
					origins: [origin, "supervisor", "gateway"],
					host: "windows",
					agentName: "Actual Worker",
					title: "Actual session title",
					parentSessionId: null,
					project: { id: "path:windows:c:/work/actual", cwd: "C:/work/actual", gitRoot: null, gitRemote: null },
					startedAt: now - 30_000,
					endedAt: now - 5_000,
					requests: 1,
					totalTokens: 135,
					totalCost: 3,
					metadata: {
						root_session_id: id,
						model_selector: "actual-selector",
						supervisor_job_id: "job-authority",
						supervisor_machine: "controller",
					},
				});
				expect(Object.hasOwn(result.items[0]!.metadata, "supervisor_only")).toBe(false);
				expect(Object.hasOwn(result.items[0]!.metadata, "transcript_fidelity")).toBe(false);
				const detail = await api<UnifiedSessionDetail>(`/api/stats/sessions/${id}`);
				expect(detail.requests).toMatchObject({ total: 1 });
				expect(detail.requests.items[0]).toMatchObject({ source: "omp", totalTokens: 135, totalCost: 3 });
				const projects = await api<UnifiedProjectsStats>("/api/stats/projects");
				expect(projects.items).toHaveLength(1);
				expect(projects.items[0]).toMatchObject({ sessions: 1, rootSessions: 1, requests: 1, totalCost: 3 });
			});
		}
	}

	it("returns clear validation errors and scoped not-found responses", async () => {
		await seed();
		for (const query of [
			"limit=0",
			"limit=201",
			"limit=1x",
			"offset=-1",
			"offset=1.2",
			"host=",
			"agent=",
			"model=",
			"provider=",
			"project=",
			"sort=DROP%20TABLE",
			"order=sideways",
			"requestLimit=201",
			"gatewayOffset=-2",
			`q=${"x".repeat(257)}`,
			"source=bogus",
			"route=",
		]) {
			const response = await handleApi(new Request(`http://stats.test/api/stats/sessions?${query}`));
			expect(response.status).toBe(400);
			expect(await response.json()).toHaveProperty("error");
		}
		for (const route of [
			"/api/stats/sessions/missing",
			"/api/stats/sessions/root?source=agentsview",
			"/api/stats/sessions/root?host=mac",
		]) {
			expect((await handleApi(new Request(`http://stats.test${route}`))).status).toBe(404);
		}
		expect((await handleApi(new Request("http://stats.test/api/stats/sessions/%ZZ"))).status).toBe(400);
		expect((await handleApi(new Request("http://stats.test/api/stats/projects", { method: "POST" }))).status).toBe(
			405,
		);
	});
});
