import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { initDb } from "@oh-my-pi/omp-stats/db";
import { StatsLive } from "@oh-my-pi/omp-stats/live";
import type { LiveStatus } from "@oh-my-pi/omp-stats/shared-types";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@omp-stats-journaled-background-");
const ENV_KEY = "PI_STATS_JOURNALED_GATEWAY_CLIENTS";
let previousPolicy: string | undefined;

beforeEach(() => {
	previousPolicy = process.env[ENV_KEY];
	delete process.env[ENV_KEY];
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	if (previousPolicy === undefined) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = previousPolicy;
});

function seedGateway(db: Database, id: string): void {
	db.query(`INSERT INTO gateway_requests (
		source_id, timestamp, object_type, request_class, provider, model, virtual_key_name,
		prompt_tokens, completion_tokens, total_tokens, cost, status, ingested_at
	) VALUES (?, ?, 'chat_completion', 'chat', 'settings-provider', 'settings-model', 'Configured',
		100, 20, 120, 0.5, 'success', ?)`).run(id, Date.now() - 60 * 60_000, Date.now());
}

function accountingStatus(db: Database, id: string): string {
	return db
		.query<{ accounting_status: string }, [string]>(
			"SELECT accounting_status FROM gateway_requests WHERE source_id = ?",
		)
		.get(id)!.accounting_status;
}

/** Subscribe before scheduling a sync so initial and periodic completions cannot race the listener. */
function nextSync(live: StatsLive): Promise<LiveStatus> {
	const before = live.status().sync.lastSyncedAt;
	const { promise, resolve, reject } = Promise.withResolvers<LiveStatus>();
	const unsubscribe = live.subscribe(status => {
		if (status.sync.phase === "error") {
			unsubscribe();
			reject(new Error(status.sync.error ?? "Stats sync failed"));
		} else if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== before) {
			unsubscribe();
			resolve(status);
		}
	});
	return promise;
}

describe("journaled gateway settings in live stats", () => {
	it("retains caller configuration through initial, watcher-style, and periodic syncs", async () => {
		vi.useFakeTimers();
		const db = await initDb();
		const live = new StatsLive();
		live.configure({ journaledGatewayClients: "Configured" });
		try {
			seedGateway(db, "initial");
			const initial = nextSync(live);
			live.start();
			await initial;
			expect(accountingStatus(db, "initial")).toBe("unjournaled");

			// A later API/server reuse without a policy must not clear the configured value.
			live.configure({});
			vi.advanceTimersByTime(1);
			seedGateway(db, "targeted");
			const targeted = nextSync(live);
			live.requestSync([]);
			await targeted;

			seedGateway(db, "periodic");
			const periodic = nextSync(live);
			vi.advanceTimersByTime(30 * 60_000);
			await periodic;
			expect(accountingStatus(db, "periodic")).toBe("unjournaled");
			// Watcher-style syncs leave reconciliation to the next full sync, which applies the retained policy.
			expect(accountingStatus(db, "targeted")).toBe("unjournaled");
			expect(accountingStatus(db, "initial")).toBe("unjournaled");
		} finally {
			live.stop();
		}
	});
});
