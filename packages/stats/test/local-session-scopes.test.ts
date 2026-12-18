import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { syncExternalSources } from "../src/sources/ingest";
import { registerLocalSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-header-scopes-");
const PARENT = "11111111-1111-4111-8111-111111111111";
const CHILD = "22222222-2222-4222-8222-222222222222";
const MOVED = "33333333-3333-4333-8333-333333333333";
const BASE = Date.parse("2026-10-25T12:00:00Z");

function tempRoot(): string {
	const directory = isolation.current();
	if (!directory) throw new Error("Missing isolated stats directory");
	return directory.path();
}

function localMessage(sessionFile: string): MessageStats {
	return {
		sessionFile,
		entryId: "local-entry",
		folder: "/work",
		model: "model-x",
		provider: "provider",
		api: "openai-completions",
		timestamp: BASE,
		duration: 1000,
		ttft: null,
		stopReason: "stop",
		errorMessage: null,
		agentType: "subagent",
		usage: {
			input: 100,
			output: 40,
			cacheRead: 60,
			cacheWrite: 0,
			totalTokens: 200,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		},
	};
}

async function spool(sessionId: string): Promise<string> {
	const directory = path.join(tempRoot(), "sources");
	await fs.mkdir(path.join(directory, "bifrost"), { recursive: true });
	await Bun.write(
		path.join(directory, "bifrost", "20261025.jsonl"),
		`${JSON.stringify({
			source_id: "request",
			timestamp: BASE + 1000,
			object_type: "chat_completion_stream",
			provider: "provider",
			model: "model-x",
			virtual_key_name: "header-fixture",
			session_id: sessionId,
			prompt_tokens: 160,
			completion_tokens: 40,
			total_tokens: 200,
			cache_read_tokens: 60,
			cache_write_tokens: 0,
			cost: 0.031,
			status: "success",
		})}\n`,
	);
	return directory;
}

async function movedTranscript(): Promise<string> {
	const file = path.join(tempRoot(), "transcripts", MOVED, "Worker.jsonl");
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(
		file,
		[
			{ type: "title", title: "Moved task transcript" },
			{
				type: "session",
				id: CHILD,
				timestamp: new Date(BASE).toISOString(),
				cwd: "/work",
				parentSession: `/original/${PARENT}.jsonl`,
				inferenceParentId: PARENT,
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n") + "\n",
	);
	return file;
}

describe("local transcript header scopes", () => {
	it("finds a session after prepended title metadata and retains its original parent scope after a move", async () => {
		const db = await initDb();
		const file = await movedTranscript();
		insertMessageStats([localMessage(file)]);
		await syncExternalSources(db, { directory: await spool(PARENT), now: BASE + 60 * 60_000 });

		expect(db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(file)).toEqual({
			session_id: CHILD,
		});
		expect(db.query("SELECT linked_message_id FROM gateway_requests").get()).toMatchObject({
			linked_message_id: expect.any(Number),
		});
		expect(db.query("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 1 });
	});

	it("repairs cached filename-only identities once without duplicating canonical usage", async () => {
		const db = await initDb();
		const file = await movedTranscript();
		insertMessageStats([localMessage(file)]);
		registerLocalSession(db, file, "Worker", [MOVED]);
		const directory = await spool(PARENT);
		await syncExternalSources(db, { directory, now: BASE + 60 * 60_000 });
		const linked = db.query("SELECT linked_message_id FROM gateway_requests").get();
		await syncExternalSources(db, { directory, now: BASE + 60 * 60_000 });

		expect(db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(file)).toEqual({
			session_id: CHILD,
		});
		expect(db.query("SELECT linked_message_id FROM gateway_requests").get()).toEqual(linked);
		expect(db.query("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 1 });
	});

	it("preserves an explicitly registered identity when its transcript is temporarily unavailable", async () => {
		const db = await initDb();
		const file = path.join(tempRoot(), "missing.jsonl");
		insertMessageStats([localMessage(file)]);
		registerLocalSession(db, file, CHILD);
		await syncExternalSources(db, { directory: await spool(CHILD), now: BASE + 60 * 60_000 });

		expect(db.query("SELECT session_id FROM source_sessions WHERE session_file = ?").get(file)).toEqual({
			session_id: CHILD,
		});
		expect(db.query("SELECT linked_message_id FROM gateway_requests").get()).toMatchObject({
			linked_message_id: expect.any(Number),
		});
	});
});
