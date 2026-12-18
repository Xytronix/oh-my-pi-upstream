import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { buildSessionModelScope } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const DAY_MS = 86_400_000;

let settingsState: SettingsTestState | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

function bundled(provider: "anthropic", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

describe("/switch with a usage-exhausted model", () => {
	it("lists it marked exhausted and switches on an explicit pick for this session only, with a warning", async () => {
		const exhausted = bundled("anthropic", "claude-opus-4-5");
		const usable = bundled("anthropic", "claude-sonnet-4-5");
		const resetsAt = Date.now() + 3 * DAY_MS + 60_000;
		const registry = {
			getError: () => undefined,
			getAvailable: () => [exhausted, usable],
			getAll: () => [exhausted, usable],
			getModelUsageBlock: (model: Model) => (model === exhausted ? { resetsAt } : undefined),
		};
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-5.5" },
			"model.persistQuickSwitch": true,
		});

		const scope = buildSessionModelScope(createModelBrowserSource(settings), registry, []);
		expect(scope.items.find(item => item.model === exhausted)?.usageBlock).toEqual({ resetsAt });
		expect(scope.items.find(item => item.model === usable)?.usageBlock).toBeUndefined();

		const setModel = vi.fn(async () => ({ switched: true }));
		const setModelTemporary = vi.fn(async () => {});
		const continueWork = vi.fn(async () => "retried" as const);
		const showStatus = vi.fn();
		const showError = vi.fn();
		const session = {
			model: usable,
			isStreaming: false,
			scopedModels: [],
			modelRegistry: registry,
			getContextUsage: () => undefined,
			resolveTemporaryModelThinkingLevel: () => undefined,
			setModel,
			setModelTemporary,
			setThinkingLevel: vi.fn(),
			hasInterruptedWork: () => true,
			continueWork,
		};
		const controller = new SelectorController({
			settings,
			session,
			viewSession: session,
			statusLine: { refresh: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			keybindings: { keysFor: () => [] },
			showStatus,
			showError,
			showHookConfirm: vi.fn(async () => true),
		} as unknown as InteractiveModeContext);

		await controller.switchSessionModel(exhausted);

		expect(showError).not.toHaveBeenCalled();
		expect(setModelTemporary).toHaveBeenCalledWith(exhausted, undefined, { allowExhaustedUsage: true });
		// Never saved to a role, even with persistQuickSwitch on, and no interrupted turn is resent.
		expect(setModel).not.toHaveBeenCalled();
		expect(settings.getModelRole("default")).toBe("openai/gpt-5.5");
		expect(continueWork).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith(
			expect.stringContaining("anthropic/claude-opus-4-5 usage exhausted, resets in 3d"),
			{ dim: false },
		);
	});
});
