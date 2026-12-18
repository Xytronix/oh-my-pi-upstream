/**
 * Focused subagent views run the commands that act on the viewed session: `/btw`
 * asks about the focused transcript, `/copy` picks from it, `/export` writes it,
 * `/jobs` lists its background jobs, `/usage` reports account-wide limits, and the
 * model and thinking controls (`/model`, `/effort`, their keys) and `/retry` act on
 * it. Session reports (`/tools`, `/dump`, `/context`, `/session info`, `/stats`,
 * `/trace`, `/share`, `/dirs`, `/todo`, `/advisor status`, `/memory view`,
 * `/rename`, `/changelog`) run the same TUI handler as the main session, against
 * the viewed session.
 * Host-only, workspace-relocation, main-mode and mutating forms (`/compact`,
 * `/usage reset`, `/jobs kill`, `/session delete`) still require returning to main.
 * External and parked native views share Main's render session, so every
 * command must remain in the worker draft instead.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { Composer } from "../src/ui/composer/composer";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import type { WorkerView } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { printRows } from "../src/ui/print-rows";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

function createFocusedContext(backend: WorkerView["backend"] = "native", parked = false) {
	const editor = new Composer();
	vi.spyOn(editor, "addToHistory");
	const resume = vi.fn(async () => {});
	const prompt = vi.fn<WorkerView["prompt"]>(async (_text, options) => {
		// The native adapter resumes the worker's unanswered turn for a continue shortcut.
		if (backend === "native" && options.continueTurn) await resume();
	});
	const sessionPrompt = vi.fn(async () => {});
	const worker: WorkerView = {
		id: "Worker",
		backend,
		capabilities: {
			steer: { available: true },
			followUp:
				backend === "supervisor" ? { available: false, reason: "Follow-up is unavailable" } : { available: true },
			interrupt: { available: false, reason: "The worker has no active native turn to interrupt" },
			cancel: { available: true },
			resume: parked ? { available: true } : { available: false, reason: "The worker is already live" },
			images:
				backend === "supervisor" ? { available: false, reason: "Images are unavailable" } : { available: true },
		},
		isStreaming: false,
		messages: [],
		prompt,
		interrupt: async () => {},
		cancel: async () => {},
		resume: async () => "Worker",
	};
	const session = {
		isStreaming: false,
		isCompacting: false,
		extensionRunner: undefined,
		queuedMessageCount: 0,
		customCommands: [],
		promptTemplates: [],
		prompt: sessionPrompt,
		resume,
		abort: vi.fn(async () => {}),
	};
	const viewSession =
		backend === "supervisor" || parked
			? session
			: {
					isStreaming: false,
					queuedMessageCount: 0,
					prompt: sessionPrompt,
					resume,
					abort: vi.fn(async () => {}),
				};
	const ctx = {
		composer: editor,
		session,
		viewSession,
		commandSession: () => viewSession,
		focusedAgentId: "Worker",
		focusedWorker: worker,
		restoreWorkerDraft: vi.fn<InteractiveModeContext["restoreWorkerDraft"]>((_id, text) => {
			editor.setText(text);
		}),
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		collabGuest: false,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		handleSessionCommand: vi.fn(async () => {}),
		handleContextCommand: vi.fn(async () => {}),
		handleUsageCommand: vi.fn(async () => {}),
		handleExportCommand: vi.fn(async () => {}),
		handleCompactCommand: vi.fn(async () => {}),
		handleBtwCommand: vi.fn(async () => {}),
		handleJobsCommand: vi.fn(async () => {}),
		showResetUsageSelector: vi.fn(async () => {}),
		withLocalSubmission: vi.fn(async <T>(_text: string, fn: () => Promise<T>) => fn()),
		settings: Settings.isolated(),
	};
	return { ctx: ctx as unknown as InteractiveModeContext, raw: ctx, editor, prompt, resume, sessionPrompt };
}

async function submit(text: string, backend: WorkerView["backend"] = "native", parked = false) {
	const focused = createFocusedContext(backend, parked);
	const controller = new InputController(focused.ctx);
	controller.setupEditorSubmitHandler();
	focused.editor.setText(text);
	focused.editor.submit();
	await controller.waitForSubmissionDispatches();
	return focused;
}

/**
 * A live native focused view whose viewed session gets `view`'s fields, the context
 * `ctx`'s and the main session `session`'s; `submit` sends a draft through the editor.
 */
function createFocused<V extends object = object, S extends object = object>(
	view: V = {} as V,
	ctx: object = {},
	session: S = {} as S,
) {
	const focused = createFocusedContext();
	Object.assign(focused.raw.viewSession, view);
	Object.assign(focused.raw.session, session);
	Object.assign(focused.raw, ctx);
	const controller = new InputController(focused.ctx);
	controller.setupEditorSubmitHandler();
	const submitDraft = async (text: string) => {
		focused.editor.setText(text);
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();
	};
	return { ...focused, ctx: focused.raw, view: focused.raw.viewSession, controller, submit: submitDraft };
}

async function submitFocused(text: string) {
	const t = createFocused();
	await t.submit(text);
	return t;
}

describe("focused subagent view slash commands", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("resumes . and c through the focused native adapter without adding a prompt", async () => {
		for (const shortcut of [".", "c"]) {
			const { prompt, resume, sessionPrompt, editor, raw } = await submit(shortcut);
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(prompt).toHaveBeenCalledWith(shortcut, { streamingBehavior: "steer", continueTurn: true });
			expect(resume).toHaveBeenCalledTimes(1);
			expect(editor.addToHistory).toHaveBeenCalledWith(shortcut, [shortcut]);
			expect(editor.text()).toBe("");
			expect(sessionPrompt).not.toHaveBeenCalled();
			expect(raw.restoreWorkerDraft).not.toHaveBeenCalled();
			expect(raw.withLocalSubmission).not.toHaveBeenCalled();
		}
	});

	it.each([".", "c"])("restores the focused %s shortcut when the target is busy", async shortcut => {
		const { ctx, raw, editor, prompt, sessionPrompt } = createFocusedContext();
		const busyError = new AgentBusyError();
		prompt.mockImplementationOnce(async () => {
			expect(editor.text()).toBe("");
			throw busyError;
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText(shortcut);
		editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(editor.addToHistory).toHaveBeenCalledWith(shortcut, [shortcut]);
		expect(raw.restoreWorkerDraft).toHaveBeenCalledTimes(1);
		expect(raw.restoreWorkerDraft).toHaveBeenCalledWith("Worker", shortcut, undefined, undefined);
		expect(editor.text()).toBe(shortcut);
		expect(raw.showError).toHaveBeenCalledTimes(1);
		expect(raw.showError).toHaveBeenCalledWith(busyError.message);
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledWith(shortcut, { streamingBehavior: "steer", continueTurn: true });
		expect(sessionPrompt).not.toHaveBeenCalled();
		expect(raw.withLocalSubmission).not.toHaveBeenCalled();
	});

	it("retries the focused agent's failed turn with /retry, leaving the main session alone", async () => {
		const focused = createFocusedContext();
		const retryFocused = vi.fn(async () => true);
		const retryMain = vi.fn(async () => true);
		Object.assign(focused.raw.viewSession, { retry: retryFocused });
		Object.assign(focused.raw.session, { retry: retryMain });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/retry");
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(retryFocused).toHaveBeenCalledTimes(1);
		expect(retryMain).not.toHaveBeenCalled();
		expect(focused.prompt).not.toHaveBeenCalled();
		expect(focused.raw.showStatus).not.toHaveBeenCalled();
	});

	it.each([
		["/session", "handleSessionCommand"],
		["/session info", "handleSessionCommand"],
		["/context", "handleContextCommand"],
	] as const)("runs %p against the focused view instead of steering the agent", async (text, handler) => {
		const { raw, prompt, editor } = await submit(text);
		expect(raw[handler]).toHaveBeenCalledTimes(1);
		expect(raw[handler]).toHaveBeenCalledWith();
		expect(prompt).not.toHaveBeenCalled();
		expect(editor.text()).toBe("");
	});

	it("runs /usage from the focused view", async () => {
		const { raw, prompt } = await submit("/usage");
		expect(raw.handleUsageCommand).toHaveBeenCalledTimes(1);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("runs /jobs from the focused view", async () => {
		for (const [text, full] of [
			["/jobs", false],
			["/jobs full", true],
		] as const) {
			const { raw, prompt } = await submit(text);
			expect(raw.handleJobsCommand).toHaveBeenCalledTimes(1);
			expect(raw.handleJobsCommand).toHaveBeenCalledWith({ full });
			expect(prompt).not.toHaveBeenCalled();
		}
	});

	it("runs /export with its arguments from the focused view", async () => {
		const { raw, prompt } = await submit("/export out.html");
		expect(raw.handleExportCommand).toHaveBeenCalledWith("/export out.html");
		expect(prompt).not.toHaveBeenCalled();
	});

	it("runs /btw with its question from the focused view instead of steering the agent", async () => {
		const { raw, prompt } = await submit("/btw what is it doing?");
		expect(raw.handleBtwCommand).toHaveBeenCalledWith("what is it doing?", undefined);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("copies the focused agent's last code block with /copy code instead of steering the agent", async () => {
		const copySpy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const codeMessage = (code: string) =>
			({
				role: "assistant",
				content: [{ type: "text", text: `\`\`\`ts\n${code}\n\`\`\`` }],
			}) as unknown as AgentMessage;
		const focused = createFocusedContext();
		Object.assign(focused.raw.session, { messages: [codeMessage("const main = 1;")] });
		Object.assign(focused.raw.viewSession, { messages: [codeMessage("const worker = 1;")] });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/copy code");
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(copySpy).toHaveBeenCalledWith("const worker = 1;");
		expect(focused.prompt).not.toHaveBeenCalled();
	});

	it("answers a side file command from the focused view and releases its draft", async () => {
		const focused = createFocusedContext();
		Object.assign(focused.raw, { fileSlashCommands: new Set(["sitrep"]) });
		Object.assign(focused.raw.session, {
			slashCommands: [
				{
					name: "sitrep",
					description: "",
					content: "Report. Focus: $ARGUMENTS",
					side: true,
					source: "via OMP User",
				},
			],
		});
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/sitrep the migration");
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();
		expect(focused.raw.handleBtwCommand).toHaveBeenCalledWith(
			"Report. Focus: the migration",
			undefined,
			"/sitrep the migration",
		);
		expect(focused.editor.text()).toBe("");
		expect(focused.prompt).not.toHaveBeenCalled();
	});

	it("keeps a builtin gated to the main session when a side file command shares its name", async () => {
		const focused = createFocusedContext();
		Object.assign(focused.raw, { fileSlashCommands: new Set(["clear"]) });
		Object.assign(focused.raw.session, {
			slashCommands: [{ name: "clear", description: "", content: "Side", side: true, source: "via OMP User" }],
		});
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/clear");
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();
		expect(focused.raw.handleBtwCommand).not.toHaveBeenCalled();
		expect(focused.raw.showStatus).toHaveBeenCalledTimes(1);
		expect(focused.editor.text()).toBe("/clear");
	});

	it.each(["/effort high", "/thinking high"])("sets focused thinking with %s, leaving Main alone", async text => {
		const focused = createFocusedContext();
		const setFocusedThinking = vi.fn();
		const setMainThinking = vi.fn();
		Object.assign(focused.raw.viewSession, {
			model: { provider: "anthropic", id: "claude-sonnet", reasoning: true },
			getAvailableEffortSelectors: () => ["off", "auto", "low", "medium", "high"],
			setThinkingLevel: setFocusedThinking,
		});
		Object.assign(focused.raw.session, { setThinkingLevel: setMainThinking });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText(text);
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(setFocusedThinking).toHaveBeenCalledWith("high");
		expect(setMainThinking).not.toHaveBeenCalled();
		expect(focused.prompt).not.toHaveBeenCalled();
	});

	it("opens the model selector for /model aliases from the focused view", async () => {
		const focused = createFocusedContext();
		const showModelSelector = vi.fn();
		Object.assign(focused.raw, { showModelSelector });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/models");
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(showModelSelector).toHaveBeenCalledTimes(1);
		expect(focused.prompt).not.toHaveBeenCalled();
		expect(focused.editor.text()).toBe("");
	});

	it("opens the temporary model selector for /switch from a live native view", async () => {
		const focused = createFocusedContext();
		const showModelSelector = vi.fn();
		Object.assign(focused.raw, { showModelSelector });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/switch");
		focused.editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(showModelSelector).toHaveBeenCalledWith({ temporaryOnly: true });
		expect(focused.prompt).not.toHaveBeenCalled();
		expect(focused.sessionPrompt).not.toHaveBeenCalled();
		expect(focused.editor.text()).toBe("");
	});

	it.each(["model", "models", "switch"])(
		"applies /%s selectors to the focused native session without changing Main",
		async command => {
			const focused = createFocusedContext();
			const model = {
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				contextWindow: 200_000,
				reasoning: true,
			} as Model;
			const mainModel = { ...model };
			const setMainModel = vi.fn(async (_model: Model) => {});
			const setMainTemporary = vi.fn(async (_model: Model, _level?: string) => {});
			const setMainThinking = vi.fn();
			const setFocusedModel = vi.fn(async (_model: Model) => {});
			const setFocusedTemporary = vi.fn(async (_model: Model, _level?: string) => {});
			const setFocusedThinking = vi.fn();
			const mainModels = {
				getAll: vi.fn(() => [mainModel]),
				getAvailable: vi.fn(() => [mainModel]),
				getError: () => undefined,
			};
			Object.assign(focused.raw.session, {
				model: mainModel,
				scopedModels: [],
				modelRegistry: mainModels,
				setModel: setMainModel,
				setModelTemporary: setMainTemporary,
				setThinkingLevel: setMainThinking,
			});
			Object.assign(focused.raw.viewSession, {
				model,
				scopedModels: [],
				modelRegistry: {
					getAll: () => [model],
					getAvailable: () => [model],
					getError: () => undefined,
					assertModelUsageAvailable: vi.fn(),
					getModelUsageBlock: () => undefined,
				},
				getContextUsage: () => undefined,
				setModel: setFocusedModel,
				setModelTemporary: setFocusedTemporary,
				setThinkingLevel: setFocusedThinking,
			});
			Object.assign(focused.raw, {
				settings: Settings.isolated(),
				statusLine: { refresh: vi.fn() },
				updateEditorBorderColor: vi.fn(),
			});
			const selector = new SelectorController(focused.ctx);
			focused.ctx.switchSessionModel = selector.switchSessionModel.bind(selector);
			const controller = new InputController(focused.ctx);
			controller.setupEditorSubmitHandler();
			const text = `/${command} ${model.provider}/${model.id}:high`;
			focused.editor.setText(text);
			focused.editor.submit();
			await controller.waitForSubmissionDispatches();

			expect(setMainModel).not.toHaveBeenCalled();
			expect(setMainTemporary).not.toHaveBeenCalled();
			expect(setMainThinking).not.toHaveBeenCalled();
			expect(mainModels.getAll).not.toHaveBeenCalled();
			expect(mainModels.getAvailable).not.toHaveBeenCalled();
			expect(setFocusedTemporary).toHaveBeenCalledTimes(1);
			expect(setFocusedTemporary.mock.calls[0]?.[0]).toBe(model);
			expect(setFocusedTemporary.mock.calls[0]?.[1]).toBe("high");
			expect(setFocusedModel).not.toHaveBeenCalled();
			expect(setFocusedThinking).not.toHaveBeenCalled();
			expect(focused.raw.showError).not.toHaveBeenCalled();
			expect(focused.prompt).not.toHaveBeenCalled();
			expect(focused.sessionPrompt).not.toHaveBeenCalled();
			expect(focused.editor.text()).toBe("");
		},
	);

	it("cycles the focused agent's thinking level and role model, not the main session's", async () => {
		const focused = createFocusedContext();
		const focusedCycleThinking = vi.fn(() => "high");
		const focusedCycleRoles = vi.fn(async () => ({ role: "slow" }));
		const mainCycleThinking = vi.fn(() => "low");
		const mainCycleRoles = vi.fn(async () => ({ role: "default" }));
		Object.assign(focused.raw.viewSession, {
			cycleThinkingLevel: focusedCycleThinking,
			cycleRoleModels: focusedCycleRoles,
		});
		Object.assign(focused.raw.session, { cycleThinkingLevel: mainCycleThinking, cycleRoleModels: mainCycleRoles });
		Object.assign(focused.raw, {
			statusLine: { refresh: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			showModelCycleTrack: vi.fn(),
		});
		const controller = new InputController(focused.ctx);
		const settingsState = beginSettingsTest();
		try {
			await Settings.init({ inMemory: true });
			controller.cycleThinkingLevel();
			await controller.cycleRoleModel("forward");
		} finally {
			restoreSettingsTestState(settingsState);
		}

		expect(focusedCycleThinking).toHaveBeenCalledTimes(1);
		expect(focusedCycleRoles).toHaveBeenCalledTimes(1);
		expect(mainCycleThinking).not.toHaveBeenCalled();
		expect(mainCycleRoles).not.toHaveBeenCalled();
	});

	it("keeps other commands gated to the main session, draft intact", async () => {
		const { raw, editor, prompt, sessionPrompt } = await submit("/compact");
		expect(raw.handleCompactCommand).not.toHaveBeenCalled();
		expect(editor.text()).toBe("/compact");
		expect(prompt).not.toHaveBeenCalled();
		expect(sessionPrompt).not.toHaveBeenCalled();
	});

	it("keeps the mutating /usage reset form gated to the main session", async () => {
		for (const text of ["/usage reset", "/usage reset anthropic/active"]) {
			const { raw, editor } = await submit(text);
			expect(raw.showResetUsageSelector).not.toHaveBeenCalled();
			expect(raw.handleUsageCommand).not.toHaveBeenCalled();
			expect(editor.text()).toBe(text);
		}
	});

	it.each([
		{ backend: "supervisor" as const, parked: false },
		{ backend: "native" as const, parked: true },
	])("blocks Main-session commands for $backend with parked=$parked", async ({ backend, parked }) => {
		const showModelSelector = vi.fn();
		const showThinkingSelector = vi.fn();
		const setMainThinking = vi.fn();
		const cycleMainRoles = vi.fn();
		for (const text of [
			"/btw what is it doing?",
			"/usage",
			"/export worker.html",
			"/jobs",
			"/jobs full",
			"/model",
			"/models",
			"/effort",
			"/effort high",
			"/thinking high",
			"/switch",
			"/sitrep the migration",
		]) {
			const { ctx, raw, editor, prompt, sessionPrompt } = createFocusedContext(backend, parked);
			Object.assign(raw, { showModelSelector, showThinkingSelector });
			Object.assign(raw, { fileSlashCommands: new Set(["sitrep"]) });
			Object.assign(raw.session, {
				slashCommands: [{ name: "sitrep", description: "", content: "Side", side: true, source: "via OMP User" }],
			});
			Object.assign(raw.session, { setThinkingLevel: setMainThinking, cycleRoleModels: cycleMainRoles });
			const controller = new InputController(ctx);
			controller.setupEditorSubmitHandler();
			editor.setText(text);
			editor.submit();
			await controller.waitForSubmissionDispatches();
			expect(raw.handleBtwCommand).not.toHaveBeenCalled();
			expect(raw.handleUsageCommand).not.toHaveBeenCalled();
			expect(raw.handleExportCommand).not.toHaveBeenCalled();
			expect(raw.handleJobsCommand).not.toHaveBeenCalled();
			expect(prompt).not.toHaveBeenCalled();
			expect(sessionPrompt).not.toHaveBeenCalled();
			expect(showModelSelector).not.toHaveBeenCalled();
			expect(showThinkingSelector).not.toHaveBeenCalled();
			expect(setMainThinking).not.toHaveBeenCalled();
			expect(cycleMainRoles).not.toHaveBeenCalled();
			expect(editor.text()).toBe(text);
		}
	});

	it.each([
		{ backend: "supervisor" as const, parked: false },
		{ backend: "native" as const, parked: true },
	])("blocks model/thinking keys for $backend with parked=$parked", async ({ backend, parked }) => {
		const { ctx, raw } = createFocusedContext(backend, parked);
		const mainThinking = vi.fn(() => "high");
		const mainRoles = vi.fn(async () => ({ role: "slow" }));
		const mainConfiguredThinking = vi.fn();
		Object.assign(raw.session, {
			cycleThinkingLevel: mainThinking,
			cycleRoleModels: mainRoles,
			configuredThinkingLevel: mainConfiguredThinking,
		});
		const input = new InputController(ctx);
		const selector = new SelectorController(ctx);

		input.cycleThinkingLevel();
		await input.cycleRoleModel("forward");
		selector.showModelSelector();
		selector.showThinkingSelector();

		expect(mainThinking).not.toHaveBeenCalled();
		expect(mainRoles).not.toHaveBeenCalled();
		expect(mainConfiguredThinking).not.toHaveBeenCalled();
		expect(raw.showStatus).toHaveBeenCalledTimes(4);
	});

	it("keeps the mutating /jobs kill form gated to the main session", async () => {
		for (const text of ["/jobs kill all", "/jobs kill job-1"]) {
			const { raw, editor } = await submit(text);
			expect(raw.handleJobsCommand).not.toHaveBeenCalled();
			expect(raw.showStatus).toHaveBeenCalled();
			expect(editor.text()).toBe(text);
		}
	});

	/** A command controller whose context views `worker` while `main` is the main session. */
	function viewing(main: object, worker: object, ctx: object = {}) {
		return new CommandController({
			session: main,
			viewSession: worker,
			commandSession: () => worker,
			...ctx,
		} as unknown as InteractiveModeContext);
	}

	it("reports the focused agent's session in the /session info panel, not the main one", async () => {
		const infoSession = (sessionId: string) => ({
			sessionId,
			localRoot: `/work/${sessionId}`,
			model: undefined,
			settings: Settings.isolated(),
			sessionManager: { getEntries: () => [], getUsageStatistics: () => ({ premiumRequests: 0 }) },
			getSessionStats: () => ({
				sessionId,
				sessionFile: `/sessions/${sessionId}.jsonl`,
				userMessages: 0,
				assistantMessages: 0,
				toolCalls: 0,
				toolResults: 0,
				totalMessages: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
			}),
			isUltrafastModeEnabled: () => false,
			isFastModeEnabled: () => false,
			isSlowModeEnabled: () => false,
			getEvalPreludes: () => [],
			getPromptCacheStatus: () => undefined,
			getContextUsage: () => undefined,
		});
		const showSessionInfo = vi.fn((_info: string) => {});
		await viewing(infoSession("main-1c2"), infoSession("worker-7f3"), { showSessionInfo }).handleSessionCommand();
		const info = showSessionInfo.mock.calls[0]![0];
		expect(info).toContain("/sessions/worker-7f3.jsonl");
		expect(info).not.toContain("main-1c2");
	});

	it("lists the focused agent's tools with /tools, not the main session's", () => {
		const withTool = (name: string) => ({
			agent: { state: { tools: [{ name, description: `${name} tool` }] } },
			getToolCommandEntries: () => [],
		});
		const controller = viewing(withTool("main_probe"), withTool("worker_probe"));
		const report = vi.spyOn(controller, "showCommandReport").mockImplementation(() => {});
		controller.handleToolsCommand();
		const text = printRows(report.mock.calls[0]![0].body, 120).join("\n");
		expect(text).toContain("worker_probe");
		expect(text).not.toContain("main_probe");
	});

	it("copies the focused agent's transcript with /dump, not the main one's", async () => {
		const copy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const worker = { formatSessionAsText: () => "focused transcript", dumpLlmRequestToTmpDir: async () => undefined };
		await viewing({ formatSessionAsText: () => "main transcript" }, worker, {
			showStatus: vi.fn(),
			showError: vi.fn(),
		}).handleDumpCommand();
		expect(copy).toHaveBeenCalledWith("focused transcript");
	});

	it("toggles the focused agent's speed mode, leaving the main session alone", async () => {
		const view = {
			settings: {},
			sessionManager: { getCwd: () => "/worker" },
			isFastModeEnabled: () => false,
			isUltrafastModeEnabled: () => false,
			setFastMode: vi.fn(() => true),
			setUltrafastMode: vi.fn(() => true),
		};
		const main = {
			settings: {},
			sessionManager: { getCwd: () => "/main" },
			isFastModeEnabled: () => false,
			isUltrafastModeEnabled: () => false,
			setFastMode: vi.fn(() => true),
			setUltrafastMode: vi.fn(() => true),
		};
		const t = createFocused(view, {}, main);

		await t.submit("/fast");
		expect(view.setFastMode).toHaveBeenCalledWith(true);
		expect(main.setFastMode).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();

		await t.submit("/ultrafast");
		expect(view.setUltrafastMode).toHaveBeenCalledTimes(1);
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("ultrafast");
		expect(t.editor.text()).toBe("pending draft");
		expect(view.setUltrafastMode).toHaveBeenCalledTimes(2);
		expect(view.setUltrafastMode).toHaveBeenCalledWith(true);
		expect(main.setUltrafastMode).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it("filters main-only advisor configure in a focused picker and refuses it at dispatch", async () => {
		const showAdvisorConfigure = vi.fn();
		const t = createFocused({}, { showAdvisorConfigure });
		const commands = buildTuiBuiltinSlashCommands(
			{ ctx: t.ctx as unknown as InteractiveModeContext },
			(name, arg) => void t.controller.runInlineBuiltin(name, arg),
		);
		const complete = commands.find(cmd => cmd.name === "advisor")!.getInlineArgumentCompletions!;
		expect(complete("")?.map(row => row.value)).toEqual(["on", "off", "status", "dump"]);
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("advisor", "configure");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("return first"), expect.anything());
		expect(showAdvisorConfigure).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("pending draft");
	});

	it("does not bypass guest restrictions through a focused inline action", async () => {
		const view = { setUltrafastMode: vi.fn(() => true) };
		const t = createFocused(view, { collabGuest: { readOnly: true } });
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("ultrafast", "on");
		expect(t.ctx.showStatus).toHaveBeenCalledWith("/ultrafast is host-only during a collab session");
		expect(view.setUltrafastMode).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("pending draft");
	});

	it("leaves an inline main-only menu in the main session, without steering the worker", async () => {
		const showSettingsSelector = vi.fn();
		const t = createFocused({}, { showSettingsSelector });
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("settings");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("return first"), expect.anything());
		expect(showSettingsSelector).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("pending draft");
	});

	it("keeps /session delete gated to the main session, draft intact", async () => {
		const t = await submitFocused("/session delete");
		expect(t.editor.text()).toBe("/session delete");
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it("exports the viewed (focused) session rather than the main session", async () => {
		const mainExport = vi.fn(async () => "main.html");
		const viewExport = vi.fn(async () => "worker.html");
		const showStatus = vi.fn();
		const ctx = {
			session: { exportToHtml: mainExport },
			viewSession: { exportToHtml: viewExport },
			showStatus,
			showError: vi.fn(),
			showWarning: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);
		const opened = vi.spyOn(controller, "openInBrowser").mockImplementation(() => {});

		await controller.handleExportCommand("/export");

		expect(viewExport).toHaveBeenCalled();
		expect(mainExport).not.toHaveBeenCalled();
		expect(opened).toHaveBeenCalledWith("worker.html");
	});
});
