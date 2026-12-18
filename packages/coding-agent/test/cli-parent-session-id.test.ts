import { describe, expect, it } from "bun:test";
import { assertRawParentSessionId, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions, createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("--parent-session-id", () => {
	it("parses a raw parent id without taking the following message", () => {
		const spaced = parseArgs(["--parent-session-id", "parent-1", "hello"]);
		const equals = parseArgs(["--parent-session-id=parent-1"]);

		expect(spaced.parentSessionId).toBe("parent-1");
		expect(spaced.messages).toEqual(["hello"]);
		expect(equals.parentSessionId).toBe("parent-1");
		expect(assertRawParentSessionId("parent-1")).toBe("parent-1");
	});

	it("rejects an empty, prefixed, padded, or path-shaped parent id", () => {
		for (const value of [
			"",
			" parent-1",
			"parent-1 ",
			"omp:parent-1",
			"dir/parent-1",
			"dir\\parent-1",
			"parent-1.jsonl",
		]) {
			expect(() => parseArgs(["--parent-session-id", value])).toThrow(/raw nonempty OMP session id/);
			expect(() => assertRawParentSessionId(value)).toThrow(/raw nonempty OMP session id/);
		}
		expect(() => parseArgs(["--parent-session-id="])).toThrow(/raw nonempty OMP session id/);
	});

	it("records the raw parent on a fresh header and leaves it unchanged when reopened", async () => {
		const storage = new MemorySessionStorage();
		const created = SessionManager.create("/cwd", "/sessions", storage, { parentSession: "parent-1" });
		const sessionId = created.getSessionId();
		const sessionFile = created.getSessionFile()!;
		expect(created.getHeader()?.parentSession).toBe("parent-1");
		await created.ensureOnDisk();
		await created.close();

		const reopened = await SessionManager.open(sessionFile, "/sessions", storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
			parentSession: "other-parent",
		});
		try {
			expect(reopened.getSessionId()).toBe(sessionId);
			expect(reopened.getHeader()?.parentSession).toBe("parent-1");
		} finally {
			await reopened.close();
		}

		const bare = SessionManager.create("/cwd", "/sessions", storage);
		try {
			expect(bare.getHeader()?.parentSession).toBeUndefined();
		} finally {
			await bare.close();
		}
	});

	it("threads the flag into startup options without rewriting a caller-supplied manager", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const manager = SessionManager.inMemory();
		try {
			const options = await buildSessionOptions(
				parseArgs(["--parent-session-id", "parent-1"]),
				[],
				manager,
				new ModelRegistry(authStorage),
				Settings.isolated(),
			);
			expect(options.parentSessionId).toBe("parent-1");
			expect(options.sessionManager).toBe(manager);
			expect(manager.getHeader()?.parentSession).toBeUndefined();
		} finally {
			await manager.close();
			authStorage.close();
		}
	});

	it("stamps a new --session-dir header and does not stamp a resumed header", async () => {
		using dir = TempDir.createSync("@omp-parent-session-");
		const fresh = await createSessionManager(
			parseArgs(["--session-dir", dir.path(), "--parent-session-id", "parent-1"]),
			dir.path(),
			Settings.isolated(),
		);
		expect(fresh?.getHeader()?.parentSession).toBe("parent-1");
		await fresh!.ensureOnDisk();
		const sessionId = fresh!.getSessionId();
		const sessionFile = fresh!.getSessionFile()!;
		await fresh!.flush();
		await fresh!.close();

		const resumed = await createSessionManager(
			parseArgs(["--resume", sessionFile, "--parent-session-id", "other-parent", "--session-dir", dir.path()]),
			dir.path(),
			Settings.isolated(),
		);
		try {
			expect(resumed?.getSessionId()).toBe(sessionId);
			expect(resumed?.getHeader()?.parentSession).toBe("parent-1");
		} finally {
			await resumed?.close();
		}
	});
});
