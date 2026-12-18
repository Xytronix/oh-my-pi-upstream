/**
 * Fork: `/handback [model|@role]` switches the session model and continues the
 * work on it — retrying an interrupted turn, or prompting a finished one on.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-lifecycle";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import { parseHandoffArgs } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/model-handback";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("/handback", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-handback-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function bundled(provider: Parameters<typeof getBundledModel>[0], id: string): Model {
		const model = getBundledModel(provider, id);
		if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
		return model;
	}

	function createSession(primary: Model, failFirst: boolean) {
		const requested: string[] = [];
		const mock = createMockModel();
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requested.push(`${model.provider}/${model.id}`);
				calls++;
				mock.push(
					failFirst && calls === 1
						? { throw: "400 invalid_request_error: request rejected" }
						: { content: [`ok:${model.provider}/${model.id}`] },
				);
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		settings.setModelRole("default", `${primary.provider}/${primary.id}`);
		const session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		sessions.push(session);
		const outputs: string[] = [];
		const runtime = {
			session,
			settings,
			output: async (text: string) => {
				outputs.push(text);
			},
		} as unknown as SlashCommandRuntime;
		return { session, requested, runtime, outputs };
	}

	const handback = BUILTIN_MODE_SLASH_COMMANDS.find(command => command.name === "handback");

	it("switches to the named model and retries the interrupted turn on it", async () => {
		const primary = bundled("anthropic", "claude-sonnet-4-5");
		const target = bundled("openai", "gpt-4o-mini");
		const { session, requested, runtime } = createSession(primary, true);

		await session.prompt("do the task");
		await session.waitForIdle();
		expect(session.hasInterruptedWork()).toBe(true);

		const result = await handback!.handle!(
			{ name: "handback", args: `${target.provider}/${target.id}`, text: `/handback ${target.id}` },
			runtime,
		);
		await session.waitForIdle();

		expect(result).toMatchObject({ consumed: true, agentInvoked: true });
		expect(session.model?.id).toBe(target.id);
		expect(requested).toEqual([`${primary.provider}/${primary.id}`, `${target.provider}/${target.id}`]);
		expect(session.hasInterruptedWork()).toBe(false);
	});

	it("defaults to @default and asks a finished turn to continue", async () => {
		const primary = bundled("anthropic", "claude-sonnet-4-5");
		const other = bundled("openai", "gpt-4o-mini");
		const { session, runtime } = createSession(primary, false);

		await session.prompt("do the task");
		await session.waitForIdle();
		await session.setModelTemporary(other);
		expect(session.hasInterruptedWork()).toBe(false);

		const result = await handback!.handle!({ name: "handback", args: "", text: "/handback" }, runtime);

		expect(session.model?.id).toBe(primary.id);
		expect(result).toEqual({ prompt: "Continue the current task from where you left off." });
	});

	it("applies an explicit effort when handback stays on the current model", async () => {
		const primary = bundled("anthropic", "claude-sonnet-4-5");
		const { session, runtime } = createSession(primary, true);

		await session.prompt("do the task");
		await session.waitForIdle();
		expect(session.hasInterruptedWork()).toBe(true);

		const result = await handback!.handle!(
			{
				name: "handback",
				args: `${primary.provider}/${primary.id}:low`,
				text: `/handback ${primary.id}:low`,
			},
			runtime,
		);

		expect(result).toMatchObject({ consumed: true, agentInvoked: true });
		expect(session.model?.id).toBe(primary.id);
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it("applies explicit effort for TUI handback when the model is unchanged", async () => {
		const primary = bundled("anthropic", "claude-sonnet-4-5");
		const { session } = createSession(primary, false);
		vi.spyOn(session, "continueWork").mockResolvedValue(undefined);
		const handleTui = handback!.handleTui!;

		await handleTui(
			{ name: "handback", args: `${primary.provider}/${primary.id}:low`, text: `/handback ${primary.id}:low` },
			{
				ctx: {
					session,
					settings: session.settings,
					composer: { setText: vi.fn(), clearDraft: vi.fn() },
					showStatus: vi.fn(),
					switchSessionModel: vi.fn(),
				},
			} as never,
		);

		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it("shares quality-role selection and effort overrides across switch and handoff", async () => {
		const primary = bundled("anthropic", "claude-sonnet-4-5");
		const alternate = bundled("openai", "gpt-4o-mini");
		const { session, runtime } = createSession(primary, false);
		session.settings.setModelRole("slow", `${primary.provider}/${primary.id}:low`);
		await session.setModelTemporary(alternate);
		const switchCommand = BUILTIN_MODE_SLASH_COMMANDS.find(command => command.name === "switch")!;
		await switchCommand.handle!({ name: "switch", args: "@best:high", text: "/switch @best:high" }, runtime);
		expect(session.model?.id).toBe(primary.id);
		expect(session.configuredThinkingLevel()).toBe(Effort.High);
		session.settings.setModelRole("best", `${alternate.provider}/${alternate.id}`);
		expect(parseHandoffArgs("@best keep current work", session, session.settings).target?.model.id).toBe(
			alternate.id,
		);
		expect(parseHandoffArgs("sonnet:low keep current work", session, session.settings).target?.thinkingLevel).toBe(
			Effort.Low,
		);
		await session.setModelTemporary(alternate);
		expect(parseHandoffArgs("default:high keep current work", session, session.settings).target?.model.id).toBe(
			primary.id,
		);
		expect(parseHandoffArgs("@missing-role keep current work", session, session.settings).error).toBeDefined();
	});

	describe("/handoff <model|@role>", () => {
		const handoff = BUILTIN_LIFECYCLE_SLASH_COMMANDS.find(command => command.name === "handoff");

		it("only treats a leading @role or provider/id that resolves as the target", () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const { session } = createSession(primary, false);

			expect(parseHandoffArgs("@default keep the tests", session, session.settings)).toMatchObject({
				target: { model: { id: primary.id }, selector: "@default" },
				instructions: "keep the tests",
			});
			expect(parseHandoffArgs("openai/gpt-4o-mini", session, session.settings)).toMatchObject({
				target: { model: { provider: "openai", id: "gpt-4o-mini" } },
				instructions: undefined,
			});
			// Focus text that merely looks path-like stays focus text.
			expect(parseHandoffArgs("src/auth.ts is broken", session, session.settings)).toEqual({
				instructions: "src/auth.ts is broken",
			});
			expect(parseHandoffArgs("finish the migration", session, session.settings)).toEqual({
				instructions: "finish the migration",
			});
		});

		it("keeps multi-line focus text intact after the target", () => {
			const { session } = createSession(bundled("anthropic", "claude-sonnet-4-5"), false);
			expect(parseHandoffArgs("@default first\n  - keep tests", session, session.settings).instructions).toBe(
				"first\n  - keep tests",
			);
		});

		it("summarizes on the current model, then switches to the target and continues", async () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const target = bundled("openai", "gpt-4o-mini");
			const { session, runtime } = createSession(primary, false);
			const summarizedOn: string[] = [];
			vi.spyOn(session, "compact").mockImplementation(async (instructions, options) => {
				summarizedOn.push(`${session.model?.id}:${options?.mode}:${instructions ?? ""}`);
				return {} as never;
			});

			const result = await handoff!.handle!(
				{
					name: "handoff",
					args: "openai/gpt-4o-mini focus on tests",
					text: "/handoff openai/gpt-4o-mini focus on tests",
				},
				runtime,
			);

			expect(summarizedOn).toEqual([`${primary.id}:handoff:focus on tests`]);
			expect(session.model?.id).toBe(target.id);
			expect(result).toEqual({ prompt: "Continue the current task from where you left off." });
		});

		it("applies an explicit effort when handoff stays on the current model", async () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const { session, runtime } = createSession(primary, false);
			vi.spyOn(session, "compact").mockResolvedValue({} as never);

			const result = await handoff!.handle!(
				{
					name: "handoff",
					args: `${primary.provider}/${primary.id}:low`,
					text: `/handoff ${primary.id}:low`,
				},
				runtime,
			);

			expect(session.model?.id).toBe(primary.id);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
			expect(result).toEqual({ prompt: "Continue the current task from where you left off." });
		});

		it("applies explicit effort for TUI handoff when the model is unchanged", async () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const { session } = createSession(primary, false);
			vi.spyOn(session, "compact").mockResolvedValue({} as never);

			await handoff!.handleTui!(
				{ name: "handoff", args: `${primary.provider}/${primary.id}:low`, text: `/handoff ${primary.id}:low` },
				{
					ctx: {
						session,
						settings: session.settings,
						composer: { setText: vi.fn(), clearDraft: vi.fn() },
						sessionManager: { getEntries: () => [{ type: "message" }, { type: "message" }] },
						handleCompactCommand: vi.fn().mockResolvedValue("ok"),
						showStatus: vi.fn(),
					},
				} as never,
			);

			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		});

		it("retries the summary on the target when the current model fails, and stays put on cancel", async () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const target = bundled("openai", "gpt-4o-mini");
			const failing = createSession(primary, false);
			const summarizedOn: string[] = [];
			vi.spyOn(failing.session, "compact").mockImplementation(async () => {
				summarizedOn.push(failing.session.model?.id ?? "");
				if (failing.session.model?.id === primary.id) throw new Error("400 refused");
				return {} as never;
			});
			const retried = await handoff!.handle!(
				{ name: "handoff", args: "openai/gpt-4o-mini", text: "/handoff openai/gpt-4o-mini" },
				failing.runtime,
			);
			expect(summarizedOn).toEqual([primary.id, target.id]);
			expect(retried).toEqual({ prompt: "Continue the current task from where you left off." });

			const cancelled = createSession(primary, false);
			vi.spyOn(cancelled.session, "compact").mockRejectedValue(new CompactionCancelledError());
			const result = await handoff!.handle!(
				{ name: "handoff", args: "openai/gpt-4o-mini", text: "/handoff openai/gpt-4o-mini" },
				cancelled.runtime,
			);
			expect(cancelled.session.model?.id).toBe(primary.id);
			expect(result).toMatchObject({ consumed: true });
		});

		it("does not retry local failures, and restores the model when the target also fails", async () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const args = { name: "handoff", args: "openai/gpt-4o-mini", text: "/handoff openai/gpt-4o-mini" };
			const local = createSession(primary, false);
			const localSpy = vi.spyOn(local.session, "compact").mockRejectedValue(new Error("Already compacted"));
			await handoff!.handle!(args, local.runtime);
			expect(localSpy).toHaveBeenCalledTimes(1);
			expect(local.session.model?.id).toBe(primary.id);

			const both = createSession(primary, false);
			const bothSpy = vi.spyOn(both.session, "compact").mockRejectedValue(new Error("503 overloaded"));
			const result = await handoff!.handle!(args, both.runtime);
			expect(bothSpy).toHaveBeenCalledTimes(2);
			expect(both.session.model?.id).toBe(primary.id);
			expect(result).toMatchObject({ consumed: true });
		});

		it("runs in the background when the host provides it (RPC) and continues from there", async () => {
			const primary = bundled("anthropic", "claude-sonnet-4-5");
			const target = bundled("openai", "gpt-4o-mini");
			const { session, runtime } = createSession(primary, false);
			vi.spyOn(session, "compact").mockResolvedValue({} as never);
			const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
			let task: Promise<void> | undefined;
			const result = await handoff!.handle!(
				{ name: "handoff", args: "openai/gpt-4o-mini", text: "/handoff openai/gpt-4o-mini" },
				{ ...runtime, runCommandInBackground: run => void (task = run()) },
			);
			expect(result).toMatchObject({ consumed: true });
			await task;
			expect(session.model?.id).toBe(target.id);
			expect(prompt).toHaveBeenCalledWith("Continue the current task from where you left off.");
		});
	});
});
