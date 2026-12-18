/**
 * Contracts for gzip-content transcripts (`omp gc --compress` on Linux): a
 * transcript rewritten in place as gzip bytes under its own name syncs into the
 * same rows as its plain form, and trace/list reads see the same content.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { initDb } from "@oh-my-pi/omp-stats/db";
import { getSessionEntry } from "@oh-my-pi/omp-stats/parser";
import { buildSessionTrace, getTraceEntry, listSessionSummaries } from "@oh-my-pi/omp-stats/trace";
import { encodeGzipContent, getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-gzip-content-");

const T = Date.parse("2026-09-07T12:00:00Z");
const STEM = "2026-09-07T12-00-00-000Z_gzip";

const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function transcript(id: string): string {
	const entries: unknown[] = [
		{ type: "title", v: 1, title: `Title ${id}` },
		{ type: "session", version: 3, id, timestamp: new Date(T).toISOString(), cwd: "/tmp/gzip" },
	];
	for (let turn = 0; turn < 3; turn++) {
		const at = T + turn * 10_000;
		entries.push(
			{
				type: "message",
				id: `${id}-u${turn}`,
				timestamp: new Date(at).toISOString(),
				message: { role: "user", content: [{ type: "text", text: `please read ${turn}` }], timestamp: at },
			},
			{
				type: "message",
				id: `${id}-a${turn}`,
				timestamp: new Date(at + 1000).toISOString(),
				message: {
					role: "assistant",
					model: "gpt-5.4",
					provider: "openai",
					api: "openai-responses",
					stopReason: "toolUse",
					timestamp: at + 1000,
					usage,
					content: [{ type: "toolCall", id: `${id}-c${turn}`, name: "read", arguments: { path: "README.md" } }],
				},
			},
			{
				type: "message",
				id: `${id}-r${turn}`,
				timestamp: new Date(at + 2000).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: `${id}-c${turn}`,
					toolName: "read",
					isError: false,
					timestamp: at + 2000,
					content: [{ type: "text", text: "x".repeat(400) }],
				},
			},
		);
	}
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

async function writeSession(): Promise<{ root: string; child: string }> {
	const dir = path.join(getSessionsDir(), "--tmp--gzip--");
	const root = path.join(dir, `${STEM}.jsonl`);
	const child = path.join(dir, STEM, "0-Worker.jsonl");
	await fs.mkdir(path.dirname(child), { recursive: true });
	await Bun.write(root, transcript("root"));
	await Bun.write(child, transcript("child"));
	return { root, child };
}

/** What gc does: gzip content under the same name, new inode (temp + rename), mtime kept. */
async function compressInPlace(file: string): Promise<void> {
	const { atime, mtime } = await fs.stat(file);
	const temp = `${file}.gc-tmp`;
	await Bun.write(temp, encodeGzipContent(await fs.readFile(file)));
	await fs.utimes(temp, atime, mtime);
	await fs.rename(temp, file);
}

async function rows(): Promise<Record<string, unknown[]>> {
	const db = await initDb();
	return {
		messages: db
			.prepare(
				"SELECT session_file, entry_id, timestamp, model, total_tokens FROM messages ORDER BY session_file, entry_id",
			)
			.all(),
		users: db
			.prepare("SELECT session_file, entry_id, timestamp FROM user_messages ORDER BY session_file, entry_id")
			.all(),
		tools: db
			.prepare(
				"SELECT session_file, entry_id, tool_call_id, timestamp, result_chars, is_error FROM tool_calls ORDER BY session_file, tool_call_id",
			)
			.all(),
	};
}

describe("gzip-content transcripts", () => {
	it("re-syncs a transcript compressed in place into the same rows, without duplicates", async () => {
		const { root, child } = await writeSession();
		await syncAllSessions({ workers: 1 });
		const plain = await rows();
		expect(plain.messages).toHaveLength(6);
		expect(plain.users).toHaveLength(6);
		expect(plain.tools).toHaveLength(6);

		await compressInPlace(root);
		await compressInPlace(child);
		// gc's rename gives the files new inodes: the cursors reset and the reparse replaces the same rows.
		await syncAllSessions({ workers: 1 });
		expect(await rows()).toEqual(plain);

		// Unchanged compressed files are skipped and keep their rows.
		await syncAllSessions({ workers: 1 });
		expect(await rows()).toEqual(plain);

		// A touched compressed file is reparsed from its inflated content into the same rows.
		const later = new Date(T + 3_600_000);
		await fs.utimes(root, later, later);
		await syncAllSessions({ workers: 1 });
		expect(await rows()).toEqual(plain);
	});

	it("syncs a fresh compressed transcript into the rows of its plain form", async () => {
		const { root, child } = await writeSession();
		await syncAllSessions({ workers: 1 });
		const plain = await rows();

		const db = await initDb();
		for (const table of ["messages", "user_messages", "tool_calls", "file_offsets"])
			db.prepare(`DELETE FROM ${table}`).run();
		await compressInPlace(root);
		await compressInPlace(child);
		await syncAllSessions({ workers: 1 });
		expect(await rows()).toEqual(plain);
		expect(await getSessionEntry(root, "root-a1")).toMatchObject({ type: "message", id: "root-a1" });
	});

	it("reads traces, entries and list metadata of a compressed transcript like the plain one", async () => {
		const { root, child } = await writeSession();
		const { etag: _plainEtag, ...plainTrace } = await buildSessionTrace(root);
		const plainEntry = await getTraceEntry(child, "child-r2");
		const plainSummary = (await listSessionSummaries()).find(row => row.file === root);
		expect(plainSummary?.title).toBe("Title root");

		await compressInPlace(root);
		await compressInPlace(child);
		// A new mtime keeps the trace memo and metadata cache from answering for the plain file.
		const later = new Date(T + 3_600_000);
		await fs.utimes(root, later, later);
		const { etag: _etag, ...trace } = await buildSessionTrace(root);
		expect({ ...trace, mtimeMs: plainTrace.mtimeMs }).toEqual(plainTrace);
		expect(await getTraceEntry(child, "child-r2")).toEqual(plainEntry);
		const summary = (await listSessionSummaries()).find(row => row.file === root);
		expect(summary?.title).toBe("Title root");
		expect(summary?.folder).toBe(plainSummary?.folder);
	});
});
