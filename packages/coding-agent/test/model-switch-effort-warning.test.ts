import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { requireSelectableEffort, requireSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage, type AuthStorage as AuthStorageType } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { read, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import * as hookSelectorModule from "../src/ui/overlays/pickers/hook-selector";
import * as modelPickerModule from "../src/ui/overlays/pickers/model-picker";
import { Overlays } from "../src/ui/shell/overlays";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

interface ModelFixture {
	provider: string;
	definition: NonNullable<ProviderConfigInput["models"]>[number];
}

function makeModel(
	provider: string,
	id: string,
	options: { defaultLevel?: Effort; supportsConfigurationUpdate?: boolean } = {},
): ModelFixture {
	return {
		provider,
		definition: {
			id,
			name: id,
			api: "openai-responses",
			baseUrl: "https://example.invalid",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
			contextWindow: 128_000,
			maxTokens: 8_192,
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				defaultLevel: options.defaultLevel,
			},
			compat:
				options.supportsConfigurationUpdate === undefined
					? undefined
					: { supportsConfigurationUpdate: options.supportsConfigurationUpdate },
		},
	};
}

type Confirm = (title: string, message: string) => Promise<boolean>;

interface SwitchHarness {
	auth: AuthStorageType;
	session: AgentSession;
	controller: SelectorController;
	target: Model;
	/** Every effort-change confirmation: the sheet over the open picker and the composer-slot dialog. */
	confirm: Mock<Confirm>;
	errors: string[];
	/** Level the thinking slider is moved to before the pick; untouched when undefined. */
	pickedEffort?: Effort;
}

async function createHarness(
	warning: "auto" | "always" | "off",
	target: ModelFixture,
	confirmResult = false,
	// An untouched pick carries the live tier over (clamped), so an effort change comes from the
	// thinking slider: the level it is moved to before the pick.
	pickedEffort?: Effort,
): Promise<SwitchHarness> {
	const auth = await AuthStorage.create(":memory:");
	const source = makeModel("source", "source-model", { defaultLevel: Effort.High });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"model.effortChangeWarning": warning,
	});
	const registry = new ModelRegistry(auth, undefined, {
		ignoreLocalModelConfig: true,
		settings,
		cacheDbPath: ":memory:",
	});
	for (const fixture of [source, target]) {
		registry.registerProvider(fixture.provider, {
			api: fixture.definition.api,
			baseUrl: fixture.definition.baseUrl,
			apiKey: "test-key",
			models: [fixture.definition],
		});
	}
	const registeredSource = registry.find(source.provider, source.definition.id);
	const registeredTarget = registry.find(target.provider, target.definition.id);
	if (!registeredSource || !registeredTarget) throw new Error("Expected registered effort-warning fixture models");
	if (pickedEffort !== undefined) {
		requireSelectableEffort(registeredTarget, pickedEffort);
		requireSupportedEffort(registeredTarget, pickedEffort);
	}
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model: registeredSource,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.High,
			},
		}),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: registry,
		thinkingLevel: Effort.High,
		scopedModels: [{ model: registeredTarget }],
	});
	const confirm = vi.fn<Confirm>(async () => confirmResult);
	const errors: string[] = [];
	const focused = signal<UiNode | null>(null);
	const ctx = {
		session,
		viewSession: session,
		focusedAgentId: undefined,
		settings,
		shell: {
			native: () => false,
			focus: (node: UiNode | null) => focused.set(node),
			size: () => ({ columns: 120, rows: 40 }),
			overlays: new Overlays({ focused, focus: node => focused.set(node), fallback: () => null }),
		},
		keybindings: { keysFor: () => [] },
		statusLine: { refresh: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		showModelCycleTrack: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn((message: string) => errors.push(message)),
		showWarning: vi.fn(),
		showHookConfirm: confirm,
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	return {
		auth,
		session,
		controller,
		target: registeredTarget,
		confirm,
		errors,
		pickedEffort,
	};
}

/**
 * Open the session-only picker (alt+p) and pick the target as Enter on its row does, with the
 * thinking slider at the harness's picked effort. While the picker is open the effort
 * confirmation is a Yes/No sheet stacked above it; it answers through `confirm`.
 */
async function pickTarget(harness: SwitchHarness): Promise<void> {
	let callbacks: modelPickerModule.ModelPickerProps["callbacks"] | undefined;
	const picker = vi.spyOn(modelPickerModule, "ModelPicker").mockImplementation(props => {
		callbacks = props.callbacks;
		return jsx("picker", {});
	});
	const sheet = vi.spyOn(hookSelectorModule, "HookSelector").mockImplementation(props => {
		const [title = "", ...details] = read(props.title).split("\n");
		void harness.confirm(title, details.join("\n")).then(yes => props.onSelect(yes ? "Yes" : "No"));
		return jsx("picker", {});
	});
	try {
		harness.controller.showModelSelector({ temporaryOnly: true });
		if (!callbacks) throw new Error("Expected model picker overlay");
		const { target, pickedEffort } = harness;
		// The host's pick handler is async; its promise settles once the switch (or decline) is done.
		await Promise.resolve(
			callbacks.onPick(
				target,
				`${target.provider}/${target.id}`,
				pickedEffort === undefined ? {} : { thinkingLevel: pickedEffort },
			),
		);
	} finally {
		picker.mockRestore();
		sheet.mockRestore();
	}
	if (harness.errors.length > 0) throw new Error(harness.errors.join("\n"));
}

const unstableTarget = () => makeModel("unstable", "reasoning-model", { defaultLevel: Effort.Low });
const stableTarget = () =>
	makeModel("stable", "gpt-6-astra", {
		defaultLevel: Effort.Low,
		supportsConfigurationUpdate: true,
	});
const unchangedTarget = () => makeModel("unchanged", "reasoning-model", { defaultLevel: Effort.High });

let harnesses: SwitchHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses) {
		await harness.session.dispose();
		harness.auth.close();
	}
	harnesses = [];
	vi.restoreAllMocks();
});

describe("interactive model-switch effort warnings", () => {
	it("asks before a cache-unstable effort change and leaves model and effort untouched on decline", async () => {
		const harness = await createHarness("auto", unstableTarget(), false, Effort.Low);
		harnesses.push(harness);

		await pickTarget(harness);

		expect(harness.confirm).toHaveBeenCalledTimes(1);
		expect(harness.session.model?.id).toBe("source-model");
		expect(harness.session.thinkingLevel).toBe(Effort.High);
	});

	it("applies a cache-unstable effort change without asking when warnings are off", async () => {
		const harness = await createHarness("off", unstableTarget(), false, Effort.Low);
		harnesses.push(harness);

		await pickTarget(harness);

		expect(harness.confirm).not.toHaveBeenCalled();
		expect(harness.session.model?.id).toBe("reasoning-model");
		expect(harness.session.thinkingLevel).toBe(Effort.Low);
	});

	it("does not ask in auto mode for cache-stable targets, but always mode still asks", async () => {
		const automatic = await createHarness("auto", stableTarget(), true, Effort.Low);
		harnesses.push(automatic);
		expect(automatic.session.thinkingLevel).toBe(Effort.High);
		expect(automatic.session.resolveModelSwitchEffort(automatic.target, Effort.Low)).toMatchObject({
			configured: Effort.Low,
			effort: Effort.Low,
			cacheStable: true,
		});
		await pickTarget(automatic);
		expect(automatic.confirm).not.toHaveBeenCalled();
		expect(automatic.session.model).toMatchObject({
			provider: automatic.target.provider,
			id: automatic.target.id,
		});
		expect(automatic.session.thinkingLevel).toBe(Effort.Low);

		const always = await createHarness("always", stableTarget(), false, Effort.Low);
		harnesses.push(always);
		const originalModel = always.session.model;
		const originalEffort = always.session.thinkingLevel;
		await pickTarget(always);
		expect(always.confirm).toHaveBeenCalledTimes(1);
		expect(always.session.model).toBe(originalModel);
		expect(always.session.thinkingLevel).toBe(originalEffort);
	});

	it("commits a confirmed cache-stable effort change together with the selected model", async () => {
		const harness = await createHarness("always", stableTarget(), true, Effort.Low);
		harnesses.push(harness);

		await pickTarget(harness);

		expect(harness.confirm).toHaveBeenCalledTimes(1);
		expect(harness.session.model).toMatchObject({
			provider: harness.target.provider,
			id: harness.target.id,
		});
		expect(harness.session.thinkingLevel).toBe(Effort.Low);
	});

	it("does not ask for an identical effective effort in any warning mode", async () => {
		for (const warning of ["auto", "always", "off"] as const) {
			const harness = await createHarness(warning, unchangedTarget());
			harnesses.push(harness);
			await pickTarget(harness);
			expect(harness.confirm).not.toHaveBeenCalled();
			expect(harness.session.model?.id).toBe("reasoning-model");
			expect(harness.session.thinkingLevel).toBe(Effort.High);
		}
	});

	it("uses the same effort in the side-effect-free preview and commit paths", async () => {
		const harness = await createHarness("off", unstableTarget(), false, Effort.Low);
		harnesses.push(harness);

		const preview = harness.session.resolveModelSwitchEffort(harness.target, Effort.Low);
		await harness.session.setModelTemporary(harness.target, preview.configured);

		expect(preview.effort).toBe(harness.session.thinkingLevel);
		expect(preview.reason).toBe("explicit-suffix");
	});
});
