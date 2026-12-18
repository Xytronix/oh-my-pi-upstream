import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import type { BuildSessionContextOptions } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestSession, disposeTestSessions, harnessDir } from "./helpers/t-agent-session-7";

function dir(name: string): string {
	const dirPath = harnessDir().join(name);
	fs.mkdirSync(dirPath, { recursive: true });
	return dirPath;
}

/** Persists a one-message session recorded in `cwd` under `sessionDir`; returns its file. */
async function writeSession(cwd: string, sessionDir = cwd): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "target", timestamp: 2 });
	await manager.ensureOnDisk();
	await manager.flush();
	await manager.close();
	return manager.getSessionFile()!;
}

/** A persisted session in `cwd` holding one user message. */
async function startSession(cwd: string, extensionRunner?: ExtensionRunner) {
	const { session, sessionManager } = createTestSession({
		sessionManager: SessionManager.create(cwd, cwd),
		config: { extensionRunner },
	});
	sessionManager.appendMessage({ role: "user", content: "current", timestamp: 1 });
	await sessionManager.flush();
	return { session, sessionManager, previousFile: sessionManager.getSessionFile() };
}

/** A session in `source` plus a target session file recorded in `recordedCwd` (default `target`). */
async function crossProject(recordedCwd = dir("target")) {
	const sourceDir = dir("source");
	const targetDir = dir("target");
	const source = await startSession(sourceDir);
	return { ...source, sourceDir, targetDir, recordedCwd, targetFile: await writeSession(recordedCwd, targetDir) };
}

/** Registers `session` as the main agent and records every title boundary its manager announces. */
function observeTitles(session: AgentSession, sessionManager: SessionManager) {
	const registry = new AgentRegistry();
	const ref = registry.register({ id: "Main", displayName: "coordinator", kind: "main", session, status: "idle" });
	const stopSync = registry.syncSessionTitle(ref.id, session);
	const boundaries: Array<{
		title?: string;
		registryTitle?: string;
		sessionId: string;
		transitioning: boolean;
		messages: unknown[];
	}> = [];
	const stopObserving = sessionManager.onSessionNameChanged(() => {
		boundaries.push({
			title: sessionManager.getSessionName(),
			registryTitle: ref.sessionTitle,
			sessionId: session.sessionId,
			transitioning: session.isSessionTransitioning,
			messages: [...session.agent.state.messages],
		});
	});
	return {
		ref,
		boundaries,
		stop: () => {
			stopObserving();
			stopSync();
		},
	};
}

describe("AgentSession.switchSession", () => {
	afterEach(disposeTestSessions);

	// #3846: rebuilding the previous display context expands persisted archives and can OOM; only
	// same-session reloads need it (to detect rollback edits).
	it.each([
		["skips the previous display context when switching to another session", false],
		["builds the previous display context for a same-session reload", true],
	])("%s", async (_, reload) => {
		const cwd = dir("project");
		const { session, sessionManager, previousFile } = await startSession(cwd);
		const target = reload ? previousFile! : await writeSession(cwd);
		const calls: Array<{ sessionFile: string | undefined; transcript: boolean | undefined }> = [];
		const build = sessionManager.buildSessionContext.bind(sessionManager);
		vi.spyOn(sessionManager, "buildSessionContext").mockImplementation((options?: BuildSessionContextOptions) => {
			calls.push({ sessionFile: sessionManager.getSessionFile(), transcript: options?.transcript });
			return build(options);
		});

		expect(await session.switchSession(target)).toBe(true);

		expect(session.sessionFile).toBe(target);
		const targetBuild = { sessionFile: target, transcript: undefined };
		expect(calls).toEqual(reload ? [targetBuild, targetBuild] : [targetBuild]);
	});

	it("announces the target's title to the registry once its conversation is live", async () => {
		const cwd = dir("project");
		const { session, sessionManager } = await startSession(cwd);
		await sessionManager.setSessionName("Previous investigation", "user");
		const target = SessionManager.create(cwd, cwd);
		target.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await target.setSessionName("Target investigation", "user");
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const observed = observeTitles(session, sessionManager);
		try {
			expect(await session.switchSession(target.getSessionFile()!)).toBe(true);
			expect(observed.boundaries).toEqual([
				{
					title: "Target investigation",
					registryTitle: "Target investigation",
					sessionId: session.sessionId,
					transitioning: false,
					messages: [{ role: "user", content: "target", timestamp: 2 }],
				},
			]);
		} finally {
			observed.stop();
		}
	});

	it("clears the registry title only after a new session has reset its live conversation", async () => {
		const { session, sessionManager } = await startSession(dir("project"));
		session.agent.replaceMessages([{ role: "user", content: "current", timestamp: 1 }]);
		await sessionManager.setSessionName("Previous investigation", "user");
		const previousId = session.sessionId;
		const observed = observeTitles(session, sessionManager);
		try {
			expect(await session.newSession()).toBe(true);
			expect(observed.ref.sessionTitle).toBeUndefined();
			expect(session.sessionId).not.toBe(previousId);
			expect(observed.boundaries).toEqual([
				{
					title: undefined,
					registryTitle: undefined,
					sessionId: session.sessionId,
					transitioning: false,
					messages: [],
				},
			]);
			await session.newSession();
			expect(observed.boundaries).toHaveLength(1);
		} finally {
			observed.stop();
		}
	});

	it.each([
		["restores the previous session when cwd adoption is rejected", async () => false],
		["rejects callback-free switches across project directories", undefined],
	])("%s", async (_, onCwdChange) => {
		const { session, sessionManager, previousFile, sourceDir, targetDir, targetFile } = await crossProject();
		const callback = onCwdChange && vi.fn(onCwdChange);

		expect(await session.switchSession(targetFile, callback && { onCwdChange: callback })).toBe(false);

		if (callback) expect(callback).toHaveBeenCalledWith(targetDir, sourceDir);
		expect(sessionManager.getSessionFile()).toBe(previousFile);
		expect(sessionManager.getCwd()).toBe(sourceDir);
	});

	it("resumes a target whose recorded directory is gone in the current cwd", async () => {
		const { session, sessionManager, sourceDir, recordedCwd, targetFile } = await crossProject(dir("target/project"));
		fs.rmSync(recordedCwd, { recursive: true });
		const onCwdChange = vi.fn(async () => true);

		expect(await session.switchSession(targetFile, { onCwdChange })).toBe(true);

		// The manager keeps the current cwd; callers detect the fallback via recorded ≠ runtime cwd.
		expect(onCwdChange).not.toHaveBeenCalled();
		expect(sessionManager.getSessionFile()).toBe(targetFile);
		expect(sessionManager.getCwd()).toBe(sourceDir);
		expect(sessionManager.getRecordedCwd()).toBe(recordedCwd);
	});

	it("adopts a foreign replica without changing the local cwd", async () => {
		const { session, sessionManager, sourceDir, targetDir, targetFile } = await crossProject();
		const extraDir = dir("extra");
		const processCwd = process.cwd();
		const onCwdChange = vi.fn(async () => {
			throw new Error("collab must not invoke cwd callback");
		});

		expect(await session.switchSession(targetFile, { preserveLocalCwd: true, onCwdChange })).toBe(true);

		expect(onCwdChange).not.toHaveBeenCalled();
		expect(process.cwd()).toBe(processCwd);
		expect(sessionManager.getSessionFile()).toBe(targetFile);
		expect(sessionManager.getCwd()).toBe(sourceDir);
		expect(sessionManager.getRecordedCwd()).toBe(targetDir);
		await sessionManager.addWorkspaceDirectory(extraDir);
		expect(await Bun.file(targetFile).text()).not.toContain(extraDir);
	});

	it("fails closed when cwd rollback throws after changing it", async () => {
		const { session, sessionManager, sourceDir, targetDir, targetFile } = await crossProject();
		let actualCwd = sourceDir;
		const failures = ["settings reload failed", "cwd restore denied"];
		const onCwdChange = vi.fn(async (newCwd: string, _previousCwd: string) => {
			actualCwd = newCwd;
			const failure = failures.shift();
			if (failure) throw new Error(failure);
			return true;
		});

		await expect(session.switchSession(targetFile, { onCwdChange })).rejects.toThrow(
			/settings reload failed.*cwd restore denied.*process may remain in/,
		);

		expect(actualCwd).toBe(sourceDir);
		expect(onCwdChange).toHaveBeenCalledTimes(2);
		expect(onCwdChange).toHaveBeenNthCalledWith(2, sourceDir, targetDir);
		expect(sessionManager.getCwd()).toBe(sourceDir);
		expect(session.isDisposed).toBe(true);
	});

	it("restores prompt attribution when a switch hook rebuilds the prompt and then fails", async () => {
		const cwd = dir("project");
		const targetFile = await writeSession(cwd);
		const source = { id: "rules", kind: "instruction-files" as const, label: "rules", block: 0, start: 0 };
		const built = (text: string) => ({
			systemPrompt: [text],
			sources: { blocks: [text], sources: [{ ...source, end: text.length }] },
		});
		const instructionTexts = () =>
			buildSessionContextView(session)
				.categories.find(category => category.id === "instruction-files")!
				.entries.map(entry => entry.text);
		// The harness agent starts on the `Test` prompt.
		const { session } = createTestSession({
			sessionManager: SessionManager.create(cwd, cwd),
			config: {
				systemPromptSources: built("Test").sources,
				rebuildSystemPrompt: async () => built("target rules"),
				extensionRunner: {
					hasHandlers: () => false,
					emit: async (event: { type: string }) => {
						if (event.type !== "session_switch") return;
						await session.proposeHeadRefresh();
						expect(instructionTexts()).toEqual(["target rules"]);
						throw new Error("target hook failed");
					},
				} as unknown as ExtensionRunner,
			},
		});

		await expect(session.switchSession(targetFile)).rejects.toThrow("target hook failed");

		expect(session.systemPrompt).toEqual(["Test"]);
		expect(instructionTexts()).toEqual(["Test"]);
	});

	it("rejects reload when the session-before-switch hook cancels", async () => {
		const emit = vi.fn(async () => ({ cancel: true }));
		const { session, previousFile } = await startSession(dir("project"), {
			hasHandlers: (eventType: string) => eventType === "session_before_switch",
			emit,
		} as unknown as ExtensionRunner);

		await expect(session.reload()).rejects.toThrow("Session reload cancelled");
		expect(emit).toHaveBeenCalledWith(
			expect.objectContaining({ type: "session_before_switch", targetSessionFile: previousFile }),
		);
	});
});
