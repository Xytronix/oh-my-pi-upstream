import { afterEach, describe, expect, it, vi } from "bun:test";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { type TranscriptionHandler, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, type GatewayOptions, GW_TOKEN, startGateway } from "./helpers/tai7";

const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);
const UPSTREAM_RESULT = {
	text: "Hello from audio.",
	language: "en",
	duration: 4.25,
	segments: [{ id: 0, start: 0, end: 4.25, text: "Hello from audio." }],
	words: [{ word: "Hello", start: 0, end: 0.4 }],
	usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11, cost: 0.0025, seconds: 4.25 },
};

interface UpstreamForm {
	url: string;
	authorization: string | null;
	model: unknown;
	responseFormat: unknown;
	language: unknown;
	timestampGranularities: unknown[];
	fileName: string;
	mimeType: string;
	audio: Uint8Array;
}

const transcriptionModel = (
	provider: string,
	id: string,
	api: Api = "openai-transcriptions",
	baseUrl?: string,
): Model<Api> =>
	buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: baseUrl ?? (provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1"),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		kind: "stt",
	} satisfies ModelSpec<Api>);

/** A multipart transcription body: `model`, a wav `file`, then `fields`. */
function form(
	model: string,
	fields: Record<string, string> = {},
	file = new File([AUDIO], "speech.wav", { type: "audio/wav" }),
) {
	const body = new FormData();
	body.append("model", model);
	body.append("file", file);
	for (const name in fields) body.append(name, fields[name]);
	return body;
}

describe("auth-gateway POST /v1/audio/transcriptions", () => {
	let gw: Gateway | undefined;
	let upstream: UpstreamForm[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
		upstream = [];
	});
	const boot = async (options: GatewayOptions = {}) => {
		gw = await startGateway({
			keys: { openai: "openai-secret", openrouter: "openrouter-secret", xai: "xai-secret" },
			models: [
				transcriptionModel("openai", "whisper-1"),
				transcriptionModel("openrouter", "openai/whisper-large-v3"),
				transcriptionModel("local", "whisper-small", "local-inference", "local://inference"),
				transcriptionModel("xai", "grok-voice-transcribe-2.0", "xai-stt", "https://api.x.ai/v1"),
			],
			upstream: async ({ url, auth, init }) => {
				if (!(init?.body instanceof FormData)) throw new Error("Expected upstream multipart body");
				const file = init.body.get("file");
				if (!(file instanceof File)) throw new Error("Expected upstream audio file");
				upstream.push({
					url,
					authorization: auth,
					model: init.body.get("model"),
					responseFormat: init.body.get("response_format"),
					language: init.body.get("language"),
					timestampGranularities: init.body.getAll("timestamp_granularities[]"),
					fileName: file.name,
					mimeType: file.type,
					audio: new Uint8Array(await file.arrayBuffer()),
				});
				return Response.json(UPSTREAM_RESULT);
			},
			...options,
		});
		return gw;
	};
	const send = (harness: Gateway, body: FormData, headers: Record<string, string> = {}) =>
		fetch(`${harness.url}/v1/audio/transcriptions`, {
			method: "POST",
			headers: { Authorization: `Bearer ${GW_TOKEN}`, ...headers },
			body,
		});

	it("forwards multipart audio bytes and model through the broker credential", async () => {
		const harness = await boot();
		const observed: object[] = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		// Bun before 1.5 rewrote a multipart `audio/wav` part to `audio/x-wav`; `audio/mpeg` survives either way.
		const body = form(
			"openai/whisper-1",
			{ language: "en" },
			new File([AUDIO], "sample.mp3", { type: "audio/mpeg" }),
		);
		const response = await send(harness, body, { "x-omp-app": "dictation-client" });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_RESULT);
		expect(upstream).toMatchObject([
			{
				url: "https://api.openai.com/v1/audio/transcriptions",
				authorization: "Bearer openai-secret",
				model: "whisper-1",
				responseFormat: "json",
				language: "en",
				fileName: "sample.mp3",
				mimeType: "audio/mpeg",
				audio: AUDIO,
			},
		]);
		expect(observed).toMatchObject([
			{ provider: "openai", model: "whisper-1", costUsd: 0.0025, client: { app: "dictation-client" } },
		]);
	});

	it("preserves native transcription wire identity, private headers, bytes, and usage over real HTTP", async () => {
		const calls: Array<{
			path: string;
			headers: Headers;
			fields: Array<[string, string]>;
			file: { name: string; type: string; bytes: Uint8Array };
		}> = [];
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				if (path !== "/bf/v1/audio/transcriptions")
					return new Response("wrong transcription endpoint", { status: 404 });
				const form = await req.formData();
				const file = form.get("file");
				if (!(file instanceof File)) return new Response("missing audio file", { status: 400 });
				calls.push({
					path,
					headers: req.headers,
					fields: [...form.entries()].filter((entry): entry is [string, string] => typeof entry[1] === "string"),
					file: { name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) },
				});
				return Response.json(UPSTREAM_RESULT);
			},
		});
		let headerResolutions = 0;
		const nativeModel: Model<Api> = {
			...transcriptionModel("bifrost", "catalog-transcription", "openai-transcriptions"),
			requestModelId: "openai/whisper-1",
			baseUrl: `http://127.0.0.1:${upstream.port}/bf/v1/`,
			headers: { "x-stale-private": "do-not-replay" },
			resolveHeaders: async signal => {
				expect(signal).toBeInstanceOf(AbortSignal);
				headerResolutions++;
				return {
					"x-provider-private": "transcription-provider-secret",
					"x-model-private": `transcription-secret-${headerResolutions}`,
					authorization: "Bearer $$BEARERTOKEN_8GD63EUAINKJ:L$$",
					"Content-Type": "application/json",
				};
			},
		};
		const storage = await AuthStorage.create(":memory:");
		storage.keys.setRuntime("bifrost", "bf-transcription-key");
		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["media-gateway-token"],
			storage,
			resolveModel: id => (id === "bifrost/catalog-transcription" ? nativeModel : undefined),
			version: "test",
		});
		const observed: Parameters<AuthStorage["usage"]["observe"]>[0][] = [];
		const observe = vi.spyOn(storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		try {
			const form = new FormData();
			form.set("model", "bifrost/catalog-transcription");
			form.set("file", new File([AUDIO], "speech.wav", { type: "audio/wav" }));
			form.set("response_format", "verbose_json");
			form.set("language", "en");
			form.set("prompt", "Capitalized names.");
			form.set("temperature", "0.2");
			form.append("timestamp_granularities[]", "word");
			const response = await fetch(`${gateway.url}/v1/audio/transcriptions`, {
				method: "POST",
				headers: {
					Authorization: "Bearer media-gateway-token",
					"x-omp-app": "bf-dictation-client",
					"x-client-private": "caller-only-secret",
				},
				body: form,
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(UPSTREAM_RESULT);
			expect(response.headers.get("x-provider-private")).toBeNull();
			expect(response.headers.get("x-model-private")).toBeNull();
			expect(response.headers.get("x-litellm-response-cost")).toBe("0.0025");
			const consumer: Model<Api> = {
				...nativeModel,
				provider: "caller",
				id: "transcription-alias",
				requestModelId: "bifrost/catalog-transcription",
				baseUrl: `${gateway.url}/v1`,
				headers: { "x-omp-app": "bf-dictation-client" },
				resolveHeaders: undefined,
			};
			const result = await transcribeAudio(
				consumer,
				{
					audio: AUDIO,
					fileName: "speech.wav",
					mimeType: "audio/wav",
					responseFormat: "verbose_json",
					language: "en",
					prompt: "Capitalized names.",
					temperature: 0.2,
					timestampGranularities: ["word"],
				},
				{ apiKey: "media-gateway-token" },
			);
			expect(result).toMatchObject({
				text: UPSTREAM_RESULT.text,
				language: "en",
				duration: 4.25,
				segments: UPSTREAM_RESULT.segments,
				words: UPSTREAM_RESULT.words,
				seconds: 4.25,
				usage: { input: 8, output: 3, totalTokens: 11, cost: { total: 0.0025 } },
			});
			expect(calls).toHaveLength(2);
			for (const [index, call] of calls.entries()) {
				expect(call.path).toBe("/bf/v1/audio/transcriptions");
				expect(call.headers.get("content-type")).toStartWith("multipart/form-data;");
				expect(call.headers.get("authorization")).toBe("Bearer bf-transcription-key");
				expect(call.headers.get("x-provider-private")).toBe("transcription-provider-secret");
				expect(call.headers.get("x-model-private")).toBe(`transcription-secret-${index + 1}`);
				expect(call.headers.get("x-stale-private")).toBeNull();
				expect(call.headers.get("x-client-private")).toBeNull();
				expect(Object.fromEntries(call.fields)).toEqual({
					model: "openai/whisper-1",
					response_format: "verbose_json",
					language: "en",
					prompt: "Capitalized names.",
					temperature: "0.2",
					"timestamp_granularities[]": "word",
				});
				expect(call.file).toEqual({ name: "speech.wav", type: "audio/x-wav", bytes: AUDIO });
			}
			expect(headerResolutions).toBe(2);
			expect(observed).toHaveLength(2);
			for (const entry of observed) {
				expect(entry).toMatchObject({
					provider: "bifrost",
					model: "catalog-transcription",
					costUsd: 0.0025,
					client: { app: "bf-dictation-client" },
				});
			}
		} finally {
			observe.mockRestore();
			await gateway.close();
			storage.close();
			upstream.stop(true);
		}
	});

	it("translates OpenRouter base64 JSON into the same upstream multipart contract", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/audio/transcriptions", {
			model: "openrouter/openai/whisper-large-v3",
			input_audio: { data: AUDIO.toBase64(), format: "wav" },
			language: "ja",
			response_format: "json",
		});
		expect(response.status).toBe(200);
		expect(upstream).toMatchObject([
			{
				url: "https://openrouter.ai/api/v1/audio/transcriptions",
				authorization: "Bearer openrouter-secret",
				model: "openai/whisper-large-v3",
				responseFormat: "json",
				language: "ja",
				fileName: "audio.wav",
				mimeType: "audio/wav",
				audio: AUDIO,
			},
		]);
	});

	it("passes verbose transcript fields and timestamp controls through", async () => {
		const harness = await boot();
		const body = form(
			"whisper-1",
			{ response_format: "verbose_json", "timestamp_granularities[]": "word" },
			new File([AUDIO], "speech.mp3"),
		);
		const response = await send(harness, body);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_RESULT);
		expect(upstream).toMatchObject([
			{ responseFormat: "verbose_json", timestampGranularities: ["word"], mimeType: "audio/mpeg" },
		]);
	});

	it.each<{ name: string; model?: string; fields: Record<string, string>; message?: string }>([
		{ name: "unsupported response formats", fields: { response_format: "text" }, message: undefined },
		{
			name: "xai-stt prompt",
			model: "xai/grok-voice-transcribe-2.0",
			fields: { prompt: "Names" },
			message: "xai-stt does not support prompt",
		},
		{
			name: "xai-stt temperature",
			model: "xai/grok-voice-transcribe-2.0",
			fields: { temperature: "0.2" },
			message: "xai-stt does not support temperature",
		},
		{
			name: "xai-stt segment timestamps",
			model: "xai/grok-voice-transcribe-2.0",
			fields: { "timestamp_granularities[]": "segment" },
			message: "xai-stt does not support segment timestamps",
		},
		{ name: "local-only models", model: "local/whisper-small", fields: {}, message: "on-device only" },
	])("rejects $name as a client error without upstream dispatch", async ({ model = "whisper-1", fields, message }) => {
		const harness = await boot();
		const response = await send(harness, form(model, fields));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				code: 400,
				type: "invalid_request_error",
				...(message && { message: expect.stringContaining(message) }),
			},
		});
		expect(upstream).toHaveLength(0);
	});

	it("answers through the handler the host supplies for the model's provider instead of upstream", async () => {
		const handler = vi.fn<TranscriptionHandler>(async () => ({
			text: "Handled by the extension.",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		}));
		const harness = await boot({ transcriptionHandler: provider => (provider === "openai" ? handler : undefined) });
		const response = await send(harness, form("openai/whisper-1"));

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ text: "Handled by the extension." });
		expect(handler).toHaveBeenCalledTimes(1);
		expect(upstream).toHaveLength(0);
	});

	it("answers 404 for an unknown model", async () => {
		const harness = await boot();
		expect((await send(harness, form("missing-model"))).status).toBe(404);
		expect(upstream).toHaveLength(0);
	});
});
