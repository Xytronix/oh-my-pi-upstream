// Regression (#9246): the cursor transport hard-pinned every request to
// `model.requestModelId` (the collapsed `-none` off tier), so thinking-effort
// selection never reached the wire. `mapOptionsForApi` now resolves the effort
// to a routed wire id; `buildGrpcRequest` splits an OpenAI effort suffix off
// `options.wireModelId` into a `reasoning` parameter (suffixed sibling ids
// trigger Cursor's 528384), sends the rich base through `requestedModel`, and
// retains the usable sibling through legacy `modelDetails`. Declared
// `cursorRequestedModels` routes are sent as `requestedModel` only.
// buildGrpcRequest is exercised directly (the transport is HTTP/2)
// and the serialized run request is decoded back from the wire bytes.
import { describe, expect, it } from "bun:test";
import { buildGrpcRequest } from "@oh-my-pi/pi-ai/providers/cursor";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import {
	AgentClientMessageSchema,
	type AgentRunRequest,
	AgentRunRequestSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { modelFixture, userContext } from "./helpers/uai9";

const lowId = "grok-4.7[context=256k,reasoning_effort=low,fast=false]";
const highId = "grok-4.7[context=256k,reasoning_effort=high,fast=false]";
const model = modelFixture({
	id: "grok-4.7",
	name: "Grok 4.7 (256k)",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://api2.cursor.sh",
	reasoning: true,
	thinking: {
		mode: "effort",
		requiresEffort: true,
		defaultLevel: Effort.High,
		efforts: [Effort.Low, Effort.High],
		effortRouting: { off: highId, [Effort.Low]: lowId, [Effort.High]: highId },
	},
	cursorRequestedModels: {
		[lowId]: {
			modelId: "grok-4.7",
			maxMode: false,
			parameters: [
				{ id: "context", value: "256k" },
				{ id: "reasoning_effort", value: "low" },
				{ id: "fast", value: "false" },
			],
		},
		[highId]: {
			modelId: "grok-4.7",
			maxMode: false,
			parameters: [
				{ id: "context", value: "256k" },
				{ id: "reasoning_effort", value: "high" },
				{ id: "fast", value: "false" },
			],
		},
	},
	contextWindow: 256_000,
	maxTokens: 32_000,
});

describe("Cursor effort route selection", () => {
	it.each([
		{ reasoning: Effort.Low, disableReasoning: false, expected: "low" },
		{ reasoning: Effort.Low, disableReasoning: true, expected: "high" },
		{ reasoning: undefined, disableReasoning: false, expected: "high" },
	])(
		"selects a complete declared route (reasoning=$reasoning, disabled=$disableReasoning)",
		async ({ reasoning, disableReasoning, expected }) => {
			let requestBytes: Uint8Array | undefined;
			const stream = streamSimple(model, userContext("Hello", 1), {
				apiKey: "test-token",
				reasoning,
				disableReasoning,
				onPayload: payload => {
					if (!payload || typeof payload !== "object" || !("requestedModel" in payload)) {
						throw new Error("expected Cursor Run payload");
					}
					// onPayload erases the provider type; this hook receives our Cursor Run request.
					const request = payload as AgentRunRequest;
					requestBytes = toBinary(AgentRunRequestSchema, request);
					throw new Error("stop before transport");
				},
			});
			for await (const _event of stream) {
				// Drain the request after the inspection hook ends it.
			}
			if (!requestBytes) throw new Error("Cursor request was not built");
			const request = fromBinary(AgentRunRequestSchema, requestBytes);
			expect(request.modelDetails).toBeUndefined();
			expect(request.requestedModel).toMatchObject({
				modelId: "grok-4.7",
				maxMode: false,
			});
			expect(request.requestedModel?.parameters.map(({ id, value }) => ({ id, value }))).toEqual([
				{ id: "context", value: "256k" },
				{ id: "reasoning_effort", value: expected },
				{ id: "fast", value: "false" },
			]);
		},
	);
});

const terraModel: Model<"cursor-agent"> = modelFixture({
	id: "gpt-5.6-terra",
	name: "GPT-5.6 Terra",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://api2.cursor.sh",
	reasoning: true,
	requestModelId: "gpt-5.6-terra-none",
	thinking: {
		mode: "effort",
		efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
		effortRouting: {
			off: "gpt-5.6-terra-none",
			[Effort.Low]: "gpt-5.6-terra-low",
			[Effort.Medium]: "gpt-5.6-terra-medium",
			[Effort.High]: "gpt-5.6-terra-high",
			[Effort.XHigh]: "gpt-5.6-terra-xhigh",
			[Effort.Max]: "gpt-5.6-terra-max",
		},
	},
	maxTokens: 32_000,
});

const context: Context = userContext("Say hello");

function decodeRunRequest(requestBytes: Uint8Array): { case: string; value: Record<string, any> } {
	const decoded = fromBinary(AgentClientMessageSchema, requestBytes);
	return decoded.message as unknown as { case: string; value: Record<string, any> };
}

describe("cursor effort routing", () => {
	it("sends the effort-routed wire id, not the collapsed off tier", async () => {
		const { requestBytes } = await buildGrpcRequest(
			terraModel,
			context,
			{ wireModelId: "gpt-5.6-terra-medium" },
			{ conversationId: "conv-1", blobStore: new Map() },
		);
		const run = decodeRunRequest(requestBytes).value;
		expect(run.requestedModel.modelId).toBe("gpt-5.6-terra");
		expect(run.modelDetails.modelId).toBe("gpt-5.6-terra-medium");
		expect(run.requestedModel.parameters).toEqual([expect.objectContaining({ id: "reasoning", value: "medium" })]);

		// Logical id stays as the display id for local attribution.
		expect(run.modelDetails.displayModelId).toBe("gpt-5.6-terra");
	});

	it("falls back to requestModelId when no wire id is routed", async () => {
		const { requestBytes } = await buildGrpcRequest(terraModel, context, undefined, {
			conversationId: "conv-2",
			blobStore: new Map(),
		});
		const run = decodeRunRequest(requestBytes).value;
		// The routed off-tier sibling still normalizes: suffixed sibling ids
		// trigger Cursor's 528384, so -none goes out as the bare base id, with
		// the usable sibling retained on legacy modelDetails.
		expect(run.requestedModel.modelId).toBe("gpt-5.6-terra");
		expect(run.modelDetails.modelId).toBe("gpt-5.6-terra-none");
		expect(run.requestedModel.parameters).toEqual([]);
	});
});
