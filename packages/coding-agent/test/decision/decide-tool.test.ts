import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	DecisionBackend,
	DecisionCallContext,
	DecisionRequest,
	DecisionResult,
} from "@oh-my-pi/pi-coding-agent/decision/types";
import { DecideTool } from "@oh-my-pi/pi-coding-agent/tools/decide";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { testResult } from "./fixtures";
import { cfgDecisionPrivacyMode } from "../../src/decision/settings";

function session(enabled: boolean): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated({
			"decision.backend": "typesafe",
			"decision.manual.mode": "automatic",
			"decision.tool.enabled": enabled,
		}),
		getSessionId: () => "decide-tool-test",
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

const decisionBackend: DecisionBackend = {
	id: "typesafe",
	modelVersion: "jev-1.12",
	capabilities: {
		choice: true,
		score: true,
		noul: true,
		maxChoiceOptions: 255,
		maxScoreLevels: 10,
		batch: true,
		maxStateBytes: 1_000_000,
		confidenceKind: "distribution",
	},
	status: () => ({
		id: "typesafe",
		configured: true,
		availability: "available",
		breaker: "closed",
		callsThisSession: 0,
		spendThisSessionUsd: 0,
	}),
	evaluate: async (_request: DecisionRequest, _context: DecisionCallContext): Promise<DecisionResult> =>
		testResult({
			manual: {
				questionId: "manual",
				version: 1,
				abstained: false,
				answer: { kind: "noul", noul: 0.75, confidenceKind: "none" },
			},
		}),
};

const BOX_INPUT = {
	question: "Locate the full image.",
	options: [],
	state: { image: "<image>" },
	kind: "box",
	instructions: { target: ["the image boundary", null] },
	assets: {
		"<image>": {
			format: "png",
			data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY5kAAAAASUVORK5CYII=",
		},
	},
	headers: { "TypeSafe-Danger-Zone-Images": "true" },
} as const;

function boxBackend(box = { top: 0, bottom: 1, left: 0, right: 1 }): DecisionBackend {
	return {
		...decisionBackend,
		modelVersion: "jev-1.14.0",
		capabilities: { ...decisionBackend.capabilities, box: true, assets: true, headers: true },
		evaluate: async () =>
			testResult(
				{
					manual: {
						questionId: "manual",
						version: 1,
						abstained: false,
						answer: { kind: "box", box, confidence: 0.01, confidenceKind: "native" },
					},
				},
				{ provenance: { ...testResult({}).provenance, modelVersion: "jev-1.14.0" } },
			),
	};
}

describe("decide tool", () => {
	it("is absent unless decision.tool.enabled is true", () => {
		expect(DecideTool.createIf(session(false))).toBeNull();
		expect(DecideTool.createIf(session(true))).toBeInstanceOf(DecideTool);
	});

	it("returns a typed advisory block and never claims permission", async () => {
		const tool = new DecideTool(session(true), decisionBackend);
		const result = await tool.execute("call-1", {
			question: "Does this evidence support the claim?",
			options: ["passage"],
			state: { claim: "x", passage: "y" },
			kind: "noul",
			instructions: "Judge support only.",
		});

		expect(result.details).toMatchObject({
			authority: "advisory",
			applied: [],
			result: { noul: 0.75, abstained: false, reason: "applied" },
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Authority: advisory");
		expect(text).toContain("Selection never confers permission or approval");
		expect(text).not.toContain("Recommendation:");
	});

	it("accepts structured Box inputs and preserves low native confidence as advisory output", async () => {
		const tool = new DecideTool(session(true), boxBackend());
		const result = await tool.execute("box-native", tool.parameters.assert(BOX_INPUT));
		expect(result.details).toMatchObject({
			authority: "advisory",
			applied: [],
			result: {
				box: { top: 0, bottom: 1, left: 0, right: 1 },
				confidence: 0.01,
				confidenceKind: "native",
				abstained: false,
				reason: "applied",
				provenance: { backend: "typesafe", modelVersion: "jev-1.14.0" },
			},
		});
		expect(result.details?.result).not.toHaveProperty("probabilities");
		expect(result.details?.result).not.toHaveProperty("noul");
	});

	it("keeps image requests behind the shared privacy gate", async () => {
		const privateSession = session(true);
		cfgDecisionPrivacyMode.set(privateSession.settings, "metadata");
		let calls = 0;
		const tool = new DecideTool(privateSession, {
			...boxBackend(),
			evaluate: async () => {
				calls++;
				throw new Error("private images must not reach the backend");
			},
		});
		const result = await tool.execute("box-private", tool.parameters.assert(BOX_INPUT));
		expect(result.details?.result).toMatchObject({
			abstained: true,
			abstainReason: "privacy-blocked",
			reason: "privacy_blocked",
		});
		expect(result.isError).toBe(true);
		expect(calls).toBe(0);
	});

	it("does not expose a malformed Box answer as another decision kind", async () => {
		const tool = new DecideTool(session(true), boxBackend({ top: 0.8, bottom: 0.2, left: 0, right: 1 }));
		const result = await tool.execute("box-invalid", tool.parameters.assert(BOX_INPUT));
		expect(result.isError).toBe(true);
		expect(result.details?.result?.abstained).toBe(true);
		expect(result.details?.result).not.toHaveProperty("box");
		expect(result.details?.result).not.toHaveProperty("noul");
		expect(result.details?.result).not.toHaveProperty("score");
	});

	it("rejects unused Box options and rubrics before backend evaluation", async () => {
		let calls = 0;
		const tool = new DecideTool(session(true), {
			...boxBackend(),
			evaluate: async () => {
				calls++;
				throw new Error("Box options and rubrics must not be silently discarded");
			},
		});
		for (const extra of [
			{ options: ["unused"] },
			{ criteria: { true: null, false: { target: "unused" } } },
			{ levels: [null, ["unused"]] },
		]) {
			const result = await tool.execute("box-unused", tool.parameters.assert({ ...BOX_INPUT, ...extra }));
			expect(result.isError).toBe(true);
			expect(result.details?.result).toMatchObject({
				abstained: true,
				abstainReason: "validation-failed",
				reason: "validation_failed",
			});
		}
		expect(calls).toBe(0);
	});
});
