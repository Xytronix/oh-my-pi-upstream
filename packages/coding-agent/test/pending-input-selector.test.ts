import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { initTheme } from "../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";

const sessions = new Set<AgentSession>();

beforeAll(() => {
	initTheme();
});

afterEach(async () => {
	for (const session of sessions) await session.dispose();
	sessions.clear();
});

async function createSelectorSession() {
	const requests: unknown[] = [];
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			systemPrompt: ["Test"],
			tools: [],
		},
		streamFn: (model, context, options) => {
			requests.push(context);
			return mock.stream(model, context, options);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(process.cwd()),
		settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
		modelRegistry: { getApiKey: async () => "test-key" } as unknown as ModelRegistry,
	});
	sessions.add(session);
	for (let index = 0; index < 2; index++) {
		const id = await session.stagePendingInput("identical draft", "followUp");
		session.releasePendingInput(id);
	}
	const pending = session.getPendingInputRecovery();
	const ctx = createInteractiveModeContext({ session });
	const term = attachTerminal(ctx, { columns: 120, rows: 40 });
	const controller = new ExtensionUiController(ctx);
	ctx.showHookSelector = controller.showHookSelector.bind(controller);
	ctx.showHookConfirm = controller.showHookConfirm.bind(controller);
	return { ctx, term, session, pending, requests };
}

/** Move the open selector's cursor by `offset` rows and pick that row with Enter. */
async function choose(ctx: InteractiveModeContext, term: TestTerminal, offset: number): Promise<void> {
	expect(ctx.hookSelector).toBeDefined();
	for (let index = 0; index < Math.abs(offset); index++) term.press(offset < 0 ? "up" : "down");
	term.press("enter");
	await Promise.resolve();
}

describe("pending input real selector consumer", () => {
	test("confirms the exact UUID selected by its real label despite duplicate drafts", async () => {
		const { ctx, term, session, pending, requests } = await createSelectorSession();
		const command = executeBuiltinSlashCommand("/pending-inputs", { ctx, draftDetached: true });
		await choose(ctx, term, 1);
		await choose(ctx, term, 1); // Confirm input
		await choose(ctx, term, -1); // Destructive confirmation defaults to No.
		await command;
		await session.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(session.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([
			[{ type: "text", text: "identical draft" }],
		]);
		expect(session.getPendingInputRecovery().map(input => input.id)).toEqual([pending[0]!.id]);
	});

	test("discards only the UUID selected through the real label and explicit confirmation", async () => {
		const { ctx, term, session, pending, requests } = await createSelectorSession();
		const command = executeBuiltinSlashCommand("/pending-inputs", { ctx, draftDetached: true });
		await choose(ctx, term, 1);
		await choose(ctx, term, 2); // Discard input
		await choose(ctx, term, -1);
		await command;
		expect(session.getPendingInputRecovery().map(input => input.id)).toEqual([pending[0]!.id]);
		expect(requests).toEqual([]);
	});

	test.each([0, 1, 2])("Esc at selector stage %s preserves every input without dispatch", async stage => {
		const { ctx, term, session, pending, requests } = await createSelectorSession();
		const command = executeBuiltinSlashCommand("/pending-inputs", { ctx, draftDetached: true });
		if (stage >= 1) await choose(ctx, term, 1);
		if (stage >= 2) await choose(ctx, term, 1);
		expect(ctx.hookSelector).toBeDefined();
		term.press("escape");
		await command;
		expect(session.getPendingInputRecovery()).toEqual(pending);
		expect(requests).toEqual([]);
	});
});
