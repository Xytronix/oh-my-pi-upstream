import { describe, expect, test } from "bun:test";
import { setAntigravityFetchForTesting } from "@oh-my-pi/pi-catalog/wire/antigravity-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import type { ApiKey } from "../src/auth-retry";
import { embedOpenAI } from "../src/embeddings/openai-embeddings";
import { generateFactoryDroidImage } from "../src/images/factory-droid";
import type { MediaGatewayContext, MediaGatewayResult } from "../src/images/gateway-request";
import { generateAntigravityImage } from "../src/images/google-antigravity";
import { generateGoogleImage } from "../src/images/google-generative-ai";
import { generateHostedImage } from "../src/images/openai-hosted";
import { generateOpenAIImage } from "../src/images/openai-images";
import { generateOpenRouterImage } from "../src/images/openrouter-images";
import { rerankOpenRouter } from "../src/rerank/openrouter-rerank";
import { synthesizeOpenAiSpeech } from "../src/speech/openai-speech";
import { synthesizeXaiSpeech } from "../src/speech/xai-tts";
import { transcribeOpenAI } from "../src/transcription/openai-transcriptions";
import { downloadOpenRouterVideo, pollOpenRouterVideo, submitOpenRouterVideo } from "../src/video/openrouter-video";
import { factoryModel, WORKOS_TOKEN } from "./helpers/factory-droid";

const BASE_URL = "https://provider.example/bf/v1";
const IMAGE = Buffer.from("image bytes").toString("base64");
const CONFIGURED_HEADERS = {
	"x-request-id": "configured-id",
	"x-opencode-client": "opencode",
	session_id: "opencode-affinity",
	"x-provider-private": "provider-secret",
};
const CONTEXT: MediaGatewayContext = {
	sessionId: "legacy-session",
	inferenceSession: {
		id: "requesting-session",
		parentId: "parent-session",
		projectId: "project-one",
		agent: "media-agent",
	},
};

type MediaOptions = MediaGatewayContext & { apiKey: ApiKey; fetch: FetchImpl };

interface MediaCase {
	name: string;
	api: Api;
	purpose: string;
	path: string;
	run: (model: Model<Api>, options: MediaOptions) => Promise<MediaGatewayResult>;
	response: () => Response;
}

function mediaModel(api: Api, gateway: boolean): Model<Api> {
	return buildModel({
		id: "media-model",
		name: "Media model",
		api,
		provider: "custom-media",
		...(gateway ? { gateway: "bifrost" as const } : {}),
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		headers: CONFIGURED_HEADERS,
	} satisfies ModelSpec<Api>);
}

function imageResponse(): Response {
	return Response.json({ data: [{ b64_json: IMAGE }] });
}

function videoResponse(): Response {
	return Response.json({ id: "provider-job", generation_id: "provider-generation", status: "completed" });
}

const cases: MediaCase[] = [
	{
		name: "embeddings",
		api: "openai-embeddings",
		purpose: "embeddings",
		path: "/embeddings",
		run: (model, options) => embedOpenAI(model, { input: "hello", encodingFormat: "float" }, options),
		response: () => Response.json({ data: [{ index: 0, embedding: [0.5] }], model: "resolved-embedding" }),
	},
	{
		name: "rerank",
		api: "openrouter-rerank",
		purpose: "rerank",
		path: "/rerank",
		run: (model, options) => rerankOpenRouter(model, { query: "hello", documents: ["world"] }, options),
		response: () => Response.json({ model: "resolved-rerank", results: [{ index: 0, relevance_score: 0.8 }] }),
	},
	{
		name: "OpenAI images",
		api: "openai-images",
		purpose: "image",
		path: "/images/generations",
		run: (model, options) => generateOpenAIImage(model, { prompt: "a cat" }, options),
		response: imageResponse,
	},
	{
		name: "OpenRouter images",
		api: "openrouter-images",
		purpose: "image",
		path: "/images",
		run: (model, options) => generateOpenRouterImage(model, { prompt: "a cat" }, options),
		response: imageResponse,
	},
	{
		name: "Gemini images",
		api: "google-generative-ai",
		purpose: "image",
		path: "/models/media-model:generateContent",
		run: (model, options) => generateGoogleImage(model, { prompt: "a cat" }, options),
		response: () =>
			Response.json({
				candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: IMAGE } }] } }],
			}),
	},
	{
		name: "OpenAI speech",
		api: "openai-speech",
		purpose: "speech",
		path: "/audio/speech",
		run: (model, options) => synthesizeOpenAiSpeech(model, { text: "hello", format: "mp3" }, options),
		response: () => new Response("audio"),
	},
	{
		name: "xAI speech",
		api: "xai-tts",
		purpose: "speech",
		path: "/tts",
		run: (model, options) => synthesizeXaiSpeech(model, { text: "hello", format: "mp3" }, options),
		response: () => new Response("audio"),
	},
	{
		name: "transcription",
		api: "openai-transcriptions",
		purpose: "transcription",
		path: "/audio/transcriptions",
		run: (model, options) =>
			transcribeOpenAI(
				model,
				{ audio: new Uint8Array([1, 2]), mimeType: "audio/wav", responseFormat: "json" },
				options,
			),
		response: () => Response.json({ text: "hello" }),
	},
	{
		name: "video submission",
		api: "openrouter-video",
		purpose: "video",
		path: "/videos",
		run: (model, options) => submitOpenRouterVideo(model, { prompt: "a cat" }, options),
		response: videoResponse,
	},
	{
		name: "video polling",
		api: "openrouter-video",
		purpose: "video",
		path: "/videos/provider-job",
		run: (model, options) => pollOpenRouterVideo(model, "provider-job", options),
		response: videoResponse,
	},
	{
		name: "video content",
		api: "openrouter-video",
		purpose: "video",
		path: "/videos/provider-job/content",
		run: (model, options) => downloadOpenRouterVideo(model, "provider-job", options),
		response: () => new Response("video", { headers: { "Content-Type": "video/mp4" } }),
	},
];

function expectFingerprint(headers: Headers): void {
	expect(headers.get("x-opencode-client")).toBe("opencode");
	expect(headers.get("session_id")).toBe("opencode-affinity");
	expect(headers.get("x-provider-private")).toBe("provider-secret");
}

function expectNoGatewayHeaders(headers: Headers): void {
	expect([...headers.keys()].filter(name => name.startsWith("x-bf-"))).toEqual([]);
}

describe("Bifrost native media correlation", () => {
	test("the Bifrost provider identity accepts an explicit requesting session without a gateway flag", async () => {
		let headers = new Headers();
		const result = await embedOpenAI(
			{ ...mediaModel("openai-embeddings", false), provider: "bifrost" },
			{ input: "hello", encodingFormat: "float" },
			{
				apiKey: "key",
				sessionId: "requesting-session",
				fetch: async (_input, init) => {
					headers = new Headers(init?.headers);
					return Response.json({ data: [{ index: 0, embedding: [0.5] }], model: "resolved-embedding" });
				},
			},
		);
		expect(headers.get("x-bf-session-id")).toBe("requesting-session");
		expect(headers.get("x-bf-lh-parent-session")).toBeNull();
		expect(result.gatewayRequestIds).toEqual([headers.get("x-request-id")!]);
	});

	for (const media of cases) {
		for (const gateway of [false, true]) {
			test(`${media.name} ${gateway ? "labels a marked gateway" : "preserves direct headers"}`, async () => {
				const calls: Array<{ url: string; headers: Headers; redirect: RequestInit["redirect"] }> = [];
				const result = await media.run(mediaModel(media.api, gateway), {
					...CONTEXT,
					requestPurpose: "media-review",
					apiKey: "test-key",
					fetch: async (input, init) => {
						calls.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
						return media.response();
					},
				});
				expect(calls).toHaveLength(1);
				const [call] = calls;
				expect(call.url).toBe(`${BASE_URL}${media.path}`);
				expectFingerprint(call.headers);
				if (media.api === "google-generative-ai") expect(call.headers.get("x-goog-api-key")).toBe("test-key");
				else expect(call.headers.get("authorization")).toBe("Bearer test-key");
				if (gateway) {
					expect(call.headers.get("x-bf-session-id")).toBe("requesting-session");
					expect(call.headers.get("x-bf-lh-parent-session")).toBe("parent-session");
					expect(call.headers.get("x-bf-lh-project")).toBe("project-one");
					expect(call.headers.get("x-bf-lh-agent")).toBe("media-agent");
					expect(call.headers.get("x-bf-lh-purpose")).toBe("media-review");
					expect(call.headers.get("x-request-id")).not.toBe("configured-id");
					expect(call.redirect).toBe("error");
					expect(result.gatewayRequestId).toBe(call.headers.get("x-request-id")!);
					expect(result.gatewayRequestIds).toEqual([result.gatewayRequestId!]);
				} else {
					expectNoGatewayHeaders(call.headers);
					expect(call.headers.get("x-request-id")).toBe("configured-id");
					expect(call.redirect).toBeUndefined();
					expect(result).not.toHaveProperty("gatewayRequestId");
					expect(result).not.toHaveProperty("gatewayRequestIds");
				}
			});
		}

		test(`${media.name} renews gateway IDs after authentication failure without inventing a session`, async () => {
			const calls: Headers[] = [];
			const result = await media.run(mediaModel(media.api, true), {
				apiKey: context => (context.error ? "refreshed-key" : "expired-key"),
				fetch: async (_input, init) => {
					const headers = new Headers(init?.headers);
					calls.push(headers);
					return calls.length === 1
						? Response.json({ error: { message: "expired credential" } }, { status: 401 })
						: media.response();
				},
			});
			expect(calls).toHaveLength(2);
			const ids = calls.map(headers => headers.get("x-request-id")!);
			expect(new Set(ids).size).toBe(2);
			for (const headers of calls) {
				expectFingerprint(headers);
				expect(headers.get("x-bf-session-id")).toBeNull();
				expect(headers.get("x-bf-lh-parent-session")).toBeNull();
				expect(headers.get("x-bf-lh-project")).toBeNull();
				expect(headers.get("x-bf-lh-agent")).toBeNull();
				expect(headers.get("x-bf-lh-purpose")).toBe(media.purpose);
			}
			const authHeader = media.api === "google-generative-ai" ? "x-goog-api-key" : "authorization";
			const bearerPrefix = authHeader === "authorization" ? "Bearer " : "";
			expect(calls[0].get(authHeader)).toBe(`${bearerPrefix}expired-key`);
			expect(calls[1].get(authHeader)).toBe(`${bearerPrefix}refreshed-key`);
			expect(result.gatewayRequestIds).toEqual(ids);
			expect(result.gatewayRequestId).toBe(ids[1]!);
		});
	}

	test("image multipart fallback records distinct attempts and keeps the multipart boundary implicit", async () => {
		const calls: Array<{ url: string; headers: Headers; body: RequestInit["body"] }> = [];
		const result = await generateOpenAIImage(
			{ ...mediaModel("openai-images", true), provider: "openai" },
			{ prompt: "paint this", inputImages: [{ data: IMAGE, mimeType: "image/png" }] },
			{
				...CONTEXT,
				apiKey: "test-key",
				fetch: async (input, init) => {
					calls.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body });
					return calls.length === 1 ? new Response("not found", { status: 404 }) : imageResponse();
				},
			},
		);
		expect(calls.map(call => call.url)).toEqual([`${BASE_URL}/images/edits`, `${BASE_URL}/images/generations`]);
		expect(calls[0].body).toBeInstanceOf(FormData);
		expect(calls[0].headers.get("content-type")).toBeNull();
		expect(calls[1].headers.get("content-type")).toBe("application/json");
		const ids = calls.map(call => call.headers.get("x-request-id")!);
		expect(new Set(ids).size).toBe(2);
		expect(result.gatewayRequestIds).toEqual(ids);
		expect(result.gatewayRequestId).toBe(ids[1]!);
	});

	for (const assetUrl of ["https://assets.example/image.png", "https://provider.example/assets/image.png"]) {
		test(`image download to ${assetUrl} receives neither gateway labels nor model auth`, async () => {
			const calls: Array<{ url: string; headers: Headers; redirect: RequestInit["redirect"] }> = [];
			const result = await generateOpenAIImage(
				mediaModel("openai-images", true),
				{ prompt: "a cat" },
				{
					...CONTEXT,
					apiKey: "test-key",
					fetch: async (input, init) => {
						calls.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
						return String(input) === assetUrl
							? new Response("image bytes", { headers: { "Content-Type": "image/png" } })
							: Response.json({ data: [{ url: assetUrl }] });
					},
				},
			);
			expect(calls).toHaveLength(2);
			expectNoGatewayHeaders(calls[1].headers);
			expect(calls[1].headers.get("authorization")).toBeNull();
			expect(calls[1].headers.get("x-request-id")).toBeNull();
			expect(calls[1].redirect).toBeUndefined();
			expect(result.gatewayRequestIds).toEqual([calls[0].headers.get("x-request-id")!]);
		});
	}

	test("concurrent embedding calls retain only their own gateway attempts", async () => {
		const firstArrived = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const ids = new Map<string, string>();
		const model = mediaModel("openai-embeddings", true);
		const fetchImpl: FetchImpl = async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as { input: string };
			ids.set(body.input, new Headers(init?.headers).get("x-request-id")!);
			if (body.input === "first") {
				firstArrived.resolve();
				await releaseFirst.promise;
			}
			return Response.json({ data: [{ index: 0, embedding: [0.5] }], model: "resolved-embedding" });
		};
		const first = embedOpenAI(
			model,
			{ input: "first", encodingFormat: "float" },
			{ apiKey: "key", fetch: fetchImpl },
		);
		await firstArrived.promise;
		const second = await embedOpenAI(
			model,
			{ input: "second", encodingFormat: "float" },
			{ apiKey: "key", fetch: fetchImpl },
		);
		releaseFirst.resolve();
		const firstResult = await first;
		expect(firstResult.gatewayRequestIds).toEqual([ids.get("first")!]);
		expect(second.gatewayRequestIds).toEqual([ids.get("second")!]);
		expect(firstResult.gatewayRequestId).not.toBe(second.gatewayRequestId);
	});

	test("video results preserve provider job and generation IDs", async () => {
		const result = await submitOpenRouterVideo(
			mediaModel("openrouter-video", true),
			{ prompt: "a cat" },
			{ apiKey: "key", fetch: async () => videoResponse() },
		);
		expect(result.id).toBe("provider-job");
		expect(result.generationId).toBe("provider-generation");
		expect(result.gatewayRequestId).not.toBe(result.id);
	});

	for (const gatewayCarrier of [false, true]) {
		test(`hosted image correlation follows the ${gatewayCarrier ? "gateway" : "direct"} carrier, not the image model`, async () => {
			const calls: Headers[] = [];
			const result = await generateHostedImage(
				mediaModel("openai-responses", !gatewayCarrier),
				{ prompt: "a cat" },
				{
					...CONTEXT,
					carrier: mediaModel("openai-responses", gatewayCarrier),
					apiKey: "key",
					fetch: async (_input, init) => {
						calls.push(new Headers(init?.headers));
						return Response.json({ output: [{ type: "image_generation_call", result: IMAGE }] });
					},
				},
			);
			expect(calls).toHaveLength(1);
			expectFingerprint(calls[0]);
			if (gatewayCarrier) {
				expect(calls[0].get("x-bf-session-id")).toBe("requesting-session");
				expect(result.gatewayRequestId).toBe(calls[0].get("x-request-id")!);
			} else {
				expectNoGatewayHeaders(calls[0]);
				expect(result.gatewayRequestId).toBeUndefined();
			}
		});
	}

	for (const id of ["gpt-image-2.5-flare", "gemini-3-pro-image-preview"]) {
		test(`Factory ${id} labels a configured gateway without changing its identity headers`, async () => {
			const calls: Headers[] = [];
			const result = await generateFactoryDroidImage(
				{ ...factoryModel(id), gateway: "bifrost", baseUrl: BASE_URL },
				{ prompt: "a cat" },
				{
					...CONTEXT,
					apiKey: WORKOS_TOKEN,
					fetch: async (_input, init) => {
						calls.push(new Headers(init?.headers));
						return id.startsWith("gpt")
							? imageResponse()
							: new Response(
									`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: IMAGE } }] }, finishReason: "STOP" }] })}\n\n`,
									{ headers: { "Content-Type": "text/event-stream" } },
								);
					},
				},
			);
			expect(calls).toHaveLength(1);
			expect(calls[0].get("authorization")).toBe(`Bearer ${WORKOS_TOKEN}`);
			expect(calls[0].get("x-factory-client")).toBe("cli");
			expect(calls[0].get("x-factory-org-id")).toBe("org-1");
			expect(calls[0].get("user-agent")).toStartWith("factory-cli/");
			expect(calls[0].get("x-bf-session-id")).toBe("requesting-session");
			expect(result.gatewayRequestIds).toEqual([calls[0].get("x-request-id")!]);
		});
	}

	test("Antigravity gateway generation does not label external discovery requests", async () => {
		const calls: Array<{ url: string; headers: Headers }> = [];
		// Antigravity image requests leave through the helper, never `options.fetch`; this stands in for it.
		const previous = setAntigravityFetchForTesting(async (input, init) => {
			const url = String(input);
			calls.push({ url, headers: new Headers(init?.headers) });
			return url.includes(":streamGenerateContent")
				? new Response(
						`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: IMAGE } }] } }] } })}\n\n`,
						{ headers: { "Content-Type": "text/event-stream" } },
					)
				: Response.json({});
		});
		const result = await generateAntigravityImage(
			mediaModel("google-gemini-cli", true),
			{ prompt: "a cat" },
			{ ...CONTEXT, apiKey: JSON.stringify({ token: "google-token", projectId: "google-project" }) },
		).finally(() => setAntigravityFetchForTesting(previous));
		const generation = calls.find(call => call.url.includes(":streamGenerateContent"))!;
		expect(generation.url).toStartWith(BASE_URL);
		expect(generation.headers.get("authorization")).toBe("Bearer google-token");
		expect(generation.headers.get("x-bf-session-id")).toBe("requesting-session");
		expect(result.gatewayRequestIds).toEqual([generation.headers.get("x-request-id")!]);
		for (const call of calls.filter(call => !call.url.startsWith(BASE_URL))) expectNoGatewayHeaders(call.headers);
	});
});
