/**
 * Fork: quick switch (alt+p, /switch) behavior — `model.persistQuickSwitch`
 * and the hand-back offer (`model.handbackOnSwitch`) that continues an
 * interrupted turn on the model just picked.
 *
 * The persistence cases lived in `selector-settings-side-effects.test.ts`,
 * which upstream deleted wholesale ("prune useless tests"); they live here now
 * so upstream test churn cannot drop them again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

let settingsState: SettingsTestState | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

function pickedModel(): Model {
	const picked = getBundledModel("anthropic", "claude-opus-4-5");
	if (!picked) throw new Error("Expected a bundled model for the quick-switch test");
	return picked;
}

function buildQuickSwitchHarness(
	settings: Settings,
	picked: Model,
	opts: { interrupted?: boolean; confirm?: boolean } = {},
) {
	const setModel = vi.fn(async () => ({ switched: true }));
	const setModelTemporary = vi.fn(async () => {});
	const continueWork = vi.fn(async () => "retried" as const);
	const showHookConfirm = vi.fn(async () => opts.confirm ?? true);
	const showStatus = vi.fn();
	const session = {
		model: picked,
		isStreaming: false,
		scopedModels: [],
		modelRegistry: { getModelUsageBlock: () => undefined },
		getContextUsage: () => undefined,
		resolveTemporaryModelThinkingLevel: () => undefined,
		setModel,
		setModelTemporary,
		setThinkingLevel: vi.fn(),
		hasInterruptedWork: () => opts.interrupted ?? false,
		continueWork,
	};
	const controller = new SelectorController({
		ui: { requestRender: vi.fn(), setFocus: vi.fn(), terminal: { rows: 40 } },
		editorContainer: { clear: vi.fn(), addChild: vi.fn(), children: [] },
		editor: {},
		settings,
		session,
		viewSession: session,
		statusLine: { refresh: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		keybindings: { keysFor: () => [] },
		showStatus,
		showError: vi.fn(),
		showHookConfirm,
	} as unknown as InteractiveModeContext);
	return { controller, setModel, setModelTemporary, continueWork, showHookConfirm, showStatus };
}

describe("quick switch persistence", () => {
	it("keeps a quick switch session-only by default", async () => {
		const picked = pickedModel();
		const settings = Settings.isolated({ modelRoles: { default: "openai/gpt-5.5" } });
		const harness = buildQuickSwitchHarness(settings, picked);

		await harness.controller.switchSessionModel(picked);

		expect(harness.setModelTemporary).toHaveBeenCalledTimes(1);
		expect(harness.setModel).not.toHaveBeenCalled();
		expect(settings.getModelRole("default")).toBe("openai/gpt-5.5");
	});

	it("saves a quick switch to the default role when persistQuickSwitch is on", async () => {
		const picked = pickedModel();
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-5.5" },
			"model.persistQuickSwitch": true,
		});
		const harness = buildQuickSwitchHarness(settings, picked);

		await harness.controller.switchSessionModel(picked, ThinkingLevel.High);

		expect(harness.setModelTemporary).not.toHaveBeenCalled();
		expect(harness.setModel).toHaveBeenCalledWith(
			picked,
			"default",
			expect.objectContaining({
				selector: `${picked.provider}/${picked.id}`,
				thinkingLevel: ThinkingLevel.High,
				persist: true,
			}),
		);
	});

	it("writes the project layer when role storage is per-project", async () => {
		const picked = pickedModel();
		const settings = Settings.isolated({
			modelRoleStorage: "project",
			"model.persistQuickSwitch": true,
		});
		const harness = buildQuickSwitchHarness(settings, picked);

		await harness.controller.switchSessionModel(picked, ThinkingLevel.High);

		expect(harness.setModel).toHaveBeenCalledWith(picked, "default", expect.objectContaining({ persist: false }));
		expect(settings.getProjectModelRole("default")).toBe(`${picked.provider}/${picked.id}:high`);
	});
});

describe("hand back on quick switch", () => {
	it("offers to continue interrupted work on the model just picked, and continues on yes", async () => {
		const picked = pickedModel();
		const harness = buildQuickSwitchHarness(Settings.isolated({}), picked, { interrupted: true });

		await harness.controller.switchSessionModel(picked);

		expect(harness.showHookConfirm).toHaveBeenCalledTimes(1);
		expect(harness.continueWork).toHaveBeenCalledTimes(1);
	});

	it("only switches when the dialog is declined", async () => {
		const picked = pickedModel();
		const harness = buildQuickSwitchHarness(Settings.isolated({}), picked, { interrupted: true, confirm: false });

		await harness.controller.switchSessionModel(picked);

		expect(harness.setModelTemporary).toHaveBeenCalledTimes(1);
		expect(harness.continueWork).not.toHaveBeenCalled();
	});

	it("does not ask when nothing was interrupted", async () => {
		const picked = pickedModel();
		const harness = buildQuickSwitchHarness(Settings.isolated({}), picked, { interrupted: false });

		await harness.controller.switchSessionModel(picked);

		expect(harness.showHookConfirm).not.toHaveBeenCalled();
		expect(harness.continueWork).not.toHaveBeenCalled();
	});

	it("continues without a dialog when handbackOnSwitch is always", async () => {
		const picked = pickedModel();
		const settings = Settings.isolated({ "model.handbackOnSwitch": "always" });
		const harness = buildQuickSwitchHarness(settings, picked, { interrupted: true });

		await harness.controller.switchSessionModel(picked);

		expect(harness.showHookConfirm).not.toHaveBeenCalled();
		expect(harness.continueWork).toHaveBeenCalledTimes(1);
	});

	it("never offers when handbackOnSwitch is never, or when /handback drives the switch itself", async () => {
		const picked = pickedModel();
		const never = buildQuickSwitchHarness(Settings.isolated({ "model.handbackOnSwitch": "never" }), picked, {
			interrupted: true,
		});
		await never.controller.switchSessionModel(picked);
		expect(never.showHookConfirm).not.toHaveBeenCalled();
		expect(never.continueWork).not.toHaveBeenCalled();

		const skip = buildQuickSwitchHarness(Settings.isolated({}), picked, { interrupted: true });
		await skip.controller.switchSessionModel(picked, undefined, undefined, { handback: "skip" });
		expect(skip.showHookConfirm).not.toHaveBeenCalled();
		expect(skip.continueWork).not.toHaveBeenCalled();
	});
});
