import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, GW_TOKEN, startGateway } from "./helpers/tai7";

const openaiSpeech = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
const xaiSpeech = getBundledModel("xai", "grok-tts");
const AUDIO = new Uint8Array([1, 3, 3, 7]);

let gw: Gateway;
beforeEach(async () => {
	gw = await startGateway({
		keys: { deepinfra: "deepinfra-secret", xai: "xai-secret" },
		models: [openaiSpeech, xaiSpeech],
		upstream: () => new Response(AUDIO, { headers: { "Content-Type": "application/octet-stream" } }),
	});
});
afterEach(() => gw.close());

describe("auth-gateway speech", () => {
	it.each([
		{
			name: "translates OpenAI speech JSON and returns raw MP3 bytes",
			request: {
				model: openaiSpeech.id,
				input: "Speak warmly",
				voice: "sky",
				response_format: "mp3",
				speed: 1.2,
				instructions: "Sound welcoming",
			},
			contentType: "audio/mpeg",
			upstream: {
				url: `${openaiSpeech.baseUrl}/audio/speech`,
				auth: "Bearer deepinfra-secret",
				json: {
					model: openaiSpeech.id,
					input: "Speak warmly",
					response_format: "mp3",
					voice: "sky",
					speed: 1.2,
					instructions: "Sound welcoming",
				},
			},
		},
		{
			name: "maps OpenAI speech fields to the xAI TTS payload",
			request: { model: xaiSpeech.id, input: "Hello from xAI", voice: "ara", response_format: "wav", speed: 1.2 },
			contentType: "audio/wav",
			upstream: {
				url: `${xaiSpeech.baseUrl}/tts`,
				auth: "Bearer xai-secret",
				json: {
					text: "Hello from xAI",
					voice_id: "ara",
					language: "auto",
					speed: 1.2,
					output_format: { codec: "wav", sample_rate: 24_000 },
				},
			},
		},
	])("$name", async ({ request, contentType, upstream }) => {
		const response = await gw.post("/v1/audio/speech", request);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(contentType);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(AUDIO);
		expect(gw.calls).toHaveLength(1);
		expect(gw.calls[0]).toMatchObject(upstream);
		expect(gw.calls[0].json).toEqual(upstream.json);
	});

	it("preserves proxy speech wire identity and private headers through real HTTP", async () => {
		const calls: Array<{ path: string; headers: Headers; body: unknown }> = [];
		const audio = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 3, 3, 7]);
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				calls.push({ path, headers: req.headers, body: await req.json() });
				if (path !== "/bf/v1/audio/speech") return new Response("wrong speech endpoint", { status: 404 });
				return new Response(audio, { headers: { "Content-Type": "audio/wav" } });
			},
		});
		let headerResolutions = 0;
		const nativeModel: Model = {
			...openaiSpeech,
			provider: "bifrost",
			id: "catalog-voice",
			requestModelId: "deepinfra/hexgrad/Kokoro-82M",
			baseUrl: `http://127.0.0.1:${upstream.port}/bf/v1/`,
			headers: { "x-stale-private": "do-not-replay" },
			resolveHeaders: async signal => {
				expect(signal).toBeInstanceOf(AbortSignal);
				headerResolutions++;
				return {
					"x-provider-private": "speech-provider-secret",
					"x-model-private": `speech-secret-${headerResolutions}`,
					authorization: "Bearer $$BEARERTOKEN_ZZTEWPEVY24C:L$$",
				};
			},
		};
		const nativeGateway = await startGateway({ keys: { bifrost: "bf-speech-key" }, models: [nativeModel] });
		try {
			const response = await nativeGateway.post(
				"/v1/audio/speech",
				{
					model: "bifrost/catalog-voice",
					input: "Speak warmly",
					voice: "sky",
					response_format: "wav",
					speed: 1.2,
					instructions: "Sound welcoming",
				},
				{ "x-client-private": "caller-only-secret" },
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("audio/wav");
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(audio);
			expect(response.headers.get("x-provider-private")).toBeNull();
			expect(response.headers.get("x-model-private")).toBeNull();
			const consumer: Model = {
				...nativeModel,
				provider: "caller",
				id: "voice-alias",
				requestModelId: "bifrost/catalog-voice",
				baseUrl: `${nativeGateway.url}/v1`,
				headers: undefined,
				resolveHeaders: undefined,
			};
			const result = await synthesizeSpeech(
				consumer,
				{ text: "Speak warmly", format: "wav", voice: "sky", speed: 1.2, instructions: "Sound welcoming" },
				{ apiKey: GW_TOKEN },
			);
			expect(result.audio).toEqual(audio);
			expect(result.mimeType).toBe("audio/wav");
			expect(result.usage).toMatchObject({ input: 0, output: 0, totalTokens: 0, cost: { total: 0 } });
			expect(calls).toHaveLength(2);
			for (const [index, call] of calls.entries()) {
				expect(call.path).toBe("/bf/v1/audio/speech");
				expect(call.body).toEqual({
					model: "deepinfra/hexgrad/Kokoro-82M",
					input: "Speak warmly",
					response_format: "wav",
					voice: "sky",
					speed: 1.2,
					instructions: "Sound welcoming",
				});
				expect(call.headers.get("authorization")).toBe("Bearer bf-speech-key");
				expect(call.headers.get("x-provider-private")).toBe("speech-provider-secret");
				expect(call.headers.get("x-model-private")).toBe(`speech-secret-${index + 1}`);
				expect(call.headers.get("x-stale-private")).toBeNull();
				expect(call.headers.get("x-client-private")).toBeNull();
			}
			expect(headerResolutions).toBe(2);
		} finally {
			await nativeGateway.close();
			upstream.stop(true);
		}
	});

	it("rejects an unsupported native speech API before dispatch", async () => {
		await using chatOnly = await startGateway({
			keys: { deepinfra: "deepinfra-secret" },
			models: [{ ...openaiSpeech, id: "unsupported-speech", api: "openai-completions", kind: "chat" }],
			upstream: () => new Response(AUDIO),
		});
		const response = await chatOnly.post("/v1/audio/speech", { model: "unsupported-speech", input: "Hello" });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { type: "invalid_request_error", message: expect.stringContaining("does not synthesize speech") },
		});
		expect(chatOnly.calls).toHaveLength(0);
	});

	it.each([
		{
			name: "an unsupported response_format",
			request: { model: openaiSpeech.id, input: "No OGG", response_format: "ogg" },
			status: 400,
		},
		{
			name: "a schema-valid codec the xAI adapter rejects",
			request: { model: xaiSpeech.id, input: "No FLAC", response_format: "flac" },
			status: 400,
			message: "xai-tts does not support flac output; use mp3, wav or pcm",
		},
		{
			name: "xAI input past the adapter character limit",
			request: { model: xaiSpeech.id, input: "a".repeat(60_001) },
			status: 400,
			message: "xai-tts input exceeds the 60000-character limit",
		},
		{
			name: "an unknown speech model",
			request: { model: "missing-voice-model", input: "Hello" },
			status: 404,
			message: "Unknown model: missing-voice-model",
		},
	])("rejects $name before dispatch", async ({ request, status, message }) => {
		const response = await gw.post("/v1/audio/speech", request);
		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({
			error: { code: status, type: "invalid_request_error", ...(message && { message }) },
		});
		expect(gw.calls).toHaveLength(0);
	});
});
