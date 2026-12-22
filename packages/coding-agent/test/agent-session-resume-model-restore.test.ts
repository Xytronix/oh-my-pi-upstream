import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/**
 * Resuming a session must restore the model that session was last using, even
 * when that model only exists in a discovery-backed provider's roster — the
 * static `getAvailable()` snapshot does not list those rows until discovery has
 * materialized a full snapshot in this process.
 */
describe("AgentSession resume model restore", () => {
	let fixtureDir: TempDir;
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-resume-restore-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("bifrost", "test-key");
		const modelsPath = path.join(fixtureDir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  resume-provider:",
				"    baseUrl: https://resume-provider.test/v1",
				"    api: anthropic-messages",
				"    auth: none",
				"    discovery:",
				"      type: openai-models-list",
			].join("\n"),
		);
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-resume-restore-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) await session.dispose();
		tempDir.removeSync();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	function bundled(id: string): Model {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected bundled model anthropic/${id}`);
		return model;
	}

	/** A session on `startModel` whose last recorded model is `sessionModel`. */
	async function recordSession(
		startModel: Model,
		sessionModel: Model,
		thinkingLevel?: ThinkingLevel,
		registry = modelRegistry,
	): Promise<string> {
		const agent = new Agent({
			initialState: {
				model: startModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Low,
			},
		});
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: registry,
		});
		sessionManager.appendModelChange(`${startModel.provider}/${startModel.id}`);
		sessionManager.appendMessage(createAssistantMessage("first"));
		sessionManager.appendModelChange(`${sessionModel.provider}/${sessionModel.id}`, "temporary");
		if (thinkingLevel !== undefined) sessionManager.appendThinkingLevelChange(thinkingLevel, thinkingLevel);
		await sessionManager.flush();
		const sessionFile = session.sessionFile;
		if (!sessionFile) throw new Error("Expected a session file");
		await session.dispose();
		return sessionFile;
	}

	/** Fresh session on `startModel`, ready to resume another session file. */
	function liveSession(startModel: Model, settings = Settings.isolated(), registry = modelRegistry): AgentSession {
		const agent = new Agent({
			initialState: {
				model: startModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Low,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry: registry,
		});
		return session;
	}

	async function restoreSession(
		sessionFile: string,
		mode: "startup" | "switch",
		startModel: Model,
		settings: Settings,
		registry = modelRegistry,
	): Promise<AgentSession> {
		if (mode === "switch") {
			const live = liveSession(startModel, settings, registry);
			await live.switchSession(sessionFile);
			return live;
		}
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: registry,
			sessionManager: await SessionManager.open(sessionFile, tempDir.path()),
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		session = result.session;
		return session;
	}

	function gatewayRegistry(model: Model): ModelRegistry {
		const { contextWindow, maxTokens } = model;
		if (contextWindow === null || maxTokens === null)
			throw new Error("Expected a gateway model with published limits");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "gateway-models.yml"));
		registry.registerProvider("bifrost", {
			baseUrl: "https://gateway.test/v1",
			api: model.api,
			apiKey: "test-key",
			models: [{ ...toModelSpec(model), contextWindow, maxTokens }],
		});
		return registry;
	}

	it.each(["startup", "switch"] as const)(
		"%s restores a historical direct selector through its exact permitted gateway without changing effort",
		async mode => {
			const launchModel = bundled("claude-sonnet-4-5");
			const historicalModel = bundled("claude-opus-4-5");
			const gateway: Model = {
				...historicalModel,
				provider: "bifrost",
				id: `team-gateway/${historicalModel.provider}/${historicalModel.id}`,
				baseUrl: "https://gateway.test/v1",
			};
			const sessionFile = await recordSession(launchModel, historicalModel, Effort.High);
			const registry = gatewayRegistry(gateway);
			const settings = Settings.isolated({
				enabledModels: ["bifrost/**"],
				modelRoles: { default: `bifrost/team-gateway/${launchModel.provider}/${launchModel.id}:low` },
			});

			const restored = await restoreSession(sessionFile, mode, launchModel, settings, registry);
			expect(restored.model?.provider).toBe("bifrost");
			expect(restored.model?.id).toBe(gateway.id);
			expect(restored.configuredThinkingLevel()).toBe(Effort.High);
			expect(restored.sessionManager.getActiveModelRole()).toBe("temporary");
		},
	);

	it.each([
		["startup", "historical", "opaque-thinking"],
		["switch", "historical", "opaque-thinking"],
		["startup", "bifrost", "team-gateway/historical/opaque-thinking"],
		["switch", "bifrost", "team-gateway/historical/opaque-thinking"],
	] as const)(
		"%s rejects a saved %s/%s gateway alias instead of substituting its logical sibling",
		async (mode, provider, id) => {
			const launchModel = bundled("claude-sonnet-4-5");
			const gateway: Model = {
				...bundled("claude-opus-4-5"),
				provider: "bifrost",
				id: "team-gateway/historical/opaque",
				baseUrl: "https://gateway.test/v1",
			};
			const registry = gatewayRegistry(gateway);
			expect(registry.find("bifrost", `${gateway.id}-thinking`)?.id).toBe(gateway.id);
			const historical: Model = { ...gateway, provider, id };
			const sessionFile = await recordSession(launchModel, historical, Effort.High, registry);

			await expect(
				restoreSession(
					sessionFile,
					mode,
					launchModel,
					Settings.isolated({ enabledModels: ["bifrost/**"] }),
					registry,
				),
			).rejects.toThrow(`Could not restore model ${provider}/${id}`);
			if (mode === "switch") expect(session.model).toBe(launchModel);
		},
	);

	it.each([
		["startup", "historical", "opaque:high"],
		["switch", "historical", "opaque:high"],
		["startup", "bifrost", "team-gateway/historical/opaque:high"],
		["switch", "bifrost", "team-gateway/historical/opaque:high"],
	] as const)(
		"%s parses saved effort in %s/%s rather than treating a gateway wire alias as a literal model id",
		async (mode, provider, id) => {
			const launchModel = bundled("claude-sonnet-4-5");
			const gateway: Model = {
				...bundled("claude-opus-4-5"),
				provider: "bifrost",
				id: "team-gateway/historical/opaque",
				baseUrl: "https://gateway.test/v1",
				thinking: {
					mode: "effort",
					efforts: [Effort.Low, Effort.High],
					defaultLevel: Effort.Low,
					effortRouting: { high: "team-gateway/historical/opaque:high" },
				},
			};
			const registry = gatewayRegistry(gateway);
			expect(registry.find("bifrost", `${gateway.id}:high`)?.id).toBe(gateway.id);
			const historical: Model = { ...gateway, provider, id };
			const sessionFile = await recordSession(launchModel, historical, undefined, registry);

			const restored = await restoreSession(
				sessionFile,
				mode,
				launchModel,
				Settings.isolated({ enabledModels: ["bifrost/**"] }),
				registry,
			);
			expect(restored.model?.provider).toBe("bifrost");
			expect(restored.model?.id).toBe(gateway.id);
			expect(restored.configuredThinkingLevel()).toBe(Effort.High);
		},
	);

	it.each(["startup", "switch"] as const)(
		"%s rejects a forbidden direct identity when only a different gateway model is available",
		async mode => {
			const launchModel = bundled("claude-sonnet-4-5");
			const historicalModel = bundled("claude-opus-4-5");
			const otherGateway: Model = {
				...launchModel,
				provider: "bifrost",
				id: `team-gateway/${launchModel.provider}/${launchModel.id}`,
				baseUrl: "https://gateway.test/v1",
			};
			const sessionFile = await recordSession(launchModel, historicalModel, Effort.High);
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
				provider === otherGateway.provider && id === otherGateway.id ? otherGateway : find(provider, id),
			);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([otherGateway]);
			const settings = Settings.isolated({
				enabledModels: ["bifrost/**"],
				modelRoles: { default: `${otherGateway.provider}/${otherGateway.id}:low` },
			});

			await expect(restoreSession(sessionFile, mode, launchModel, settings)).rejects.toThrow(
				`Could not restore model ${historicalModel.provider}/${historicalModel.id}`,
			);
			if (mode === "switch") expect(session.model).toBe(launchModel);
		},
	);

	it.each(["startup", "switch"] as const)(
		"%s rejects a restored gateway whose metadata cannot preserve the saved effort",
		async mode => {
			const launchModel = bundled("claude-sonnet-4-5");
			const historicalModel = bundled("claude-opus-4-5");
			const gateway: Model = {
				...historicalModel,
				provider: "bifrost",
				id: `team-gateway/${historicalModel.provider}/${historicalModel.id}`,
				baseUrl: "https://gateway.test/v1",
				thinking: { mode: "effort", efforts: [Effort.Low], defaultLevel: Effort.Low },
			};
			const sessionFile = await recordSession(launchModel, historicalModel, Effort.High);
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
				provider === gateway.provider && id === gateway.id ? gateway : find(provider, id),
			);
			const settings = Settings.isolated({ enabledModels: ["bifrost/**"] });

			await expect(restoreSession(sessionFile, mode, launchModel, settings)).rejects.toThrow(
				"Could not restore effort high",
			);
			if (mode === "switch") expect(session.model).toBe(launchModel);
		},
	);

	it.each(["startup", "switch"] as const)(
		"%s resumes a session saved with thinking off at the lowest effort of a model that must think",
		async mode => {
			const launchModel = bundled("claude-sonnet-4-5");
			const sessionModel = bundled("claude-opus-5-6");
			const sessionFile = await recordSession(launchModel, sessionModel, ThinkingLevel.Off);

			const restored = await restoreSession(sessionFile, mode, launchModel, Settings.isolated());
			expect(restored.model?.id).toBe(sessionModel.id);
			expect(restored.thinkingLevel).toBe(Effort.Low);
		},
	);

	it("preserves a historical native wire tier's effort when mapping its identity through the gateway", async () => {
		const launchModel = bundled("claude-sonnet-4-5");
		const native: Model = {
			...bundled("claude-opus-4-5"),
			provider: "cursor",
			api: "cursor-agent",
			id: "native",
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
				defaultLevel: Effort.Low,
				effortRouting: { low: "native-low", high: "native-high" },
			},
		};
		const historical = { ...native, id: "native-high" };
		const gateway: Model = { ...native, provider: "bifrost", id: "team-gateway/cursor/native-high" };
		const sessionFile = await recordSession(launchModel, historical);
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) => {
			if (provider === "cursor" && (id === native.id || id === historical.id)) return native;
			if (provider === gateway.provider && id === gateway.id) return gateway;
			return find(provider, id);
		});

		const restored = await restoreSession(
			sessionFile,
			"switch",
			launchModel,
			Settings.isolated({ enabledModels: ["bifrost/**"] }),
		);
		expect(restored.model?.provider).toBe("bifrost");
		expect(restored.model?.id).toBe(gateway.id);
		expect(restored.configuredThinkingLevel()).toBe(Effort.High);
	});

	it("does not strip an effort-looking suffix from an opaque historical model id known by its gateway", async () => {
		const launchModel = bundled("claude-sonnet-4-5");
		const historical: Model = { ...bundled("claude-opus-4-5"), provider: "historical", id: "opaque:high" };
		const gateway: Model = {
			...historical,
			provider: "bifrost",
			id: "team-gateway/historical/opaque:high",
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High], defaultLevel: Effort.Low },
		};
		const sessionFile = await recordSession(launchModel, historical);
		const registry = gatewayRegistry(gateway);
		const restored = await restoreSession(
			sessionFile,
			"switch",
			launchModel,
			Settings.isolated({ enabledModels: ["bifrost/**"] }),
			registry,
		);

		expect(restored.model?.id).toBe(gateway.id);
		expect(restored.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it.each(["startup", "switch"] as const)(
		"%s does not admit a longer gateway sibling outside an exact enabled-model scope",
		async mode => {
			const launchModel = bundled("claude-sonnet-4-5");
			const historical: Model = { ...bundled("claude-opus-4-5"), provider: "historical", id: "shared-pro" };
			const permitted: Model = {
				...historical,
				provider: "bifrost",
				id: "team-gateway/historical/shared",
				baseUrl: "https://gateway.test/v1",
			};
			const forbidden = { ...permitted, id: "team-gateway/historical/shared-pro" };
			const sessionFile = await recordSession(launchModel, historical, Effort.High);
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) => {
				if (provider === "bifrost" && id === permitted.id) return permitted;
				if (provider === "bifrost" && id === forbidden.id) return forbidden;
				return find(provider, id);
			});
			vi.spyOn(modelRegistry, "getAll").mockReturnValue([launchModel, permitted, forbidden]);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([permitted, forbidden]);
			const settings = Settings.isolated({ enabledModels: [`${permitted.provider}/${permitted.id}`] });

			await expect(restoreSession(sessionFile, mode, launchModel, settings)).rejects.toThrow(
				"Could not restore model historical/shared-pro",
			);
			if (mode === "switch") expect(session.model).toBe(launchModel);
		},
	);

	it.each(["startup", "switch"] as const)(
		"%s migrates a historical direct Bifrost selector through one exact permitted gateway envelope",
		async mode => {
			const launchModel = bundled("claude-sonnet-4-5");
			const direct: Model = {
				...bundled("claude-opus-4-5"),
				provider: "bifrost",
				id: "vendor/primary",
				baseUrl: "https://gateway.test/v1",
			};
			const gateway = { ...direct, id: "team-gateway/bifrost/vendor/primary" };
			const sessionFile = await recordSession(launchModel, direct, Effort.High);
			const find = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) => {
				if (provider === "bifrost" && id === direct.id) return direct;
				if (provider === "bifrost" && id === gateway.id) return gateway;
				return find(provider, id);
			});
			vi.spyOn(modelRegistry, "getAll").mockReturnValue([direct, gateway]);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([direct, gateway]);
			const settings = Settings.isolated({ enabledModels: [`${gateway.provider}/${gateway.id}`] });

			const restored = await restoreSession(sessionFile, mode, launchModel, settings);
			expect(restored.model?.provider).toBe("bifrost");
			expect(restored.model?.id).toBe(gateway.id);
			expect(restored.configuredThinkingLevel()).toBe(Effort.High);
		},
	);

	it("does not add a second envelope to an unavailable saved gateway identity", async () => {
		const launchModel = bundled("claude-sonnet-4-5");
		const historical: Model = {
			...bundled("claude-opus-4-5"),
			provider: "bifrost",
			id: "team-gateway/historical/primary",
		};
		const recursive = {
			...historical,
			id: "team-gateway/bifrost/team-gateway/historical/primary",
			baseUrl: "https://gateway.test/v1",
		};
		const sessionFile = await recordSession(launchModel, historical, Effort.High);
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === recursive.provider && id === recursive.id ? recursive : find(provider, id),
		);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([launchModel, recursive]);

		await expect(
			restoreSession(sessionFile, "switch", launchModel, Settings.isolated({ enabledModels: ["bifrost/**"] })),
		).rejects.toThrow(`Could not restore model ${historical.provider}/${historical.id}`);
		expect(session.model).toBe(launchModel);
	});

	it("restores a session model that the static availability snapshot omits", async () => {
		const launchModel = bundled("claude-sonnet-4-5");
		const resumedModel = bundled("claude-opus-4-5");
		const sessionFile = await recordSession(launchModel, resumedModel);

		// Discovery-backed rosters are absent from getAvailable() until a full
		// snapshot exists; find() still resolves them from the provider lookup.
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([launchModel]);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === resumedModel.provider && id === resumedModel.id ? resumedModel : undefined,
		);

		const live = liveSession(launchModel);
		expect(await live.switchSession(sessionFile)).toBe(true);
		expect(live.model?.id).toBe(resumedModel.id);
	});

	it("runs one provider-scoped discovery pass when the model is not resolvable yet", async () => {
		const launchModel = bundled("claude-sonnet-4-5");
		const resumedModel: Model = {
			...bundled("claude-opus-4-5"),
			provider: "resume-provider",
			baseUrl: "https://resume-provider.test/v1",
		};
		const sessionFile = await recordSession(launchModel, resumedModel);

		let discovered = false;
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([launchModel]);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			discovered && provider === resumedModel.provider && id === resumedModel.id ? resumedModel : undefined,
		);
		const refresh = vi.spyOn(modelRegistry, "refreshDiscoverableProviders").mockImplementation(async () => {
			discovered = true;
		});

		const live = liveSession(launchModel);
		expect(await live.switchSession(sessionFile)).toBe(true);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledWith(new Set([resumedModel.provider]), "online-if-uncached");
		expect(live.model?.id).toBe(resumedModel.id);
		expect(live.model?.provider).toBe(resumedModel.provider);
	});

	it("rejects an unresolvable session model and preserves the active session", async () => {
		const launchModel = bundled("claude-sonnet-4-5");
		const resumedModel = bundled("claude-opus-4-5");
		const sessionFile = await recordSession(launchModel, resumedModel);
		const targetManager = await SessionManager.open(sessionFile, tempDir.path());
		await targetManager.setSessionName("Unavailable transcript", "user");
		await targetManager.close();

		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([launchModel]);
		vi.spyOn(modelRegistry, "find").mockReturnValue(undefined);

		const live = liveSession(launchModel);
		const activeMessage = createAssistantMessage("current");
		live.sessionManager.appendMessage(activeMessage);
		live.agent.replaceMessages([activeMessage]);
		await live.sessionManager.setSessionName("Keep the active investigation", "user");
		const agents = new AgentRegistry();
		const ref = agents.register({
			id: "Main",
			displayName: "coordinator",
			kind: "main",
			session: live,
			status: "idle",
		});
		const stopSync = agents.syncSessionTitle(ref.id, live);
		const observedTitles: Array<string | undefined> = [];
		const stopObserving = live.sessionManager.onSessionNameChanged(() => {
			observedTitles.push(live.sessionManager.getSessionName());
		});
		await live.sessionManager.flush();
		const activeSessionFile = live.sessionFile;
		const activeSessionId = live.sessionId;
		const activeBranch = live.sessionManager.getBranch();
		expect(activeSessionFile).toBeString();
		expect(activeSessionFile).not.toBe(sessionFile);

		await expect(live.switchSession(sessionFile)).rejects.toThrow(
			`Could not restore model ${resumedModel.provider}/${resumedModel.id}`,
		);
		expect(live.sessionFile).toBe(activeSessionFile);
		expect(live.sessionId).toBe(activeSessionId);
		expect(live.model).toBe(launchModel);
		expect(live.sessionManager.getBranch()).toEqual(activeBranch);
		expect(live.agent.state.messages).toEqual([activeMessage]);
		expect(live.sessionManager.getSessionName()).toBe("Keep the active investigation");
		expect(ref.sessionTitle).toBe("Keep the active investigation");
		expect(observedTitles).toEqual([]);
		await live.setSessionName("Continue the active investigation", "user");
		expect(ref.sessionTitle).toBe("Continue the active investigation");
		expect(observedTitles).toEqual(["Continue the active investigation"]);
		stopObserving();
		stopSync();
	});
});
