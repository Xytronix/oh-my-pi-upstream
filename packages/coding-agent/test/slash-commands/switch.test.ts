import { describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgCycleOrder } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { tuiSlash } from "../helpers/codingagen-29";

// Speed suffixes need each model's API to know which service tiers it can run.
const MODELS: (Pick<Model, "provider" | "id" | "contextWindow"> & { api?: Model["api"] })[] = [
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-5", contextWindow: 200_000 },
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-5", contextWindow: 200_000 },
	{ provider: "openai", id: "gpt-5.2", contextWindow: 400_000 },
];

const harness = (options: { models?: typeof MODELS; scopedModels?: typeof MODELS } = {}) => {
	const models = options.models ?? MODELS;
	const session = {
		scopedModels: (options.scopedModels ?? []).map(model => ({ model })),
		modelRegistry: {
			getAll: () => models,
			getAvailable: () => models,
			getError: () => undefined,
			retryUnavailableDiscovery: () => undefined,
		},
		setModel: vi.fn(async (_model: unknown) => {}),
		setThinkingLevel: vi.fn(),
		setModelSpeed: vi.fn(),
	};
	return tuiSlash({
		settings: Settings.isolated(),
		session,
		viewSession: session,
		showModelSelector: vi.fn(),
		switchSessionModel: vi.fn(async () => {}),
		statusLine: { refresh: vi.fn() },
	});
};

describe("/model and /switch slash commands", () => {
	it.each([
		// /model opens the setup picker for role and thinking assignment; /switch mirrors alt+p.
		["/model", []],
		["/switch", [{ temporaryOnly: true }]],
	])("%s opens its model selector", async (input, args) => {
		const h = harness();
		expect(await h.run(input)).toBe(true);
		expect(h.showModelSelector.mock.calls).toEqual([args]);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it.each([
		["/switch sonnet:high", MODELS[1], "high", undefined],
		["/switch ^anthropic/claude-sonnet-4-5:high", MODELS[1], "high", undefined],
		["/switch @smol", MODELS[2], undefined, undefined],
		["/switch opus:fast:low", MODELS[0], "low", "fast"],
	])("%s resolves the model and switches session-only", async (input, model, thinking, speed) => {
		const h = harness();
		h.settings.setModelRole("smol", "openai/gpt-5.2");
		expect(await h.run(input)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.switchSessionModel).toHaveBeenCalledWith(model, thinking, speed);
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});

	// Fork: `/model <selector>` in the TUI sets the persistent model of the main session; `/switch` is session-only.
	it.each([
		["/model sonnet:high", MODELS[1], "high", undefined],
		["/model ^anthropic/claude-opus-4-5:low:std", MODELS[0], "low", "std"],
		["/model gpt-5.2:ultra", MODELS[2], undefined, "ultrafast"],
	])("%s sets the persistent model with its effort and speed", async (input, model, thinking, speed) => {
		const h = harness();
		expect(await h.run(input)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.session.setModel).toHaveBeenCalledWith(model);
		expect(h.session.setThinkingLevel.mock.calls).toEqual(thinking ? [[thinking]] : []);
		expect(h.session.setModelSpeed.mock.calls).toEqual(speed ? [[speed]] : []);
		expect(h.switchSessionModel).not.toHaveBeenCalled();
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});

	it("refuses a speed the model cannot run without switching", async () => {
		const h = harness();
		await h.run("/model opus:ultrafast");
		expect(h.showError).toHaveBeenCalledWith('anthropic/claude-opus-4-5 cannot run at the "ultrafast" speed.');
		expect(h.session.setModel).not.toHaveBeenCalled();
		expect(h.switchSessionModel).not.toHaveBeenCalled();
	});

	it("/switch completes cycle roles first, including a live quality-first @best alias and effort suffixes", async () => {
		const h = harness();
		h.settings.setModelRole("slow", "anthropic/claude-sonnet-4-5:low");
		h.settings.setModelRole("backend", "openai/gpt-5.2");
		cfgCycleOrder.override(h.settings, ["best", "backend", "slow"]);
		const command = buildTuiBuiltinSlashCommands({ ctx: h.ctx }).find(item => item.name === "switch")!;

		const completions = await command.getArgumentCompletions!("@:high");
		expect(completions?.map(item => item.value)).toEqual(["@best:high ", "@backend:high ", "@slow:high "]);
		expect(completions?.[0]?.description).toBe("anthropic/claude-sonnet-4-5:low");

		h.settings.setModelRole("best", "anthropic/claude-opus-4-5:medium");
		expect(await command.getArgumentCompletions!("@BEST:low")).toEqual([
			{
				value: "@best:low ",
				label: "@best",
				description: "anthropic/claude-opus-4-5:medium",
			},
		]);
	});

	it("keeps /switch scoped while /agents model completes authenticated models outside that scope", async () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-5");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!opus || !sonnet) throw new Error("Expected bundled models for scoped completion");
		const h = harness({ models: [opus, sonnet], scopedModels: [opus] });
		const commands = buildTuiBuiltinSlashCommands({ ctx: h.ctx });
		const switchCommand = commands.find(item => item.name === "switch")!;
		const agentsCommand = commands.find(item => item.name === "agents")!;

		expect(await switchCommand.getArgumentCompletions!("sonnet:high")).toBeNull();
		expect(await agentsCommand.getArgumentCompletions!("model @best sonnet:high")).toEqual([
			{
				value: "model @best anthropic/claude-sonnet-4-5:high ",
				label: "anthropic/claude-sonnet-4-5",
				description: sonnet.name,
			},
		]);
	});

	it("/switch unknown surfaces an error without opening the picker or switching", async () => {
		const h = harness();
		await h.run("/switch nope-9000");
		expect(h.showError).toHaveBeenCalledWith("Unknown model: nope-9000");
		expect(h.switchSessionModel).not.toHaveBeenCalled();
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});
});
