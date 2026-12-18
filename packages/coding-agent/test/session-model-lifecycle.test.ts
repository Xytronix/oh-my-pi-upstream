import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model, type ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	cfgRetryFallbackChains,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgDisabledProviders, cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";

function bundled(provider: "anthropic" | "openai", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Missing fixture ${provider}/${id}`);
	return model;
}

const primary = bundled("anthropic", "claude-sonnet-4-5");
const alternate = bundled("anthropic", "claude-opus-4-5");
const fallback = bundled("openai", "gpt-4o-mini");
const selector = (model: Model): string => `${model.provider}/${model.id}`;

let dir: TempDir;
let authStorage: AuthStorage;
let registry: ModelRegistry;
let settings: Settings;
const sessions: AgentSession[] = [];

beforeEach(async () => {
	dir = TempDir.createSync("@pi-model-lifecycle-");
	authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-anthropic-key");
	authStorage.keys.setRuntime("openai", "test-openai-key");
	registry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
	settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.modelFallback": true,
		"retry.usageAwareFallback": true,
		"retry.usageReservePolicy": "confirm",
		"retry.fallbackChains": { default: [selector(fallback)] },
		defaultThinkingLevel: "low",
	});
	settings.setModelRole("default", selector(primary));
});

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
	authStorage.close();
	dir.removeSync();
});

function live(model: Model): AgentSession {
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.create(dir.path(), path.join(dir.path(), "sessions")),
		settings,
		modelRegistry: registry,
	});
	sessions.push(session);
	return session;
}

function usage(state: ModelUsageHealth["state"]): void {
	vi.spyOn(authStorage.health, "model").mockImplementation(async provider => ({
		state: provider === primary.provider ? state : "healthy",
		accounts: [],
	}));
}

async function startup(sessionManager: SessionManager = SessionManager.inMemory(), hasUI = true) {
	const result = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		authStorage,
		modelRegistry: registry,
		settings,
		sessionManager,
		hasUI,
		disableExtensionDiscovery: true,
		extensions: [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		preloadedCustomToolPaths: [],
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	sessions.push(result.session);
	return result;
}

describe("session model lifecycle", () => {
	it("starts /new on the saved default without overwriting the outgoing session model", async () => {
		usage("healthy");
		const session = live(primary);
		await session.setModel(primary, "default", { persist: true });
		session.sessionManager.appendMessage(createAssistantMessage("original session"));
		await session.setModelTemporary(alternate, Effort.Low);
		await session.sessionManager.flush();
		const previousFile = session.sessionFile;
		if (!previousFile) throw new Error("Expected persisted session");

		expect(await session.newSession()).toBe(true);
		expect(session.model?.id).toBe(primary.id);
		expect(session.sessionManager.buildSessionContext().models.default).toBe(selector(primary));
		expect(settings.getModelRole("default")).toBe(selector(primary));

		expect(await session.switchSession(previousFile)).toBe(true);
		expect(session.model?.id).toBe(alternate.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("records the retained model after /new when no default is configured", async () => {
		settings.setModelRole("default", undefined);
		usage("healthy");
		const session = live(alternate);
		await session.newSession();
		expect(session.model?.id).toBe(alternate.id);
		expect(session.sessionManager.buildSessionContext().models.default).toBe(selector(alternate));
		expect(settings.getModelRole("default")).toBeUndefined();
	});

	it("restores a session model rather than the current global default at startup", async () => {
		usage("healthy");
		const manager = SessionManager.inMemory();
		manager.appendModelChange(selector(primary));
		manager.appendModelChange(selector(alternate), "temporary");
		const { session } = await startup(manager);
		expect(session.model?.id).toBe(alternate.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("chooses a usable model before returning an interactive startup with depleted usage", async () => {
		usage("depleted");
		const { session, modelFallbackMessage } = await startup();
		expect(session.model?.id).toBe(fallback.id);
		expect(session.messages).toEqual([]);
		expect(modelFallbackMessage).toContain(selector(fallback));
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("uses the saved default again after depleted usage recovers", async () => {
		usage("depleted");
		const { session } = await startup();
		expect(session.model?.id).toBe(fallback.id);
		usage("healthy");
		await session.newSession();
		expect(session.model?.id).toBe(primary.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("does not treat startup as approval to spend reserve on the first prompt", async () => {
		usage("reserve");
		const { session } = await startup();
		expect(session.model?.id).toBe(primary.id);
		const confirm = vi.fn(async () => true);
		session.setUsageFallbackConfirmer(confirm);
		vi.spyOn(session.agent, "prompt").mockResolvedValue();
		await session.prompt("continue");
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(session.model?.id).toBe(fallback.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("does not replace the saved model when usage is unknown or fallback is disabled", async () => {
		usage("unknown");
		const unknown = await startup();
		expect(unknown.session.model?.id).toBe(primary.id);
		cfgRetryModelFallback.override(settings, false);
		usage("depleted");
		await expect(startup()).rejects.toThrow(/usage.*depleted|exhausted/i);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});
});

describe("model lifecycle safeguards", () => {
	it("persists only the explicit default across settings reload and session changes", async () => {
		settings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path() });
		usage("healthy");
		try {
			const session = live(alternate);
			await session.setModel(primary, "default", { persist: true });
			await settings.flush();
			await session.setModelTemporary(alternate);
			await session.newSession();
			await settings.flush();
			const restored = await Settings.loadReadOnly({ cwd: dir.path(), agentDir: dir.path() });
			expect(restored.getModelRole("default")).toBe(selector(primary));
			expect(session.model?.id).toBe(primary.id);
		} finally {
			for (const session of sessions.splice(0)) await session.dispose();
			AgentStorage.close();
		}
	});

	it("selects the fallback immediately on /new while the saved default is still depleted", async () => {
		usage("depleted");
		const session = live(alternate);
		await session.newSession();
		expect(session.model?.id).toBe(fallback.id);
		expect(session.sessionManager.buildSessionContext().models.default).toBe(selector(primary));
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("selects the fallback before an exhausted session finishes resuming", async () => {
		usage("healthy");
		const recorded = live(primary);
		await recorded.setModelTemporary(alternate);
		recorded.sessionManager.appendMessage(createAssistantMessage("saved"));
		await recorded.sessionManager.flush();
		const file = recorded.sessionFile;
		if (!file) throw new Error("Expected persisted session");
		usage("depleted");
		const session = live(primary);
		expect(await session.switchSession(file)).toBe(true);
		expect(session.model?.id).toBe(fallback.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("skips depleted candidates in the configured fallback order", async () => {
		usage("depleted");
		cfgRetryFallbackChains.override(settings, { default: [selector(alternate), selector(fallback)] });
		const { session } = await startup();
		expect(session.model?.id).toBe(fallback.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("refuses startup when every configured alternative is exhausted", async () => {
		vi.spyOn(authStorage.health, "model").mockResolvedValue({ state: "depleted", accounts: [] });
		await expect(startup()).rejects.toThrow(/usage.*depleted|exhausted/i);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("retains the model when another account in its provider pool has quota", async () => {
		vi.spyOn(authStorage.health, "model").mockResolvedValue({
			state: "healthy",
			accounts: [
				{ credentialId: 1, credentialType: "oauth", selected: true, state: "depleted" },
				{ credentialId: 2, credentialType: "oauth", state: "healthy" },
			],
		});
		const { session } = await startup();
		expect(session.model?.id).toBe(primary.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("does not switch after a startup usage probe is cancelled", async () => {
		let observedSignal: AbortSignal | undefined;
		vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, options) => {
			observedSignal = options.signal;
			await new Promise<void>(resolve => {
				options.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { state: "depleted", accounts: [] };
		});
		const { session } = await startup();
		expect(observedSignal?.aborted).toBe(true);
		expect(session.model?.id).toBe(primary.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("preserves the saved default and restores its effort after its cooldown expires", async () => {
		usage("healthy");
		settings.setModelRole("default", `${selector(primary)}:high`);
		const reset = Date.now() + 60_000;
		registry.suppressSelector(selector(primary), reset);
		const session = live(alternate);
		await session.newSession();
		expect(session.model?.id).toBe(alternate.id);
		expect(settings.getModelRole("default")).toBe(`${selector(primary)}:high`);
		expect(registry.isSelectorSuppressed(selector(primary))).toBe(true);
		const clock = vi.spyOn(Date, "now").mockReturnValue(reset + 1);
		try {
			await session.newSession();
			expect(session.model?.id).toBe(primary.id);
			expect(session.thinkingLevel).toBe(Effort.High);
		} finally {
			clock.mockRestore();
		}
	});
});

describe("new-session model scope", () => {
	it("does not restore a default outside the enabled-model scope", async () => {
		usage("healthy");
		cfgEnabledModels.override(settings, [selector(alternate)]);
		const session = live(alternate);
		await session.newSession();
		expect(session.model?.id).toBe(alternate.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});

	it("does not restore a disabled default provider", async () => {
		usage("healthy");
		cfgDisabledProviders.override(settings, [primary.provider]);
		const session = live(fallback);
		await session.newSession();
		expect(session.model?.id).toBe(fallback.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});
});

it("retains an explicit CLI model scope across /new", async () => {
	usage("healthy");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: alternate, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: registry,
		scopedModels: [{ model: alternate }],
	});
	sessions.push(session);
	await session.newSession();
	expect(session.model?.id).toBe(alternate.id);
	expect(settings.getModelRole("default")).toBe(selector(primary));
});

describe("exhausted model selection", () => {
	it.each(["persistent", "temporary"])(
		"rejects %s switches without changing the session, default, or cooldown",
		async mode => {
			const session = live(primary);
			registry.suppressSelector(selector(alternate), Date.now() + 60_000);
			const before = session.sessionManager.getEntries();
			const change =
				mode === "persistent"
					? session.setModel(alternate, "default", { persist: true })
					: session.setModelTemporary(alternate);
			await expect(change).rejects.toThrow(/exhausted|unavailable|limited/i);
			expect(session.model?.id).toBe(primary.id);
			expect(settings.getModelRole("default")).toBe(selector(primary));
			expect(session.sessionManager.getEntries()).toEqual(before);
			expect(registry.isSelectorSuppressed(selector(alternate))).toBe(true);
		},
	);

	it("omits exhausted selectors from available models but retains their catalog definition", () => {
		registry.suppressSelector(selector(alternate), Date.now() + 60_000);
		expect(
			registry.getSelectable().some(model => model.id === alternate.id && model.provider === alternate.provider),
		).toBe(false);
		expect(registry.find(alternate.provider, alternate.id)?.id).toBe(alternate.id);
	});

	it("cycles past an exhausted configured role", async () => {
		const session = live(primary);
		settings.setModelRole("slow", selector(alternate));
		settings.setModelRole("smol", selector(fallback));
		registry.suppressSelector(selector(alternate), Date.now() + 60_000);
		const result = await session.cycleRoleModels(["default", "slow", "smol"]);
		expect(result?.model.id).toBe(fallback.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});
});

describe("cycling away from exhausted current models", () => {
	it.each(["forward", "backward"] as const)("selects the sole usable scoped model (%s)", async direction => {
		const session = live(primary);
		session.setScopedModels([{ model: primary }, { model: fallback }]);
		registry.suppressSelector(selector(primary), Date.now() + 60_000);
		const result = await session.cycleModel(direction);
		expect(result?.model.id).toBe(fallback.id);
	});

	it("selects the sole usable configured role", async () => {
		const session = live(primary);
		settings.setModelRole("smol", selector(fallback));
		registry.suppressSelector(selector(primary), Date.now() + 60_000);
		expect((await session.cycleRoleModels(["default", "smol"]))?.model.id).toBe(fallback.id);
	});

	it("selects the sole usable unscoped model", async () => {
		const session = live(primary);
		vi.spyOn(registry, "getAvailable").mockReturnValue([primary, fallback]);
		registry.suppressSelector(selector(primary), Date.now() + 60_000);
		expect((await session.cycleModel())?.model.id).toBe(fallback.id);
	});
});

describe("startup quota enforcement", () => {
	it("checks exhausted startup models even when runtime usage fallback is disabled", async () => {
		cfgRetryUsageAwareFallback.override(settings, false);
		usage("depleted");
		const { session } = await startup();
		expect(session.model?.id).toBe(fallback.id);
		expect(settings.getModelRole("default")).toBe(selector(primary));
	});
	it("allows a usable reserve candidate at startup without approving future reserve spending", async () => {
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider => ({
			state: provider === primary.provider ? "depleted" : "reserve",
			accounts: [],
		}));
		const { session } = await startup();
		expect(session.model?.id).toBe(fallback.id);
	});
	it("does not select a locally suppressed startup model when usage is unknown", async () => {
		usage("unknown");
		registry.suppressSelector(selector(primary), Date.now() + 60_000);
		const { session } = await startup();
		expect(session.model?.id).toBe(fallback.id);
	});
});

it("preflights the default before a root RPC session announces readiness", async () => {
	usage("depleted");
	const { session } = await startup(SessionManager.inMemory(), false);
	expect(session.model?.id).toBe(fallback.id);
	expect(settings.getModelRole("default")).toBe(selector(primary));
});

it("does not turn a Factory model cooldown into a blanket Bifrost or Droid Core block", () => {
	registry.suppressSelector("bifrost/factory/gpt-5.6-luna", Date.now() + 60_000);
	expect(registry.isSelectorSuppressed("bifrost/factory/gpt-5.6-luna")).toBe(true);
	expect(registry.isSelectorSuppressed("bifrost/factory/glm-5.3")).toBe(false);
	expect(registry.isSelectorSuppressed("bifrost/other/gpt-5.6-luna")).toBe(false);
	registry.suppressSelector("bifrost/factory/glm-5.3", Date.now() + 60_000);
	registry.clearSuppressedSelector("bifrost/factory/gpt-5.6-luna");
	expect(registry.isSelectorSuppressed("bifrost/factory/gpt-5.6-luna")).toBe(false);
	expect(registry.isSelectorSuppressed("bifrost/factory/glm-5.3")).toBe(true);
});

it("does not dispatch when every runtime fallback is depleted", async () => {
	const session = live(primary);
	vi.spyOn(authStorage.health, "model").mockResolvedValue({ state: "depleted", accounts: [] });
	const dispatch = vi.spyOn(session.agent, "prompt").mockResolvedValue();
	await expect(session.prompt("continue")).rejects.toThrow(/usage.*depleted|exhausted/i);
	expect(dispatch).not.toHaveBeenCalled();
	expect(settings.getModelRole("default")).toBe(selector(primary));
});

it("does not dispatch a depleted model when runtime fallback is disabled", async () => {
	const session = live(primary);
	cfgRetryModelFallback.override(settings, false);
	usage("depleted");
	const dispatch = vi.spyOn(session.agent, "prompt").mockResolvedValue();
	await expect(session.prompt("continue")).rejects.toThrow(/usage.*depleted|exhausted/i);
	expect(dispatch).not.toHaveBeenCalled();
});
