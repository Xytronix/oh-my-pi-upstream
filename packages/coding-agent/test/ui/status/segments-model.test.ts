/**
 * The status line's `model` segment display options (provider prefix, `name`/`id`/`full`), the retry
 * fallback serving in place of the configured model, and the segments of a focused worker.
 */
import { describe, expect, it } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { StatusLineSegmentOptions, StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import type { StatusFacts } from "../../../src/ui/status/facts";
import { effectiveStatusSettings, segmentView, thinkingWord } from "../../../src/ui/status/segments";
import { createStatusLine } from "../../../src/ui/status/status-line";
import "../../../src/ui/styles/status";
import { corpusStatusFacts } from "./fixture";

function text(facts: StatusFacts, model?: StatusLineSegmentOptions["model"]): string | undefined {
	const settings = effectiveStatusSettings({
		preset: "custom",
		sessionAccent: false,
		segmentOptions: { model: { showThinkingLevel: false, ...model } },
	});
	return segmentView("model", facts, settings)
		?.spans.map(part => part.t)
		.join("");
}

function settings(segmentOptions: StatusLineSegmentOptions = {}) {
	return effectiveStatusSettings({ preset: "custom", sessionAccent: false, segmentOptions });
}

/** A segment's text under the given segment options (the model's thinking level shown by default). */
function segmentText(
	facts: StatusFacts,
	options?: StatusLineSegmentOptions,
	id: Parameters<typeof segmentView>[0] = "model",
) {
	return segmentView(id, facts, settings(options))
		?.spans.map(part => part.t)
		.join("");
}

const opus: StatusFacts = {
	...corpusStatusFacts(),
	model: { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "anthropic", thinking: true },
};

const gateway: StatusFacts = {
	...corpusStatusFacts(),
	model: { id: "google/gemini-3.7-flash", name: "Gemini 3.7 Flash", provider: "openrouter", thinking: false },
};

describe("status line model segment", () => {
	const bare: StatusFacts = { ...opus, model: { id: "claude-opus-4-8", name: "Claude Opus 4.8", thinking: true } };
	const unnamed: StatusFacts = { ...opus, model: { id: "glm-5", name: "glm-5", thinking: false } };
	const custom: StatusFacts = {
		...opus,
		model: { id: "glm-5", name: "GLM-5", provider: "my_Custom", thinking: false },
	};
	it.each([
		[opus, {}, "Opus 4.8"],
		[opus, { showProvider: true }, "Anthropic/Opus 4.8"],
		[opus, { display: "id" }, "claude-opus-4-8"],
		[gateway, { display: "id", showProvider: true }, "openrouter/google/gemini-3.7-flash"],
		[opus, { display: "full" }, "claude-opus-4-8 (Opus 4.8)"],
		[opus, { display: "full", showProvider: true }, "anthropic/claude-opus-4-8 (Opus 4.8)"],
		[unnamed, { display: "full" }, "glm-5"],
		[gateway, { display: "id", showProvider: true, maxLength: 20 }, "openrouter/google/g…"],
		[opus, { maxLength: 20 }, "Opus 4.8"],
		[bare, { showProvider: true }, "Opus 4.8"],
		[custom, { showProvider: true }, "my_Custom/GLM-5"],
	] as const)("formats model labels (%#)", (facts, options, expected) => {
		expect(text(facts, options)).toBe(expected);
	});

	const dirty: StatusFacts = {
		...opus,
		model: { id: "claude\nopus\t4-8", name: "Claude Opus 4.8", provider: "anthropic", thinking: false },
	};
	const id = { display: "id", showProvider: true } as const;
	it.each([
		[{ ...opus, fastTier: "priority" }, {}, "Opus 4.8 >>"],
		[{ ...opus, fastTier: "ultrafast" }, {}, "Opus 4.8 >>>"],
		[dirty, id, "anthropic/claude opus 4-8"],
	] as const)("renders the model label %p on one terminal row", (facts, options, expected) => {
		const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			segmentOptions: { model: { ...options, showThinkingLevel: false } },
		};
		createRoot(dispose => {
			try {
				const { preview } = createStatusLine({
					settings: () => settings,
					facts: () => facts,
					placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				});
				const rows = paintNode(env, preview(undefined), 80).rows.map(row => Bun.stripANSI(row).trim());
				expect(rows).toHaveLength(1);
				expect(rows[0]).toEndWith(expected);
			} finally {
				dispose();
			}
		});
	});
});

const antigravityGateway: StatusFacts = {
	...corpusStatusFacts(),
	model: {
		id: "team-gateway/google-antigravity/gemini-3.7-flash",
		name: "Gemini 3.7 Flash",
		provider: "bifrost",
		thinking: false,
	},
	thinkingLevel: undefined,
	autoThinking: undefined,
};

const opusHigh: StatusFacts = {
	...corpusStatusFacts(),
	model: { id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "anthropic", thinking: true },
	thinkingLevel: "high",
	autoThinking: undefined,
	slowModeLabel: undefined,
	advisor: undefined,
	fastTier: undefined,
};

describe("status line model segment gateway display", () => {
	it("shows the raw model id under display id", () => {
		expect(segmentText(antigravityGateway, { model: { display: "id", showProvider: true } })).toBe(
			"bifrost/team-gateway/google-antigravity/gemini-3.7-flash",
		);
	});

	it("shows the id and the name under display full", () => {
		expect(segmentText(antigravityGateway, { model: { display: "full", showProvider: true } })).toBe(
			"bifrost/team-gateway/google-antigravity/gemini-3.7-flash (Gemini 3.7 Flash)",
		);
	});
});

describe("status line model segment retry fallback", () => {
	it("shows the serving fallback model, the session's live level, and a warning marker", () => {
		const dot = currentTheme().symbols.symbol("sep.dot");
		const facts: StatusFacts = {
			...opusHigh,
			model: { id: "glm-5", name: "GLM-5", provider: "zai", thinking: true },
			thinkingLevel: "medium",
			servingFallback: { identity: "zai/glm-5" },
		};
		const view = segmentView("model", facts, settings());
		expect(view?.spans.map(part => part.t).join("")).toBe(`glm-5 · medium${dot}fallback`);
		expect(view?.spans.at(-1)).toEqual({ t: `${dot}fallback`, s: "warning" });
		expect(view?.tone).toBe("warning");
		expect(thinkingWord(facts)).toBe("medium");
		expect(segmentView("model", facts, settings({ model: { showProvider: true } }))?.spans[0]?.t).toBe("zai/glm-5");
	});

	it("keeps the configured model without a serving fallback", () => {
		const view = segmentView("model", opusHigh, settings());
		expect(view?.spans.map(part => part.t).join("")).toBe("Opus 4.5 · high");
		expect(view?.tone).toBeUndefined();
	});
});

describe("status line focused worker", () => {
	const worker: StatusFacts = {
		...corpusStatusFacts(),
		worker: { name: "PortWorker", status: "running", machine: "mlbox" },
		model: { id: "glm-5", thinking: true },
		thinkingLevel: "high",
		autoThinking: undefined,
		advisor: undefined,
		fastTier: undefined,
		slowModeLabel: undefined,
		context: { tokens: 12_000, window: 0, percent: null },
	};

	it("names the worker and shows its status, model, effort and machine", () => {
		expect(segmentView("pi", worker, settings())?.spans).toEqual([{ t: "PortWorker", s: "warning" }]);
		expect(segmentView("status", worker, settings())?.spans).toEqual([{ t: "running", s: "muted" }]);
		expect(segmentText(worker)).toBe("glm-5 · high · mlbox");
		expect(segmentText(worker, undefined, "context_total")).toBe("12K context");
	});

	it("marks a disconnected or failed worker", () => {
		expect(
			segmentView("status", { ...worker, worker: { name: "w", status: "disconnected" } }, settings())?.spans,
		).toEqual([{ t: "disconnected", s: "muted" }]);
		const failed = segmentView("status", { ...worker, worker: { name: "w", status: "error" } }, settings());
		expect(failed?.spans).toEqual([{ t: "error", s: "error" }]);
		expect(failed?.tone).toBe("error");
	});

	it("hides the main session's segments while the worker is shown", () => {
		const facts: StatusFacts = { ...worker, git: { branch: "main", status: null, pr: null }, hostname: "box" };
		for (const id of ["path", "git", "pr", "mode", "usage", "cache", "hostname", "subagents"] as const) {
			expect(segmentView(id, facts, settings())).toBeNull();
		}
	});
});
