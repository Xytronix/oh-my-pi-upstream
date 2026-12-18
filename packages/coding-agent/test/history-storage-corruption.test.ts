import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const HISTORY_STORAGE_MODULE = path.resolve(import.meta.dir, "../src/session/history-storage.ts");

let tempDir: TempDir | null = null;

beforeEach(() => {
	HistoryStorage.close();
});

afterEach(async () => {
	HistoryStorage.close();
	await tempDir?.remove().catch(() => {});
	tempDir = null;
});

function integrity(dbPath: string): string[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
			.all()
			.map(row => row.integrity_check);
	} finally {
		db.close();
	}
}

it("keeps history intact when this process closes a descriptor of the store while peers write", async () => {
	tempDir = TempDir.createSync("@omp-history-lock-cancel-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await storage.add("seed prompt");

	for (let round = 0; round < 4; round++) {
		// What in-process grep/read tools do when they scan the agent directory:
		// closing any descriptor of a file drops every POSIX lock the process holds on it.
		for (const suffix of ["", "-shm"]) {
			try {
				fs.closeSync(fs.openSync(`${dbPath}${suffix}`, "r"));
			} catch {}
		}
		const script = [
			`import { HistoryStorage } from ${JSON.stringify(HISTORY_STORAGE_MODULE)};`,
			`const history = HistoryStorage.open(${JSON.stringify(dbPath)});`,
			`for (let i = 0; i < 100; i++) await history.add("peer ${round} prompt " + i + " ${"p".repeat(200)}");`,
		].join("\n");
		const peer = Bun.spawn([process.execPath, "--eval", script], { stdout: "ignore", stderr: "pipe" });
		const [exitCode, stderr] = await Promise.all([peer.exited, new Response(peer.stderr).text()]);
		expect(exitCode, stderr).toBe(0);
		for (let i = 0; i < 100; i++) await storage.add(`local ${round} prompt ${i} ${"l".repeat(200)}`);
	}

	expect(integrity(dbPath)).toEqual(["ok"]);
	expect(storage.getRecent(1000)).toHaveLength(801);
}, 60_000);

it("rebuilds a damaged full-text index on the next write without losing prompts", async () => {
	tempDir = TempDir.createSync("@omp-history-rebuild-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");

	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'history_fts_data'")
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	bytes.fill(0, (rootpage - 1) * page_size, rootpage * page_size);
	fs.writeFileSync(dbPath, bytes);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(integrity(dbPath)).toEqual(["ok"]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(storage.search("beta", 10)).toMatchObject([
		{ prompt: "beta prompt after damage", cwd: "/project", sessionId: "session-b" },
	]);
	const backups = fs.readdirSync(tempDir.path()).filter(name => name.startsWith("history.db.corrupt-"));
	expect(backups).toHaveLength(1);
	const preserved = fs.readFileSync(path.join(tempDir.path(), backups[0]!));
	expect(preserved.subarray((rootpage - 1) * page_size, rootpage * page_size).every(byte => byte === 0)).toBe(true);
});
