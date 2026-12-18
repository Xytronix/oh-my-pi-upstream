import { describe, expect, it } from "bun:test";
import * as vm from "node:vm";
import { JAVASCRIPT_PRELUDE_SOURCE } from "../../src/eval/js/shared/prelude";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

describe("decision helpers in the JavaScript prelude", () => {
	it("forwards decide() and rank() with one trailing options object", async () => {
		const calls: Array<{ name: string; args: unknown }> = [];
		const sandbox: Record<string, unknown> = {
			__omp_call_tool__: async (name: string, args: unknown) => {
				calls.push({ name, args });
				return { abstained: false, reason: "applied" };
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);

		const decide = sandbox.decide as (
			question: string,
			options: unknown[],
			config: Record<string, unknown>,
		) => Promise<unknown>;
		const rank = sandbox.rank as (items: unknown[], config: Record<string, unknown>) => Promise<unknown>;
		await decide("Which?", ["a", "b"], { state: { query: "b" }, kind: "choice", instructions: "Choose." });
		await rank(["a", "b"], { query: "b", top_k: 1 });

		expect(calls).toEqual([
			{
				name: "__decision__",
				args: {
					question: "Which?",
					options: ["a", "b"],
					config: { state: { query: "b" }, kind: "choice", instructions: "Choose." },
				},
			},
			{ name: "__decision_rank__", args: { items: ["a", "b"], config: { query: "b", top_k: 1 } } },
		]);
	});

	it("rejects positional configuration instead of silently changing the contract", async () => {
		const sandbox: Record<string, unknown> = { __omp_call_tool__: async () => ({}) };
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);
		const decide = sandbox.decide as (...args: unknown[]) => Promise<unknown>;
		await expect(decide("q", ["a"], { state: "s", kind: "noul", instructions: "i" }, "extra")).rejects.toThrow(
			"decide() expects",
		);
	});

	it("dispatches rank() through the host bridge without requiring an agent-visible tool", async () => {
		const session: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			settings: Settings.isolated({
				"decision.backend": "deterministic",
				"decision.manual.mode": "automatic",
				"decision.eval.enabled": true,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getSessionId: () => "decision-prelude-test",
		};
		const result = await callSessionTool(
			"__decision_rank__",
			{ items: ["a", "b"], config: { query: "b", top_k: 1 } },
			{ session },
		);
		expect(result).toMatchObject({
			fallbackUsed: true,
			abstained: true,
			reason: "unsupported_by_backend",
			kept: [
				{ id: "0", item: "a" },
				{ id: "1", item: "b" },
			],
		});
	});
});
