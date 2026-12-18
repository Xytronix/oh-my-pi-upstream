import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("session eval bridge tool reconciliation", () => {
	const sessions: AgentSession[] = [];
	const registries: Array<{ authStorage: AuthStorage; directory: TempDir }> = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const { authStorage, directory } of registries.splice(0)) {
			authStorage.close();
			directory.removeSync();
		}
	});

	function model(provider: string): Model {
		return buildModel({
			id: `${provider}-test`,
			name: provider,
			api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
			provider,
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		});
	}

	function tool(name: string): AgentTool {
		return {
			name,
			label: name,
			description: name,
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: name }] };
			},
		};
	}

	function createSession(
		settings: Settings,
		rebuildSystemPrompt: (
			names: string[],
			tools: Map<string, AgentTool>,
		) => Promise<{ systemPrompt: string[] }> = async names => ({ systemPrompt: [`tools:${names.join(",")}`] }),
		setActiveToolNames?: (names: Iterable<string>) => void,
		extraTools: AgentTool[] = [],
	): { session: AgentSession; directModel: Model; alternateModel: Model } {
		const alternateModel = model("openai-codex");
		const directModel = model("openai");
		const tools = [tool("eval"), tool("read"), ...extraTools];
		const directory = TempDir.createSync("@pi-session-eval-bridge-");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai-codex", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		registries.push({ authStorage, directory });
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: alternateModel, systemPrompt: [], tools } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage, directory.join("models.yml")),
			toolRegistry: new Map(tools.map(value => [value.name, value])),
			builtInToolNames: tools.map(value => value.name),
			rebuildSystemPrompt,
			setActiveToolNames,
		});
		sessions.push(session);
		return { session, directModel, alternateModel };
	}
	test("prompt rebuilds receive the complete selected tool inventory", async () => {
		const toolCalls: string[][] = [];
		const { session, directModel } = createSession(Settings.isolated(), async names => {
			toolCalls.push([...names]);
			return { systemPrompt: [`tools:${names.join(",")}`] };
		});

		await session.setActiveToolsByName(["eval", "read"]);
		expect(toolCalls.at(-1)).toEqual(["eval", "read"]);

		await session.setModel(directModel);
		expect(toolCalls.at(-1)).toEqual(["eval", "read"]);
	});

	test("model switches preserve the full selected set", async () => {
		const { session, directModel, alternateModel } = createSession(Settings.isolated());
		await session.setActiveToolsByName(["eval", "read"]);
		expect(session.getEnabledToolNames()).toEqual(["eval", "read"]);
		expect(session.agent.state.tools.map(value => value.name)).toEqual(["eval", "read"]);

		await session.setModel(directModel);
		expect(session.agent.state.tools.map(value => value.name)).toEqual(["eval", "read"]);

		await session.setModel(alternateModel);
		expect(session.agent.state.tools.map(value => value.name)).toEqual(["eval", "read"]);
	});

	test("a caller slate without eval remains selected and bridge-reachable", async () => {
		const { session } = createSession(Settings.isolated());

		await session.setActiveToolsByName(["read"]);

		expect(session.getEnabledToolNames()).toEqual(["read"]);
		expect(session.getActiveToolNames()).toEqual(["read"]);
		expect(session.getToolForEvalBridge("read")?.name).toBe("read");
	});

	test("retains the startup tools array when reconciliation keeps the exact roster", async () => {
		const { session } = createSession(Settings.isolated());
		const startupTools = session.agent.state.tools;

		await session.setActiveToolsByName(["eval", "read"]);

		expect(session.agent.state.tools).toBe(startupTools);
	});

	test("the captured enabled slate restores a transiently narrow live tool set", async () => {
		const { session } = createSession(Settings.isolated());
		const enabled = session.getEnabledToolNames();
		session.agent.setTools([]);
		await session.setActiveToolsByName(enabled);

		expect(session.getEnabledToolNames()).toEqual(["eval", "read"]);
		expect(session.getActiveToolNames()).toEqual(["eval", "read"]);
	});

	test("Vibe teardown preserves selected eval bridge tools", async () => {
		const { session } = createSession(Settings.isolated());
		await session.setActiveToolsByName(["eval", "read"]);

		await session.removeVibeToolsPreservingActive();

		expect(session.getEnabledToolNames()).toEqual(["eval", "read"]);
		expect(session.getToolForEvalBridge("read")?.name).toBe("read");
	});

	test("selected task retains eager delegation", async () => {
		const settings = Settings.isolated({
			"task.eager": "always",
			"todo.enabled": false,
		});
		const { session } = createSession(settings, undefined, undefined, [tool("task")]);
		await session.setActiveToolsByName(["eval", "task"]);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);

		await session.prompt("implement the parser");

		const messages = promptSpy.mock.calls[0]?.[0] as unknown as Array<{ customType?: string }>;
		expect(session.getActiveToolNames()).toEqual(["eval", "task"]);
		expect(messages.some(message => message.customType === "eager-task-prelude")).toBe(true);
	});

	test("selected task retains orchestration notices", async () => {
		const { session } = createSession(Settings.isolated(), undefined, undefined, [tool("task")]);
		await session.setActiveToolsByName(["eval", "task"]);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);

		await session.prompt("please orchestrate and workflowz this");

		const messages = promptSpy.mock.calls[0]?.[0] as unknown as Array<{ customType?: string }>;
		expect(messages.map(message => message.customType).filter(Boolean)).toEqual([
			"orchestrate-notice",
			"workflow-notice",
		]);
	});

	test("prompt refresh preserves the selected tool predicate", async () => {
		const predicateUpdates: string[][] = [];
		const { session } = createSession(Settings.isolated(), undefined, names => predicateUpdates.push([...names]));
		await session.setActiveToolsByName(["eval", "read"]);
		expect(predicateUpdates.at(-1)).toEqual(["eval", "read"]);

		await session.proposeHeadRefresh();

		expect(predicateUpdates.at(-1)).toEqual(["eval", "read"]);
	});

	test("failed tool application leaves the direct and eval bridge surfaces unchanged", async () => {
		const { session } = createSession(Settings.isolated(), async () => {
			throw new Error("rebuild failed");
		});
		const startupTools = session.agent.state.tools;

		await expect(session.setActiveToolsByName(["read"])).rejects.toThrow("rebuild failed");
		expect(session.agent.state.tools).toBe(startupTools);
		expect(session.getEnabledToolNames()).toEqual(["eval", "read"]);
		expect(session.getActiveToolNames()).toEqual(["eval", "read"]);
	});

	test("plan guidance distinguishes a selected task tool from unavailable delegation", async () => {
		async function planPrompt(extraTools: AgentTool[], names: string[]): Promise<string> {
			const { session } = createSession(Settings.isolated(), undefined, undefined, extraTools);
			await session.setActiveToolsByName(names);
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			await session.sendPlanModeContext();
			const planMessage = session.state.messages.find(
				message => (message as { customType?: string }).customType === "plan-mode-context",
			);
			return String((planMessage as { content?: string })?.content);
		}
		const available = await planPrompt([tool("task")], ["eval", "task"]);
		const unavailable = await planPrompt([], ["eval"]);
		expect(available).not.toBe(unavailable);
	});
});
