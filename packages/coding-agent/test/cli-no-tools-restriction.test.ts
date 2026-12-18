import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { bindPreparedExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CustomTool, createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// `--no-tools` must give the model exactly the `--tools` names. It used to clear
// only the built-in list, so auto-learn, memory, Auto-QA, MCP, extension and
// custom tools still reached the model and `-p --no-tools` runs wrote managed
// skills and long-term memories into the real profile.

function fixtureTool(name: string, extra: Partial<CustomTool> = {}): CustomTool {
	return {
		name,
		label: name,
		description: `Fixture tool ${name}.`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
		...extra,
	};
}

const extensionTool: ExtensionFactory = pi => {
	pi.registerTool({
		name: "ext_tool",
		label: "ext_tool",
		description: "Extension fixture tool.",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "ext_tool" }] }),
	});
};

describe("--no-tools", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-no-tools-");
		authStorage = createInMemoryAuthStorage();
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});
	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	it.each([
		{ launch: "--no-tools", args: ["--no-tools", "--tools", "read"], expected: ["read"] },
		{ launch: "Supervisor", args: ["--tools", "read"], expected: ["read"] },
		{
			launch: "Supervisor with a named extension",
			args: ["--tools", "read,ext_tool"],
			expected: ["ext_tool", "read"],
		},
	])(
		"$launch keeps the allowlist despite auto-learn, memory, Auto-QA, MCP and extensions",
		async ({ args, expected }) => {
			// Auto-learn plus mnemopi is the profile that widened the list with
			// manage_skill, learn, recall, retain, reflect and memory_edit.
			const settings = Settings.isolated({
				"autolearn.enabled": true,
				"memory.backend": "mnemopi",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"dev.autoqa": true,
			});
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const previous = process.env.OMP_SUPERVISOR_CHILD;
			const parsed = parseArgs([...args]);
			if (!parsed.noTools) process.env.OMP_SUPERVISOR_CHILD = "1";
			const options = await buildSessionOptions(parsed, [], sessionManager, modelRegistry, settings).finally(() => {
				if (previous === undefined) delete process.env.OMP_SUPERVISOR_CHILD;
				else process.env.OMP_SUPERVISOR_CHILD = previous;
			});
			const eventBus = new EventBus();
			const preloadedExtensions = await bindPreparedExtensions(
				[{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: extensionTool, error: null }],
				tempDir.path(),
				eventBus,
			);
			({ session } = await createAgentSession({
				...options,
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				sessionManager,
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				skipPythonPreflight: true,
				eventBus,
				preloadedExtensions,
				customTools: [fixtureTool("sdk_tool")],
				mcpTools: [fixtureTool("mcp__fixture_ping", { mcpServerName: "fixture", mcpToolName: "ping" })],
			}));

			expect(session.getEnabledToolNames().toSorted()).toEqual([...expected]);
			const prompt = session.systemPrompt.join("\n");
			for (const absent of ["manage_skill", "long-term memory", "report_issue"])
				expect(prompt).not.toContain(absent);
		},
	);

	it("rejects explicit extensions, which a --no-tools session would not load", () => {
		expect(() => parseArgs(["--no-tools", "-e", "./ext.ts"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--no-tools", "--hook", "./hook.ts"])).toThrow(CliUsageError);
	});
});
