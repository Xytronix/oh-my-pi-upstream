import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { closeDb, currentDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { StatsLive } from "@oh-my-pi/omp-stats/live";
import type { LiveStatus } from "@oh-my-pi/omp-stats/shared-types";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-live-ingest-");

function request(index: number, timestamp: number): MessageStats {
	return {
		sessionFile: `/tmp/live-ingest-${index % 50}.jsonl`,
		entryId: `live-ingest-${index}`,
		folder: "/work/a",
		model: "gpt-5",
		provider: "openai",
		api: "openai-responses",
		timestamp,
		duration: 2000,
		ttft: 300,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 60,
			cacheWrite: 0,
			totalTokens: 200,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		agentType: "main",
	};
}

function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("StatsLive ingest", () => {
	it("syncs on the ingest worker while the server thread keeps answering", async () => {
		await initDb();
		const now = Date.now();
		insertMessageStats(Array.from({ length: 20_000 }, (_, index) => request(index, now - index * 1000)));
		// A changed pricing catalog makes the sync reprice every stored request.
		const writer = new Database(getStatsDbPath());
		writer.run("DELETE FROM meta WHERE key = 'request_pricing_fingerprint'");
		writer.close();
		closeDb();

		const live = new StatsLive();
		const { promise: synced, resolve } = Promise.withResolvers<LiveStatus>();
		const unsubscribe = live.subscribe(status => {
			if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== null) resolve(status);
			if (status.sync.phase === "error") resolve(status);
		});
		try {
			let done = false;
			void synced.then(() => {
				done = true;
			});
			live.requestSync();
			let longestTurn = 0;
			let last = performance.now();
			while (!done) {
				await nextTurn();
				const now = performance.now();
				longestTurn = Math.max(longestTurn, now - last);
				last = now;
			}
			expect((await synced).sync.error).toBeNull();
			// The server thread never opened the database to ingest; it stayed free to answer.
			expect(currentDb()).toBeNull();
			expect(longestTurn).toBeLessThan(250);
			const reader = new Database(getStatsDbPath(), { readonly: true });
			expect(reader.query("SELECT value FROM meta WHERE key = 'request_pricing_fingerprint'").get()).not.toBeNull();
			reader.close();
		} finally {
			unsubscribe();
			live.stop();
		}
	}, 60_000);
});
