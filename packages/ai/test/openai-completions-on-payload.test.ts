// Regression: openai-completions ignored the onPayload replacement return value, so
// before_provider_request hooks could never transform the body sent upstream.
import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { deltaStream, gpt4oMini, runStream, userContext } from "./helpers/tai8";

const replaced = [{ role: "user", content: "replacement" }];

describe("openai-completions onPayload replacement", () => {
	it.each([
		["async", async (payload: unknown) => ({ ...(payload as object), messages: replaced })],
		["sync", (payload: unknown) => ({ ...(payload as object), messages: replaced })],
	])(
		"sends a %s onPayload replacement body",
		async (_kind, onPayload) => {
			const { result, fetch } = await runStream(
				gpt4oMini,
				userContext("Say hello"),
				[deltaStream([{ content: "ok" }])],
				{
					onPayload,
				},
			);

			expect(result.stopReason).toBe("stop");
			expect(fetch.bodies[0]?.messages).toEqual(replaced);
		},
		10_000,
	);

	it("keeps the original body when onPayload returns undefined", async () => {
		const { fetch } = await runStream(gpt4oMini, userContext("Say hello"), [deltaStream([{ content: "ok" }])], {
			onPayload: async () => undefined,
		});

		expect(JSON.stringify(fetch.bodies[0]?.messages)).toContain("Say hello");
	}, 10_000);
});

describe("openai-completions payload encoding", () => {
	const model = buildModel({
		provider: "payload-selection-test",
		id: "bound-model",
		name: "Bound model",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
		input: ["text"],
		supportsTools: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
		compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
	});
	const ok = () => [deltaStream([{ content: "ok" }])];

	it("keeps ordinary toJSON behavior without replaying its serialized capture", async () => {
		let executions = 0;
		const { result, fetch } = await runStream(model, userContext("Say hello"), ok(), {
			onPayload: payload => ({
				...(payload as object),
				toJSON() {
					executions++;
					return { ...(payload as object), model: "ordinary-hook-model" };
				},
			}),
		});
		expect(result.stopReason).toBe("stop");
		expect(fetch.bodies[0]?.model).toBe("ordinary-hook-model");
		expect(executions).toBe(1);
	});

	it("uses requestModelId rather than the public catalog alias", async () => {
		const { result, fetch } = await runStream(
			{ ...model, requestModelId: "authorized-wire-model" },
			userContext("Say hello"),
			ok(),
			{ reasoning: Effort.High },
		);
		expect(result.stopReason).toBe("stop");
		expect(fetch.bodies[0]?.model).toBe("authorized-wire-model");
		expect(fetch.bodies[0]?.reasoning_effort).toBe("high");
	});

	it("allows a payload hook to override reasoning effort", async () => {
		const { result, fetch } = await runStream(model, userContext("Say hello"), ok(), {
			reasoning: Effort.High,
			onPayload: payload => Object.assign(payload as object, { reasoning_effort: "low" }),
		});
		expect(result.stopReason).toBe("stop");
		expect(fetch.bodies[0]?.model).toBe(model.id);
		expect(fetch.bodies[0]?.reasoning_effort).toBe("low");
	});

	it("keeps requests working when the model has no effort dial", async () => {
		const undialled = {
			...model,
			thinking: undefined,
			compat: { ...model.compat, supportsReasoningParams: false, supportsReasoningEffort: false },
		};
		const { result, fetch } = await runStream(undialled, userContext("Say hello"), ok(), { reasoning: "high" });
		expect(result.stopReason).toBe("stop");
		expect(fetch.urls).toHaveLength(1);
	});

	it.each([false, true])("routes the effort encoded in the selected wire model (hook rewrite: %p)", async rewrite => {
		const routed = {
			...model,
			thinking: {
				mode: "effort" as const,
				efforts: [Effort.Low, Effort.High],
				effortRouting: { off: "plain-wire", low: "low-wire", high: "high-wire" },
			},
			compat: { ...model.compat, supportsReasoningParams: false, supportsReasoningEffort: false },
		};
		const { result, fetch } = await runStream(routed, userContext("Say hello"), ok(), {
			reasoning: "high",
			onPayload: rewrite ? payload => Object.assign(payload as object, { model: "low-wire" }) : undefined,
		});
		expect(result.stopReason).toBe("stop");
		expect(fetch.bodies).toHaveLength(1);
		expect(fetch.bodies[0]?.model).toBe(rewrite ? "low-wire" : "high-wire");
	});
});
