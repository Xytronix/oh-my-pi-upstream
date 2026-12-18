import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getRecentRequests, initDb } from "@oh-my-pi/omp-stats/db";
import { statsLive } from "@oh-my-pi/omp-stats/live";
import { startServer } from "@oh-my-pi/omp-stats/server";
import type { LiveStatus } from "@oh-my-pi/omp-stats/shared-types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-live-start-");

function transcript(): string {
	const header = { type: "session", version: 3, id: "01a1dc40-0000-7000-8000-000000000001", cwd: "/tmp" };
	const message = {
		type: "message",
		id: "a1",
		timestamp: "2026-11-15T00:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			stopReason: "stop",
			timestamp: 0,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`;
}

describe("stats dashboard background ingest", () => {
	// Generous timeout: startServer builds the client bundle on a cold checkout.
	it("ingests transcripts after the server starts without any page connected", async () => {
		await Bun.write(path.join(getSessionsDir(), "--tmp--", "session.jsonl"), transcript());
		const { promise, resolve } = Promise.withResolvers<LiveStatus>();
		// Observe the singleton directly: no request ever reaches /api/events.
		const before = statsLive().status().sync.lastSyncedAt;
		const unsubscribe = statsLive().subscribe(status => {
			if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== before) resolve(status);
		});
		const server = await startServer(0, undefined, { ingest: true });
		try {
			const synced = await promise;
			expect(synced.sync.error).toBeNull();
			// Ingest commits on the worker's connection; read through this thread's own.
			await initDb();
			expect(getRecentRequests(10).map(request => request.model)).toEqual(["gpt-5.4"]);
		} finally {
			unsubscribe();
			server.stop();
		}
	}, 60_000);
});
