import { describe, expect, test } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import {
	XAI_GROK_BUILD_BASE_URL,
	XAI_GROK_BUILD_TOKEN_AUTH,
	resetVendorCatalogGatewayForTest,
	setVendorCatalogGateway,
	xaiGrokBuildModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const context: Context = {
	messages: [{ role: "user", content: "METADATA_LOOPBACK_MARKER", timestamp: 1 }],
};
const efforts = [
	{ id: "xhigh", value: "xhigh", label: "Extra High", default: false },
	{ id: "high", value: "high", label: "High", default: true },
	{ id: "medium", value: "medium", label: "Medium", default: false },
	{ id: "low", value: "low", label: "Low", default: false },
];
const nativeRows = [
	{
		id: "grok-4.7",
		model: "grok-4.7",
		name: "Grok 4.7",
		description: "Native build model.",
		model_family: "xai",
		api_backend: "responses",
		context_window: 256_000,
		context_windows: [256_000, 500_000],
		supports_reasoning_effort: true,
		reasoning_effort: "high",
		reasoning_efforts: efforts,
	},
	{
		id: "grok-4.7-build-fast",
		model: "grok-4.7-build-fast",
		name: "Grok 4.7 Fast",
		description: "Fast variant. 2x the price.",
		model_family: "xai",
		api_backend: "responses",
		context_window: 256_000,
		context_windows: [256_000, 500_000],
		supports_reasoning_effort: true,
		reasoning_effort: "high",
		reasoning_efforts: efforts,
	},
	{ id: "grok-build", model: "grok-build", name: "Fixed-depth Build" },
	{
		id: "grok-metadata-disabled",
		model: "grok-metadata-disabled",
		name: "Published non-reasoning",
		reasoning: false,
		input: [],
		context_window: 0,
		max_output_tokens: 0,
	},
	{
		id: "grok-metadata-empty",
		model: "grok-metadata-empty",
		name: "Published empty ladder",
		reasoning: true,
		supports_reasoning_effort: true,
		reasoning_efforts: [],
	},
	{
		id: "grok-metadata-unknown",
		model: "grok-metadata-unknown",
		name: "Reasoning with unpublished tiers",
		reasoning: true,
		context_window: 1337,
	},
	{ id: "grok-metadata-opaque", model: "grok-metadata-opaque", name: "Unpublished capabilities" },
];

function completedSse(): Response {
	const events = [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "msg_metadata", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", output_index: 0, part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", output_index: 0, delta: "METADATA_DONE" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: "msg_metadata",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "METADATA_DONE" }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "resp_metadata",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => "data: " + JSON.stringify(event)).join("\n\n") + "\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("native metadata through cache and Responses", () => {
	test("actual-shaped native GET metadata survives offline cache and controls the unchanged native POST", async () => {
		const wire: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
		const outbound: Array<{ url: string; headers: Headers }> = [];
		const nativeGetHeaders: Headers[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/native/models") {
					nativeGetHeaders.push(request.headers);
					return Response.json({ data: nativeRows });
				}
				if (path === "/native/responses") {
					wire.push({ headers: request.headers, body: (await request.json()) as Record<string, unknown> });
					return completedSse();
				}
				if (path === "/catalog/models") return Response.json({ data: [] });
				if (path === "/models-dev") return Response.json({ xai: { models: {} } });
				return new Response("Unexpected loopback route", { status: 500 });
			},
		});
		const catalogBaseUrl = "https://metadata-catalog.fixture/v1";
		const fetch: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			outbound.push({ url, headers: new Headers(init?.headers) });
			const path =
				url === XAI_GROK_BUILD_BASE_URL + "/models"
					? "/native/models"
					: url === XAI_GROK_BUILD_BASE_URL + "/responses"
						? "/native/responses"
						: url === catalogBaseUrl + "/models"
							? "/catalog/models"
							: url === "https://models.dev/api.json"
								? "/models-dev"
								: undefined;
			if (path === undefined) throw new Error("Unexpected external URL: " + url);
			return globalThis.fetch(new URL(path, server.url), init);
		};
		setVendorCatalogGateway({ baseUrl: catalogBaseUrl, apiKey: "fixture-catalog-token" });
		const cacheDbPath = "/tmp/native-metadata-wire-" + crypto.randomUUID() + ".db";
		try {
			const nativeToken = "fixture-native-token";
			const options = { ...xaiGrokBuildModelManagerOptions({ apiKey: nativeToken, fetch }), cacheDbPath };
			const online = await createModelManager(options).refresh("online");
			expect(online.source).toBe("provider");
			expect(online.stale).toBe(false);
			const voiceIds = ["grok-tts", "grok-voice-transcribe-2.0"];
			expect(online.models.map(model => model.id).sort()).toEqual(
				[...nativeRows.map(row => row.id), ...voiceIds].sort(),
			);
			expect(nativeGetHeaders).toHaveLength(1);
			expect(nativeGetHeaders[0].get("authorization")).toBe("Bearer " + nativeToken);
			expect(nativeGetHeaders[0].get("x-xai-token-auth")).toBe(XAI_GROK_BUILD_TOKEN_AUTH);
			expect(
				outbound
					.filter(call => !call.url.startsWith(XAI_GROK_BUILD_BASE_URL))
					.every(call => call.headers.get("authorization") !== "Bearer " + nativeToken),
			).toBe(true);
			const requestCount = outbound.length;
			const offline = await createModelManager(options).refresh("offline");
			expect(offline.source).toBe("cache");
			expect(offline.stale).toBe(false);
			expect(outbound).toHaveLength(requestCount);
			expect(JSON.parse(JSON.stringify(offline.models))).toEqual(JSON.parse(JSON.stringify(online.models)));
			// The chat proxy's roster carries the seeded api.x.ai voice runners along.
			const voice = offline.models.filter(model => model.api !== "openai-responses");
			expect(voice.map(model => [model.id, model.api, model.baseUrl])).toEqual([
				["grok-tts", "xai-tts", "https://api.x.ai/v1"],
				["grok-voice-transcribe-2.0", "xai-stt", "https://api.x.ai/v1"],
			]);
			const chat = offline.models.filter(
				(model): model is Model<"openai-responses"> => model.api === "openai-responses",
			);
			const byId = new Map(chat.map(model => [model.id, model]));
			for (const id of ["grok-4.7", "grok-4.7-build-fast"]) {
				const model = byId.get(id)!;
				expect(model.contextWindow).toBe(256_000);
				expect(model.reasoningEffortSupport).toBe("supported");
				expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
				expect(model.thinking?.defaultLevel).toBe(Effort.High);
				expect(model.cost).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			}
			expect(byId.get("grok-4.7-build-fast")).toMatchObject({
				name: "Grok 4.7 Fast",
				maxTokens: null,
				input: ["text"],
			});
			expect(byId.get("grok-4.7-build-fast")?.description).toBe("Fast variant. 2x the price.");
			expect(byId.get("grok-metadata-disabled")).toMatchObject({
				reasoning: false,
				input: [],
				contextWindow: null,
				maxTokens: null,
			});
			for (const id of ["grok-build", "grok-metadata-disabled", "grok-metadata-empty"]) {
				expect(byId.get(id)?.reasoningEffortSupport).toBe("unsupported");
				expect(byId.get(id)?.thinking).toBeUndefined();
			}
			for (const id of ["grok-metadata-unknown", "grok-metadata-opaque"]) {
				const model = byId.get(id)!;
				expect(model.reasoningEffortSupport).toBe("unknown");
				expect(model.thinking).toBeUndefined();
				expect(model.compatConfig?.supportsReasoningEffort).toBeUndefined();
				expect(model.compatConfig?.omitReasoningEffort).toBeUndefined();
			}
			for (const model of chat) {
				expect(model.provider).toBe("xai-grok-build");
				expect(model.baseUrl).toBe(XAI_GROK_BUILD_BASE_URL);
				const stream = streamOpenAIResponses(model, context, {
					apiKey: nativeToken,
					fetch,
					...(model.reasoningEffortSupport !== "unknown" && { reasoning: "xhigh" as const }),
				});
				const events = [];
				for await (const event of stream) {
					events.push(event);
					if (event.type === "done" || event.type === "error") break;
				}
				expect(events.some(event => event.type === "error")).toBe(false);
				expect(events.some(event => event.type === "done")).toBe(true);
				expect(wire.at(-1)?.headers.get("authorization")).toBe("Bearer " + nativeToken);
				expect(wire.at(-1)?.headers.get("x-xai-token-auth")).toBe(XAI_GROK_BUILD_TOKEN_AUTH);
				expect(wire.at(-1)?.body.model).toBe(model.id);
				expect(wire.at(-1)?.body.stream).toBe(true);
				expect(wire.at(-1)?.body.store).toBe(false);
				expect(wire.at(-1)?.body.reasoning).toEqual(
					model.reasoningEffortSupport === "supported" ? { effort: "xhigh" } : undefined,
				);
			}
			expect(wire).toHaveLength(nativeRows.length);
			expect(
				outbound
					.filter(call => call.url.endsWith("/responses"))
					.every(call => call.url === XAI_GROK_BUILD_BASE_URL + "/responses"),
			).toBe(true);
		} finally {
			await server.stop(true);
			resetVendorCatalogGatewayForTest();
			await Promise.all(
				[cacheDbPath, cacheDbPath + "-shm", cacheDbPath + "-wal"].map(path =>
					Bun.file(path)
						.delete()
						.catch(() => {}),
				),
			);
		}
	});
});
