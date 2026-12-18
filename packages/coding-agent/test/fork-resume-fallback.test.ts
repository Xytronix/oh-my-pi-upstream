/**
 * Fork: resuming a session that ended on a retry fallback keeps the serving
 * model (warm cache, not the refusing primary) AND re-arms the fallback
 * ownership persisted on its `model_change`, so `retry.fallbackRevertPolicy`
 * still returns an unpinned fallback to the primary once its cooldown ends.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ModelChangeRetryFallback } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function bundled(provider: Parameters<typeof getBundledModel>[0], id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	return model;
}

describe("resume onto a persisted retry fallback", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	const primary = bundled("anthropic", "claude-sonnet-4-5");
	const fallback = bundled("openai", "gpt-4o-mini");
	const primaryValue = `${primary.provider}/${primary.id}`;
	const fallbackValue = `${fallback.provider}/${fallback.id}`;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-resume-fallback-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		modelRegistry.clearSuppressedSelectors();
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	async function writeFallbackSession(retryFallback?: ModelChangeRetryFallback): Promise<string> {
		const file = path.join(tempDir.path(), `fallback-${Bun.nanoseconds()}.jsonl`);
		const timestamp = new Date().toISOString();
		const entries = [
			{ type: "session", version: 3, id: `s-${Bun.nanoseconds()}`, timestamp, cwd: tempDir.path() },
			{ type: "model_change", id: "m1", parentId: null, timestamp, model: primaryValue, role: "default" },
			{
				type: "model_change",
				id: "m2",
				parentId: "m1",
				timestamp,
				model: fallbackValue,
				role: "fallback",
				resolvedModelIsFallback: true,
				...(retryFallback ? { retryFallback } : {}),
			},
		];
		await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	}

	async function resumeAndPrompt(file: string): Promise<{ session: AgentSession; requested: string[] }> {
		const requested: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requested.push(`${model.provider}/${model.id}`);
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.fallbackChains": { default: [fallbackValue] },
			"retry.fallbackRevertPolicy": "cooldown-expiry",
		});
		settings.setModelRole("default", primaryValue);
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(tempDir.path(), path.join(tempDir.path(), "active")),
			settings,
			modelRegistry,
		});
		sessions.push(session);
		expect(await session.switchSession(file)).toBe(true);
		await session.prompt("continue");
		await session.waitForIdle();
		return { session, requested };
	}

	const owner = (overrides: Partial<ModelChangeRetryFallback>): ModelChangeRetryFallback => ({
		role: "default",
		originalSelector: primaryValue,
		pinned: false,
		...overrides,
	});

	it("reverts an unpinned fallback to the primary when its cooldown already ended", async () => {
		const file = await writeFallbackSession(owner({ primarySuppressedUntil: Date.now() - 1_000 }));
		const { session, requested } = await resumeAndPrompt(file);
		expect(requested).toEqual([primaryValue]);
		expect(session.model?.id).toBe(primary.id);
	});

	it("keeps serving the fallback while the persisted primary cooldown is still running", async () => {
		const file = await writeFallbackSession(owner({ primarySuppressedUntil: Date.now() + 60_000 }));
		const { session, requested } = await resumeAndPrompt(file);
		expect(requested).toEqual([fallbackValue]);
		expect(session.model?.id).toBe(fallback.id);
	});

	it("never reverts a pinned (refusal) fallback", async () => {
		const file = await writeFallbackSession(owner({ pinned: true }));
		const { session, requested } = await resumeAndPrompt(file);
		expect(requested).toEqual([fallbackValue]);
		expect(session.model?.id).toBe(fallback.id);
	});

	it("resumes the primary for legacy fallback entries without persisted ownership", async () => {
		const file = await writeFallbackSession();
		const { requested } = await resumeAndPrompt(file);
		expect(requested).toEqual([primaryValue]);
	});

	it("restores the session's own model when the last fallback served a different role's chain", async () => {
		// Role-scoped fallbacks (task/advisor subagent chains) journal into the
		// session file too. Such an entry is never evidence that the session's
		// own turns moved onto that fallback, so resuming must restore the
		// session's active-role selection instead of adopting the fallback model.
		const foreignPrimary = bundled("openai", "gpt-4o");
		const foreignPrimaryValue = `${foreignPrimary.provider}/${foreignPrimary.id}`;
		const file = path.join(tempDir.path(), `foreign-fallback-${Bun.nanoseconds()}.jsonl`);
		const timestamp = new Date().toISOString();
		const entries = [
			{ type: "session", version: 3, id: `s-${Bun.nanoseconds()}`, timestamp, cwd: tempDir.path() },
			{ type: "model_change", id: "m1", parentId: null, timestamp, model: primaryValue, role: "default" },
			{
				type: "model_change",
				id: "m2",
				parentId: "m1",
				timestamp,
				model: fallbackValue,
				role: "fallback",
				resolvedModelIsFallback: true,
				retryFallback: {
					role: "advisor",
					originalSelector: foreignPrimaryValue,
					pinned: true,
					primarySuppressedUntil: Date.now() + 60_000,
				},
			},
		];
		await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const { session, requested } = await resumeAndPrompt(file);
		expect(requested).toEqual([primaryValue]);
		expect(session.model?.id).toBe(primary.id);
	});

	it("restores the fallback when it was serving the session's active selection despite a suffix difference", async () => {
		// The ownership metadata journals the configured selector with its effort
		// suffix while the session journal strips it; the identity comparison must
		// still recognize the fallback as the session's own serving model.
		const file = await writeFallbackSession(owner({ originalSelector: `${primaryValue}:high`, pinned: true }));
		const { session, requested } = await resumeAndPrompt(file);
		expect(requested).toEqual([fallbackValue]);
		expect(session.model?.id).toBe(fallback.id);
	});
});
