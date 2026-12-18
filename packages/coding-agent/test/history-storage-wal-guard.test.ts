import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import {
	closeSessionIndex,
	listSessionRecaps,
	lookupSessionTitle,
	recordSessionRecap,
	recordSessionTitle,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getAgentDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir;
let originalAgentDir: string;
let originalAgentEnv: string | undefined;
const peers = new Set<Bun.Subprocess<"pipe", "pipe", "pipe">>();

beforeEach(() => {
	HistoryStorage.close();
	closeSessionIndex();
	originalAgentDir = getAgentDir();
	originalAgentEnv = process.env.PI_CODING_AGENT_DIR;
	tempDir = TempDir.createSync("@omp-history-wal-guard-");
	setAgentDir(tempDir.path());
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const peer of peers) peer.kill();
	await Promise.all([...peers].map(peer => peer.exited));
	peers.clear();
	closeSessionIndex();
	HistoryStorage.close();
	setAgentDir(originalAgentDir);
	if (originalAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentEnv;
	await tempDir.remove();
});

async function runPeer(script: string): Promise<string> {
	const peer = Bun.spawn([process.execPath, "--eval", script], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		peer.exited,
		new Response(peer.stdout).text(),
		new Response(peer.stderr).text(),
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

async function writePeer(dbPath: string, prefix: string, count: number, keepOpen = false) {
	const peer = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
				import { Database } from "bun:sqlite";
				const db = new Database(${JSON.stringify(dbPath)});
				db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0;");
				const insert = db.query("INSERT INTO history (prompt) VALUES (?)");
				db.transaction(() => {
					for (let i = 0; i < ${count}; i++) insert.run(${JSON.stringify(prefix)} + i);
				})();
				${keepOpen ? 'console.log("ready"); await Bun.stdin.text();' : ""}
				db.close();
			`,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	peers.add(peer);
	if (keepOpen) {
		const reader = peer.stdout.getReader();
		const { value } = await reader.read();
		reader.releaseLock();
		expect(new TextDecoder().decode(value)).toContain("ready");
	} else {
		await finishPeer(peer);
	}
	return peer;
}

async function finishPeer(peer: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
	peer.stdin.end();
	const [exitCode, stderr] = await Promise.all([peer.exited, new Response(peer.stderr).text()]);
	peers.delete(peer);
	expect(exitCode, stderr).toBe(0);
}

function loseLocks(dbPath: string): void {
	// POSIX close() drops this process's SQLite locks even on an unrelated fd.
	for (const file of [dbPath, `${dbPath}-shm`]) {
		if (fs.existsSync(file)) fs.closeSync(fs.openSync(file, "r"));
	}
}

function checksum(file: string): string | undefined {
	if (!fs.existsSync(file)) return undefined;
	// Keep inspection independent of any SQLite descriptors in this process.
	const result = Bun.spawnSync(["sha256sum", file], { stdout: "pipe", stderr: "pipe" });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	return result.stdout.toString().split(" ")[0];
}

async function liveState(dbPath: string) {
	return JSON.parse(
		await runPeer(`
			import { Database } from "bun:sqlite";
			const db = new Database(${JSON.stringify(dbPath)}, { readonly: true });
			console.log(JSON.stringify({
				count: db.query("SELECT count(*) AS count FROM history").get().count,
				integrity: db.query("PRAGMA integrity_check").get().integrity_check,
			}));
			db.close();
		`),
	);
}

function substituteQuery(from: string, to: string) {
	const query = Database.prototype.query;
	return vi.spyOn(Database.prototype, "query").mockImplementation(function <
		Row,
		Params extends SQLQueryBindings | SQLQueryBindings[],
	>(this: Database, sql: string) {
		return query.bind(this)<Row, Params>(sql === from ? to : sql);
	});
}

describe("HistoryStorage WAL identity", () => {
	it("closes every connection for ordinary writes, including a reopened empty store", async () => {
		const dbPath = tempDir.join("history.db");
		HistoryStorage.open(dbPath);
		HistoryStorage.close();
		const storage = HistoryStorage.open(dbPath);
		const prepare = vi.spyOn(Database.prototype, "prepare");
		const close = vi.spyOn(Database.prototype, "close");

		await storage.add("first prompt");
		await storage.add("second prompt");
		await storage.add("first prompt");

		expect(prepare).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalledTimes(3);
		expect(storage.getRecent(10)).toHaveLength(2);
		expect(close).toHaveBeenCalledTimes(4);
	});

	it("reports disabled writes once per outage while keeping prompt and session reads available", async () => {
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("saved prompt", "/repo", "saved-session");
		recordSessionTitle("session", "original title");
		recordSessionRecap("session", "/repo", "original recap");
		const added = vi.fn();
		const failed = vi.fn();
		storage.setAddListener(added);
		storage.setErrorListener(failed);
		const before = checksum(dbPath);
		const nativeRun = Database.prototype.run;
		let readonly = true;
		vi.spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args) {
			const result = nativeRun.apply(this, args);
			if (readonly && args[0].startsWith("PRAGMA busy_timeout")) nativeRun.call(this, "PRAGMA query_only=ON");
			return result;
		});

		await storage.add("must not persist");
		await storage.add("still must not persist");
		recordSessionTitle("session", "must not replace title");
		recordSessionRecap("session", "/repo", "must not append recap");
		expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["saved prompt"]);
		expect(storage.search("saved", 10).map(entry => entry.prompt)).toEqual(["saved prompt"]);
		expect(storage.search("aved", 10).map(entry => entry.prompt)).toEqual(["saved prompt"]);
		expect([...storage.matchingSessionExcerpts("saved").keys()]).toEqual(["saved-session"]);
		expect(lookupSessionTitle("session")).toBe("original title");
		expect(listSessionRecaps({ sessionIds: ["session"] }).map(entry => entry.recap)).toEqual(["original recap"]);
		expect(added).not.toHaveBeenCalled();
		expect(failed).toHaveBeenCalledTimes(1);
		expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: "SQLITE_READONLY" }));
		expect(checksum(dbPath)).toBe(before);

		readonly = false;
		await storage.add("after recovery");
		expect(added).toHaveBeenCalledTimes(1);
		readonly = true;
		await storage.add("another outage");
		expect(failed).toHaveBeenCalledTimes(2);
	});

	it.skipIf(process.platform !== "linux")("opens fresh connections after a peer replaces the WAL inode", async () => {
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("before replacement");
		const checkpointed = await writePeer(dbPath, "checkpointed-", 1, true);
		const original = fs.statSync(`${dbPath}-wal`);
		// Keep the retired inode allocated: unlike a stale connection, the store
		// itself holds no descriptor that would prevent immediate inode reuse.
		fs.linkSync(`${dbPath}-wal`, `${dbPath}-wal.retired`);
		loseLocks(dbPath);
		await finishPeer(checkpointed);
		const peer = await writePeer(dbPath, "live-", 1, true);
		expect(fs.statSync(`${dbPath}-wal`).ino).not.toBe(original.ino);
		const close = vi.spyOn(Database.prototype, "close");

		await storage.add("after replacement");
		expect(close).toHaveBeenCalledTimes(1);
		await storage.add("next prompt");
		expect(close).toHaveBeenCalledTimes(2);
		await finishPeer(peer);
		HistoryStorage.close();
		expect(await liveState(dbPath)).toEqual({ count: 5, integrity: "ok" });
	});

	it.skipIf(process.platform !== "linux")(
		"recovers an orphaned replacement WAL with unbackfilled frames",
		async () => {
			const dbPath = tempDir.join("history.db");
			const storage = HistoryStorage.open(dbPath);
			await storage.add("saved prompt", "/repo", "saved-session");
			recordSessionTitle("session", "original title");
			recordSessionRecap("session", "/repo", "original recap");
			const before = checksum(dbPath);
			const peer = await writePeer(dbPath, "uncheckpointed-", 1, true);
			peer.kill("SIGKILL");
			await peer.exited;
			peers.delete(peer);
			expect(checksum(dbPath)).toBe(before);
			const walPath = `${dbPath}-wal`;
			const original = fs.statSync(walPath);
			fs.renameSync(walPath, `${walPath}.old`);
			fs.copyFileSync(`${walPath}.old`, walPath);
			expect(fs.statSync(walPath).ino).not.toBe(original.ino);
			const warning = vi.spyOn(logger, "warn");

			// No old local handle exists: SQLite can recover the live WAL directly.
			await storage.add("after recovery");
			recordSessionTitle("session", "recovered title");
			recordSessionRecap("session", "/repo", "recovered recap");
			expect(storage.search("saved", 10).map(entry => entry.prompt)).toEqual(["saved prompt"]);
			expect(storage.search("aved", 10).map(entry => entry.prompt)).toEqual(["saved prompt"]);
			expect([...storage.matchingSessionExcerpts("saved").keys()]).toEqual(["saved-session"]);
			expect(lookupSessionTitle("session")).toBe("recovered title");
			expect(listSessionRecaps({ sessionIds: ["session"] }).map(entry => entry.recap)).toEqual([
				"recovered recap",
				"original recap",
			]);
			expect(warning).not.toHaveBeenCalled();
			expect(await liveState(dbPath)).toEqual({ count: 3, integrity: "ok" });
		},
	);

	for (const [name, from, to] of [
		["SQLite older than 3.51", "SELECT sqlite_version() AS version", "SELECT '3.50.4' AS version"],
		["unavailable WAL counters", "PRAGMA wal_checkpoint(NOOP)", "SELECT 0 AS busy, -1 AS log, -1 AS checkpointed"],
		["failed NOOP inspection", "PRAGMA wal_checkpoint(NOOP)", "SELECT no_such_function()"],
	] as const) {
		it.skipIf(process.platform !== "linux")(`does not need stale-handle inspection with ${name}`, async () => {
			const dbPath = tempDir.join("history.db");
			const storage = HistoryStorage.open(dbPath);
			await storage.add("seed prompt");
			recordSessionTitle("session", "original title");
			loseLocks(dbPath);
			await writePeer(dbPath, "peer-", 1);
			const queries = substituteQuery(from, to);

			await storage.add("after peer cleanup");
			recordSessionTitle("session", "updated title");
			expect(lookupSessionTitle("session")).toBe("updated title");
			expect(queries.mock.calls.some(([sql]) => sql.includes("sqlite_version()"))).toBe(false);
			expect(queries.mock.calls.some(([sql]) => sql.includes("wal_checkpoint(NOOP)"))).toBe(false);
			expect(await liveState(dbPath)).toEqual({ count: 3, integrity: "ok" });
		});
	}

	for (const opening of ["initialization", "reinitialization"]) {
		it.skipIf(process.platform !== "linux")(
			`does not cache an uninitialized replacement swapped in during ${opening}`,
			async () => {
				const dbPath = tempDir.join("history.db");
				let storage: HistoryStorage | undefined;
				if (opening === "reinitialization") {
					storage = HistoryStorage.open(dbPath);
					await storage.add("original prompt");
					fs.renameSync(dbPath, `${dbPath}.original`);
				}
				const replacementPath = tempDir.join("replacement.db");
				for (const file of [dbPath, replacementPath]) {
					const db = new Database(file);
					db.run(`
CREATE TABLE history (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	prompt TEXT NOT NULL,
	created_at INTEGER NOT NULL DEFAULT 0,
	cwd TEXT,
	session_id TEXT
);
					`);
					db.query("INSERT INTO history (prompt) VALUES (?)").run(file === dbPath ? "first" : "replacement");
					db.close();
				}
				const nativeClose = Database.prototype.close;
				let swapped = false;
				vi.spyOn(Database.prototype, "close").mockImplementation(function (this: Database, force) {
					const replace = !swapped && this.filename === dbPath;
					nativeClose.call(this, force);
					if (replace) {
						swapped = true;
						fs.renameSync(dbPath, `${dbPath}.initialized`);
						fs.renameSync(replacementPath, dbPath);
					}
				});

				storage ??= HistoryStorage.open(dbPath);
				storage.getRecent(10);
				expect(swapped).toBe(true);
				expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["replacement"]);
				expect(storage.search("replacement", 10).map(entry => entry.prompt)).toEqual(["replacement"]);
			},
		);
	}

	for (const firstOperation of ["read", "write"]) {
		it.skipIf(process.platform !== "linux")(
			`initializes a replaced main file before the first ${firstOperation}`,
			async () => {
				const dbPath = tempDir.join("history.db");
				const storage = HistoryStorage.open(dbPath);
				await storage.add("old prompt");
				recordSessionTitle("session", "old title");
				for (const suffix of ["", "-wal", "-shm"]) {
					if (fs.existsSync(`${dbPath}${suffix}`)) fs.renameSync(`${dbPath}${suffix}`, `${dbPath}.old${suffix}`);
				}
				await runPeer(`
				import { Database } from "bun:sqlite";
				const db = new Database(${JSON.stringify(dbPath)});
				db.run(\`
					CREATE TABLE history (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						prompt TEXT NOT NULL,
						created_at INTEGER NOT NULL DEFAULT 0,
						cwd TEXT, session_id TEXT
					);
					INSERT INTO history (prompt) VALUES ('replacement prompt');
				\`);
				db.close();
			`);

				if (firstOperation === "read") {
					expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["replacement prompt"]);
				}
				await storage.add("new prompt");
				recordSessionTitle("session", "new title");
				expect(lookupSessionTitle("session")).toBe("new title");
				expect(storage.search("replacement", 10).map(entry => entry.prompt)).toEqual(["replacement prompt"]);
				const reader = new Database(dbPath, { readonly: true });
				try {
					const matches = reader
						.query("SELECT prompt FROM history_fts WHERE history_fts MATCH 'replacement'")
						.all();
					expect(matches).toEqual([{ prompt: "replacement prompt" }]);
					expect(reader.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
				} finally {
					reader.close();
				}
				expect(await liveState(dbPath)).toEqual({ count: 2, integrity: "ok" });
			},
		);
	}
});

for (const withSessionIndex of [false, true]) {
	it.skipIf(process.platform !== "linux")(
		`keeps all 801 prompts after four rounds of lost POSIX locks${withSessionIndex ? " with titles and recaps" : ""}`,
		async () => {
			const dbPath = tempDir.join("history.db");
			const storage = HistoryStorage.open(dbPath);
			await storage.add("seed prompt");
			if (withSessionIndex) recordSessionTitle("session", "initial title");
			expect(storage.search("ed", 10)).toHaveLength(1);
			for (let round = 0; round < 4; round++) {
				loseLocks(dbPath);
				await writePeer(dbPath, `peer-${round}-`, 100);
				if (withSessionIndex) {
					// Exercise both entry points as the first writer after lock loss.
					if (round % 2 === 0) recordSessionTitle("session", `title ${round}`);
					else recordSessionRecap("session", "/repo", `recap ${round}`);
				}
				for (let i = 0; i < 100; i++) await storage.add(`local-${round}-${i}`);
			}
			if (withSessionIndex) expect(lookupSessionTitle("session")).toBe("title 2");
			closeSessionIndex();
			HistoryStorage.close();

			expect(await liveState(dbPath)).toEqual({ count: 801, integrity: "ok" });
			if (withSessionIndex) {
				const recaps = await runPeer(`
					import { Database } from "bun:sqlite";
					const db = new Database(${JSON.stringify(dbPath)}, { readonly: true });
					console.log(JSON.stringify(db.query("SELECT recap FROM session_recaps ORDER BY id").all()));
					db.close();
				`);
				expect(JSON.parse(recaps)).toEqual([{ recap: "recap 1" }, { recap: "recap 3" }]);
			}
		},
		60_000,
	);
}

it.skipIf(process.platform !== "linux")(
	"coordinates lazy session-index initialization after peer cleanup",
	async () => {
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("seed prompt");
		loseLocks(dbPath);
		await writePeer(dbPath, "peer-", 100);

		expect(lookupSessionTitle("session")).toBeUndefined();
		recordSessionTitle("session", "fresh title");
		for (let i = 0; i < 100; i++) await storage.add(`local-${i}`);
		expect(lookupSessionTitle("session")).toBe("fresh title");
		closeSessionIndex();
		HistoryStorage.close();

		expect(await liveState(dbPath)).toEqual({ count: 201, integrity: "ok" });
	},
);

it.skipIf(process.platform !== "linux")(
	"does not checkpoint live files when closing an operation while a peer holds the new WAL",
	async () => {
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("seed prompt");
		recordSessionTitle("session", "initial title");
		for (let round = 0; round < 4; round++) {
			loseLocks(dbPath);
			await writePeer(dbPath, `peer-${round}-`, 100);
			const peer = await writePeer(dbPath, `held-${round}-`, 100, true);
			const nativeClose = Database.prototype.close;
			const close = vi.spyOn(Database.prototype, "close").mockImplementation(function (this: Database, force) {
				const mainBefore = checksum(dbPath);
				const walBefore = checksum(`${dbPath}-wal`);
				nativeClose.call(this, force);
				expect(checksum(dbPath)).toBe(mainBefore);
				expect(checksum(`${dbPath}-wal`)).toBe(walBefore);
			});

			await storage.add(`first-local-${round}`);
			expect(close).toHaveBeenCalledTimes(1);
			close.mockRestore();
			for (let i = 1; i < 100; i++) await storage.add(`local-${round}-${i}`);
			await finishPeer(peer);
		}
		closeSessionIndex();
		HistoryStorage.close();

		expect(await liveState(dbPath)).toEqual({ count: 1201, integrity: "ok" });
	},
	60_000,
);

for (const shutdown of ["natural", "postmortem"]) {
	it.skipIf(process.platform !== "linux")(
		`has no stale connection to checkpoint during ${shutdown} exit`,
		async () => {
			const dbPath = tempDir.join("history.db");
			const result = JSON.parse(
				await runPeer(`
				import * as fs from "node:fs";
				import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
				import { closeSessionIndex, recordSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
				import { postmortem } from "@oh-my-pi/pi-utils";
				const dbPath = ${JSON.stringify(dbPath)};
				const storage = HistoryStorage.open(dbPath);
				await storage.add("seed prompt");
				recordSessionTitle("session", "original title");
				fs.closeSync(fs.openSync(dbPath, "r"));
				await storage.add("latest prompt");
				recordSessionTitle("session", "latest title");
				const hash = path => {
					const result = Bun.spawnSync(["sha256sum", path], { stdout: "pipe" });
					if (result.exitCode !== 0) throw new Error("checksum failed");
					return result.stdout.toString().split(" ")[0];
				};
				const before = hash(dbPath);
				const walExists = fs.existsSync(dbPath + "-wal");
				${shutdown === "natural" ? "closeSessionIndex(); HistoryStorage.close(); Bun.gc(true);" : ""}
				console.log(JSON.stringify({ before, walExists }));
				${shutdown === "postmortem" ? "await postmortem.quit(0);" : ""}
			`),
			);

			expect(result.walExists).toBe(false);
			expect(checksum(dbPath)).toBe(result.before);
			expect(await liveState(dbPath)).toEqual({ count: 2, integrity: "ok" });
		},
	);
}
