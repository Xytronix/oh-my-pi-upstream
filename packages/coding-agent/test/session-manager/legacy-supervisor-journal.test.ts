import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { collapseSupervisorCursorRuns } from "@oh-my-pi/pi-coding-agent/session/supervisor-journal-legacy";
import { getAgentDir, isRecord, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

/**
 * Three consecutive cursor-only checkpoints of one job, as omp before checkpoint coalescing journaled
 * them once per poll (taken from a real session; tool output and host names redacted).
 */
const RUN: FileEntry[] = fs
	.readFileSync(path.join(import.meta.dir, "fixtures", "legacy-supervisor-cursor-run.jsonl"), "utf8")
	.trim()
	.split("\n")
	.map(line => JSON.parse(line));
const AT = "2026-11-12T22:40:00.000Z";

function session(extra: FileEntry[] = []): FileEntry[] {
	const [first, ...rest] = structuredClone(RUN);
	return [
		{ type: "session", version: 3, id: "00000000-0000-7000-8000-000000000001", timestamp: AT, cwd: "/tmp" },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: AT,
			message: { role: "user", content: "go", timestamp: 1 },
		},
		{ type: "message", id: "a1", parentId: "u1", timestamp: AT, message: makeAssistantMessage() },
		{ ...first!, parentId: "a1" } as FileEntry,
		...rest,
		...extra,
		{
			type: "message",
			id: "u2",
			parentId: extra.at(-1)?.id ?? RUN.at(-1)!.id,
			timestamp: AT,
			message: { role: "user", content: "next", timestamp: 2 },
		},
	];
}

function checkpoints(entries: readonly FileEntry[]): Record<string, unknown>[] {
	return entries.flatMap(entry =>
		entry.type === "custom" && isRecord(entry.data) && isRecord(entry.data.checkpoint) ? [entry.data.checkpoint] : [],
	);
}

describe("legacy Supervisor cursor-only checkpoints", () => {
	let tempDir: string;
	const originalAgentDir = getAgentDir();
	const originalAgentEnv = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-legacy-journal-"));
		setAgentDir(path.join(tempDir, "agent"));
	});

	afterEach(() => {
		setAgentDir(originalAgentDir);
		if (originalAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentEnv;
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("collapses a run into its last checkpoint on the first write, keeping the chain and the tree", async () => {
		const sessionDir = path.join(tempDir, "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = path.join(sessionDir, "legacy.jsonl");
		fs.writeFileSync(
			sessionFile,
			Bun.gzipSync(
				session()
					.map(entry => `${JSON.stringify(entry)}\n`)
					.join(""),
			),
		);

		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		resumed.appendMessage({ role: "user", content: "after resume", timestamp: 3 });
		await resumed.flush();
		await resumed.close();

		const entries = parseSessionEntries(fs.readFileSync(sessionFile, "utf8"));
		const last = (RUN.at(-1) as { data: { checkpoint: Record<string, unknown> } }).data.checkpoint;
		const first = (RUN[0] as { data: { checkpoint: Record<string, unknown> } }).data.checkpoint;
		expect(checkpoints(entries)).toEqual([{ ...last, fromCursor: first.fromCursor }]);
		const ids = new Set(entries.flatMap(entry => (entry.type === "session" ? [] : [entry.id])));
		for (const entry of entries)
			if (entry.type !== "session" && entry.parentId !== null) expect(ids.has(entry.parentId)).toBe(true);
		expect(entries.find(entry => entry.type !== "session" && entry.id === RUN.at(-1)!.id)).toMatchObject({
			parentId: "a1",
		});
	});

	it("keeps a checkpoint another entry names and chains the next one from it", () => {
		const middle = RUN[1]!;
		const entries = session([
			{
				type: "label",
				id: "l1",
				parentId: RUN.at(-1)!.id,
				timestamp: AT,
				targetId: middle.id,
				label: "here",
			} as FileEntry,
		]);
		expect(collapseSupervisorCursorRuns(entries)).toBe(1);
		const kept = checkpoints(entries);
		const cursors = RUN.map(
			entry => (entry as { data: { checkpoint: { fromCursor: number; cursor: number } } }).data.checkpoint,
		);
		expect(kept.map(checkpoint => [checkpoint.fromCursor, checkpoint.cursor])).toEqual([
			[cursors[0]!.fromCursor, cursors[1]!.cursor],
			[cursors[2]!.fromCursor, cursors[2]!.cursor],
		]);
		expect(entries.find(entry => entry.type !== "session" && entry.id === middle.id)).toMatchObject({
			parentId: "a1",
		});
	});
});
