import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as stats from "@oh-my-pi/omp-stats";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getJournaledGatewayPolicy } from "@oh-my-pi/omp-stats/sources/journaled";
import { registerLocalSession } from "@oh-my-pi/omp-stats/sources/schema";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "../../stats/test/helpers/temp-agent";
import { runStatsCommand } from "../src/cli/stats-cli";
import { orderedSettings } from "../src/config/all-settings";
import { cfgStatsJournaledGatewayClients } from "../src/config/fork-settings";
import { lookup } from "../src/config/registry";
import { Settings } from "../src/config/settings";
import { loadDailyActivity, loadWrappedReport } from "../src/stats/activity-client";

const isolation = installStatsTestIsolation("@omp-stats-journaled-setting-");
const ENV_KEY = "PI_STATS_JOURNALED_GATEWAY_CLIENTS";
const HOUR = 60 * 60_000;
let previousPolicy: string | undefined;

beforeEach(() => {
	previousPolicy = process.env[ENV_KEY];
	delete process.env[ENV_KEY];
});

afterEach(() => {
	vi.restoreAllMocks();
	if (previousPolicy === undefined) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = previousPolicy;
});

async function loadConfigured(value = "Configured,!Auto"): Promise<Settings> {
	const cwd = isolation.current()!.join("project");
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(
		path.join(getAgentDir(), "config.yml"),
		`stats:\n  journaledGatewayClients: ${JSON.stringify(value)}\n`,
	);
	return Settings.loadReadOnly({ cwd, agentDir: getAgentDir() });
}

function seedGateway(
	db: Database,
	id: string,
	client: string,
	timestamp: number,
	linkedId: number | null = null,
): void {
	db.query(`INSERT INTO gateway_requests (
		source_id, timestamp, object_type, request_class, provider, model, virtual_key_name, session_id,
		prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens,
		cost, latency, status, stop_reason, linked_message_id, accounting_status, needs_reconcile, ingested_at
	) VALUES (?, ?, 'chat_completion', 'chat', 'settings-provider', 'settings-model', ?, ?,
		150, 40, 190, 30, 20, 0.5, 2000, 'success', 'stop', ?, ?, ?, ?)`).run(
		id,
		timestamp,
		client,
		`scope:${id}`,
		linkedId,
		linkedId === null ? "pending" : "linked",
		linkedId === null ? 1 : 0,
		Date.now(),
	);
}

function seedAutomaticEvidence(db: Database, now: number): void {
	for (let index = 0; index < 20; index++) {
		const id = `auto:${index}`;
		const record: MessageStats = {
			sessionFile: isolation.current()!.join("evidence", `${id}.jsonl`),
			entryId: id,
			folder: "/settings-test",
			model: "settings-model",
			provider: "settings-provider",
			api: "openai-responses",
			timestamp: now - HOUR,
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
		registerLocalSession(db, record.sessionFile, `scope:${id}`);
		insertMessageStats([record]);
		const linked = db
			.query<{ id: number }, [string, string]>("SELECT id FROM messages WHERE session_file = ? AND entry_id = ?")
			.get(record.sessionFile, id)!;
		seedGateway(db, id, "Auto", record.timestamp, linked.id);
	}
}

function accountingStatus(db: Database, id: string): string {
	return db
		.query<{ accounting_status: string }, [string]>(
			"SELECT accounting_status FROM gateway_requests WHERE source_id = ?",
		)
		.get(id)!.accounting_status;
}

describe("stats.journaledGatewayClients", () => {
	it("registers a typed empty-string default in the existing settings domain", () => {
		expect(lookup("stats.journaledGatewayClients")).toBe(cfgStatsJournaledGatewayClients);
		expect(orderedSettings()).toContain(cfgStatsJournaledGatewayClients);
		expect(cfgStatsJournaledGatewayClients.definition.type).toBe("string");
		expect(cfgStatsJournaledGatewayClients.get(Settings.isolated())).toBe("");
	});

	it("loads the nested config.yml key without a separate parser", async () => {
		const settings = await loadConfigured();
		expect(cfgStatsJournaledGatewayClients.get(settings)).toBe("Configured,!Auto");
		expect(cfgStatsJournaledGatewayClients.provenance(settings)).toBe("global");
	});

	it.each([
		{ name: "setting", env: undefined, included: ["Configured"], excluded: ["Auto", "FromEnv"] },
		{ name: "environment", env: "FromEnv,!Configured", included: ["Auto", "FromEnv"], excluded: ["Configured"] },
		{ name: "defined-empty environment", env: "", included: ["Auto"], excluded: ["Configured", "FromEnv"] },
	])("applies $name over lower-priority directives while preserving auto", async ({ env, included, excluded }) => {
		const settings = await loadConfigured();
		const db = await initDb();
		const now = Date.now();
		seedAutomaticEvidence(db, now);
		if (env !== undefined) process.env[ENV_KEY] = env;
		const policy = getJournaledGatewayPolicy(db, { now, config: cfgStatsJournaledGatewayClients.get(settings) });
		for (const client of included) expect(policy.clients.has(client)).toBe(true);
		for (const client of excluded) expect(policy.clients.has(client)).toBe(false);
	});

	it("uses automatic evidence when both environment and setting are absent", async () => {
		const db = await initDb();
		const now = Date.now();
		seedAutomaticEvidence(db, now);
		const policy = getJournaledGatewayPolicy(db, {
			now,
			config: cfgStatsJournaledGatewayClients.get(Settings.isolated()),
		});
		expect(policy.clients.has("Auto")).toBe(true);
		expect(policy.decisions.get("Auto")?.source).toBe("auto");
	});

	it("retains the explicit programmatic override above the environment", async () => {
		process.env[ENV_KEY] = "FromEnv,!Programmatic";
		const policy = getJournaledGatewayPolicy(await initDb(), { config: "Programmatic,!FromEnv" });
		expect(policy.clients.has("Programmatic")).toBe(true);
		expect(policy.clients.has("FromEnv")).toBe(false);
	});

	it.each(["summary", "json"] as const)("forwards config into the direct --%s sync", async report => {
		const settings = await loadConfigured();
		vi.spyOn(Settings, "loadReadOnly").mockResolvedValue(settings);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const sync = vi.spyOn(stats, "syncAllSessions");
		const db = await initDb();
		seedGateway(db, "report", "Configured", Date.now() - HOUR);

		await runStatsCommand({ port: 0, host: "127.0.0.1", json: report === "json", summary: report === "summary" });

		expect(sync).toHaveBeenCalledWith(expect.objectContaining({ journaledGatewayClients: "Configured,!Auto" }));
		expect(accountingStatus(db, "report")).toBe("unjournaled");
	});

	it("passes the resolved setting into dashboard startup", async () => {
		const settings = await loadConfigured();
		vi.spyOn(Settings, "loadReadOnly").mockResolvedValue(settings);
		const stopped = new Error("capture startup options");
		const start = vi.spyOn(stats, "startServer").mockRejectedValue(stopped);

		await expect(runStatsCommand({ port: 0, host: "127.0.0.1", json: false, summary: false })).rejects.toBe(stopped);

		expect(start).toHaveBeenCalledWith(
			0,
			"127.0.0.1",
			expect.objectContaining({ journaledGatewayClients: "Configured,!Auto" }),
		);
	});

	it.each([
		{ config: "Configured", expected: "unjournaled" },
		{ config: "", expected: "gateway" },
	])("preserves activity-worker directives '$config' across IPC", async ({ config, expected }) => {
		process.env[ENV_KEY] = "Configured";
		const db = await initDb();
		seedGateway(db, "activity", "Configured", Date.now() - HOUR);
		let pushes = 0;
		await loadDailyActivity(
			() => {
				pushes++;
			},
			undefined,
			config,
		);

		// The cached paint, then the synced one.
		expect(pushes).toBe(2);
		expect(accountingStatus(db, "activity")).toBe(expected);
	});

	it.each([
		{ config: "Configured", env: undefined, expected: "unjournaled" },
		{ config: "", env: "Configured", expected: "gateway" },
	])("preserves the Wrapped sync's directives '$config' across IPC", async ({ config, env, expected }) => {
		if (env !== undefined) process.env[ENV_KEY] = env;
		const db = await initDb();
		seedGateway(db, "wrapped", "Configured", Date.now() - HOUR);

		await loadWrappedReport(new Date().getFullYear(), undefined, config);

		expect(accountingStatus(db, "wrapped")).toBe(expected);
	});
});
