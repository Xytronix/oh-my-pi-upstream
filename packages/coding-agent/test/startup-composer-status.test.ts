import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { beginStartupComposer, updateStartupComposerStatus } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import {
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { StatusPrediction } from "../src/modes/interactive/status-prediction";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

describe("startup composer speculative status refresh", () => {
	let term: ModeTerminal | undefined;
	let lease: ComposerLease | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		initTheme();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		stopPendingStartupComposer();
		lease?.dispose();
		lease = undefined;
		term?.dispose();
		term = undefined;
		resetSettingsForTest();
	});

	/** Start the prepaint frame with `status`, let `refresh` run while it is pending, then take it. */
	async function prepaint(status: StatusPrediction, refresh: () => void): Promise<ModeTerminal> {
		const terminal = createModeTerminal({ columns: 100, rows: 24 });
		term = terminal;
		beginStartupComposer({
			driver: terminal.memory.options,
			version: "test",
			cache: false,
			preferences: { quiet: true },
			status,
		});
		refresh();
		lease = takeStartupComposerLease();
		if (!lease) throw new Error("no prepaint lease");
		await lease.ready;
		await terminal.settle();
		return terminal;
	}

	it("repaints the speculative model when the real default resolves", async () => {
		const resolved = getBundledModel("anthropic", "claude-opus-4-6");
		const screen = await prepaint(
			{
				settings: { preset: "custom", leftSegments: ["model"], rightSegments: [] },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					thinkingLevel: "high",
					usingSubscription: false,
					autoCompact: false,
					compaction: { thresholdPercent: 80, speculationPercent: null },
					context: { tokens: 6_000, window: 200_000, percent: 3 },
				},
			},
			() =>
				updateStartupComposerStatus(() => ({
					model: resolved,
					thinkingLevel: "low",
					autoThinking: false,
					usingSubscription: false,
				})),
		);
		await screen.waitFor(rows => rows.some(row => row.includes("Opus")));
		const text = screen.screen().join("\n");
		expect(text).not.toContain("Prophet");
		expect(text).toContain("low");
	});

	it("drops the cached model's fast icon when the resolved default differs", async () => {
		const fast = currentTheme().symbols.symbol("icon.fast");
		expect(fast).toBeTruthy();
		const screen = await prepaint(
			{
				settings: { preset: "custom", leftSegments: ["model"], rightSegments: [] },
				facts: {
					model: { id: "gpt-5.4", name: "GPT-5.4", thinking: true },
					thinkingLevel: "high",
					usingSubscription: false,
					autoCompact: false,
					fastTier: "priority",
					context: { tokens: 0, window: 0, percent: null },
				},
			},
			() =>
				updateStartupComposerStatus(() => ({
					model: getBundledModel("anthropic", "claude-opus-4-6"),
					thinkingLevel: "low",
					autoThinking: false,
					usingSubscription: false,
				})),
		);
		await screen.waitFor(rows => rows.some(row => row.includes("Opus")));
		const modelRow = screen.screen().find(row => row.includes("Opus")) ?? "";
		expect(modelRow).not.toContain(fast);
	});
});
