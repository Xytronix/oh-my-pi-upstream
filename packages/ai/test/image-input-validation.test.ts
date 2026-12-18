import { describe, expect, it } from "bun:test";
import { setAntigravityFetchForTesting } from "@oh-my-pi/pi-catalog/wire/antigravity-http";
import { ValidationError } from "@oh-my-pi/pi-ai/error";
import type { Api, FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { getAntigravityUserAgent } from "@oh-my-pi/pi-catalog/wire/gemini-headers";
import { generateAntigravityImage } from "../src/images/google-antigravity";
import { generateGoogleImage } from "../src/images/google-generative-ai";
import { generateOpenAIImage } from "../src/images/openai-images";
import { generateHostedImage } from "../src/images/openai-hosted";
import { generateOpenRouterImage } from "../src/images/openrouter-images";
import type { ImageInput } from "../src/images/types";
import { testModel } from "./helpers/uai7";

const IMAGE_BYTES = Buffer.from("image input bytes");
const PADDED_IMAGE_DATA = IMAGE_BYTES.toString("base64");
const UNPADDED_IMAGE_DATA = PADDED_IMAGE_DATA.replace(/=+$/, "");
const DATA_URL_PREFIX = "data:image/png;base64,";
const API_KEY = "image-input-validation-test-key";
const ANTIGRAVITY_KEY = JSON.stringify({ token: "image-token", projectId: "test-project" });

function imageModel<TApi extends Api>(provider: string, id: string, api: TApi, baseUrl: string) {
	return testModel({
		id,
		name: `${provider}/${id}`,
		provider,
		api,
		kind: "image",
		baseUrl,
		input: ["text", "image"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 4096,
	});
}

const hostedImageModel = imageModel("openai", "gpt-image-1", "openai-responses", "https://openai.test/v1");
const hostedCarrier = imageModel("openai", "gpt-5.6", "openai-responses", "https://openai.test/v1");
const openRouterModel = imageModel(
	"openrouter",
	"google/gemini-3-pro-image",
	"openrouter-images",
	"https://openrouter.test/api/v1",
);
const openAICompatibleModel = imageModel("xai", "grok-imagine-image", "openai-images", "https://xai.test/v1");
const openAIMultipartModel = imageModel("openai", "gpt-image-1", "openai-images", "https://openai.test/v1");
const geminiModel = imageModel(
	"google",
	"gemini-3.1-flash-lite-image",
	"google-generative-ai",
	"https://google.test/v1beta",
);
const antigravityModel = imageModel(
	"google-antigravity",
	"gemini-3-pro-image",
	"google-gemini-cli",
	"https://antigravity.test",
);

interface FetchCall {
	url: string;
	init?: RequestInit;
}

type GenerateImage = (
	request: { prompt: string; inputImages: ImageInput[] },
	options: { apiKey: string; fetch: FetchImpl },
) => Promise<unknown>;

function hostedUrl(call: FetchCall): string | undefined {
	const body = jsonBody(call) as { input?: Array<{ content?: Array<{ type?: string; image_url?: string }> }> };
	return body.input?.[0]?.content?.find(part => part.type === "input_image")?.image_url;
}

const clients: Array<{
	name: string;
	dataUrl?: boolean;
	route: string;
	generate: GenerateImage;
	assertPayload(call: FetchCall, input: ImageInput): Promise<void> | void;
}> = [
	{
		name: "hosted Responses",
		dataUrl: true,
		route: "/responses",
		generate: (request, options) =>
			generateHostedImage(hostedImageModel, request, { ...options, carrier: hostedCarrier }),
		assertPayload: (call, input) => expect(hostedUrl(call)).toBe(`${DATA_URL_PREFIX}${input.data}`),
	},
	{
		name: "OpenRouter JSON",
		dataUrl: true,
		route: "/images",
		generate: (request, options) => generateOpenRouterImage(openRouterModel, request, options),
		assertPayload: (call, input) => {
			const body = jsonBody(call) as { input_references?: unknown[] };
			expect(body.input_references?.[0]).toEqual({
				type: "image_url",
				image_url: { url: `${DATA_URL_PREFIX}${input.data}` },
			});
		},
	},
	{
		name: "OpenAI-compatible JSON edits",
		dataUrl: true,
		route: "/images/edits",
		generate: (request, options) => generateOpenAIImage(openAICompatibleModel, request, options),
		assertPayload: (call, input) => {
			const body = jsonBody(call) as { image?: unknown };
			expect(body.image).toEqual({ type: "image_url", url: `${DATA_URL_PREFIX}${input.data}` });
		},
	},
	{
		name: "OpenAI multipart edit",
		route: "/images/edits",
		generate: (request, options) => generateOpenAIImage(openAIMultipartModel, request, options),
		assertPayload: async (call, input) => {
			if (!(call.init?.body instanceof FormData)) throw new Error("Expected a multipart edit");
			const image = call.init.body.get("image");
			if (!(image instanceof File)) throw new Error("Expected multipart image file");
			expect(image.type).toBe(input.mimeType);
			expect(Buffer.from(await image.arrayBuffer())).toEqual(IMAGE_BYTES);
		},
	},
	{
		name: "Gemini inlineData",
		route: ":generateContent",
		generate: (request, options) => generateGoogleImage(geminiModel, request, options),
		assertPayload: (call, input) => {
			const body = jsonBody(call) as { contents?: Array<{ parts?: Array<{ inlineData?: ImageInput }> }> };
			expect(body.contents?.[0]?.parts?.[0]?.inlineData).toEqual(input);
		},
	},
	{
		name: "Antigravity inlineData",
		route: ":streamGenerateContent",
		// Antigravity image requests leave through the helper, never `options.fetch`; it stands in for the helper.
		generate: (request, options) => {
			const previous = setAntigravityFetchForTesting(options.fetch);
			return generateAntigravityImage(antigravityModel, request, { ...options, apiKey: ANTIGRAVITY_KEY }).finally(
				() => setAntigravityFetchForTesting(previous),
			);
		},
		assertPayload: (call, input) => {
			const body = jsonBody(call) as {
				request?: { contents?: Array<{ parts?: Array<{ inlineData?: ImageInput }> }> };
			};
			expect(body.request?.contents?.[0]?.parts?.[0]?.inlineData).toEqual(input);
		},
	},
];

function createFetch(calls: FetchCall[]): FetchImpl {
	return async (input, init) => {
		const url = String(input);
		calls.push({ url, init });
		if (url.includes("fetchAvailableModels")) return new Response("{}", { status: 404 });
		if (url.includes(":streamGenerateContent")) {
			return new Response('data: {"response":{"candidates":[]}}\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		}
		if (url.endsWith("/responses")) {
			return Response.json({ output: [] });
		}
		if (url.includes(":generateContent")) {
			return Response.json({ candidates: [] });
		}
		if (url.endsWith("/images/edits") || url.endsWith("/images")) {
			return Response.json({ data: [] });
		}
		return new Response("not found", { status: 404 });
	};
}

function jsonBody(call: FetchCall): unknown {
	return JSON.parse(String(call.init?.body));
}

const png = (data = PADDED_IMAGE_DATA, mimeType = "image/png"): ImageInput => ({ data, mimeType });
const fragment = png(undefined, "image/x#test");
const invalidInputs: Array<[string, ImageInput]> = [
	["empty data", png("")],
	["non-canonical base64 padding", png("YQ===")],
	["unsupported MIME type", png(undefined, "text/plain")],
	["malformed MIME syntax", png(undefined, "image/x?test")],
	["MIME subtype longer than 127 characters", png(undefined, `image/x${"a".repeat(127)}`)],
];
const validInputs: Array<[string, ImageInput]> = [
	["padded base64", png()],
	["unpadded base64", png(UNPADDED_IMAGE_DATA)],
];

function invoke(generate: GenerateImage, input: ImageInput, calls: FetchCall[]) {
	return generate({ prompt: "edit the image", inputImages: [input] }, { apiKey: API_KEY, fetch: createFetch(calls) });
}

for (const client of clients) {
	describe(`${client.name} input validation`, () => {
		it.each<[string, ImageInput]>([
			...invalidInputs,
			...(client.dataUrl ? [["a MIME fragment marker", fragment] as [string, ImageInput]] : []),
		])("rejects %s before any fetch", async (_name, input) => {
			const calls: FetchCall[] = [];
			await expect(invoke(client.generate, input, calls)).rejects.toBeInstanceOf(ValidationError);
			expect(calls).toHaveLength(0);
		});

		it.each<[string, ImageInput]>([
			...validInputs,
			...(client.dataUrl ? [] : [["a literal MIME '#'", fragment] as [string, ImageInput]]),
		])("sends %s in the expected wire shape", async (_name, input) => {
			const calls: FetchCall[] = [];
			await invoke(client.generate, input, calls);
			const call = calls.find(request => request.url.includes(client.route));
			if (!call) throw new Error(`Expected a request to ${client.route}`);
			await client.assertPayload(call, input);
		});
	});
}

it("delivers legal MIME punctuation and image bytes intact through hosted provider data URLs", async () => {
	const input = png(undefined, `image/x_test!$&-^_.+${"a".repeat(113)}`);
	const calls: FetchCall[] = [];
	await invoke(clients[0]!.generate, input, calls);
	const call = calls.find(request => request.url.endsWith("/responses"));
	const url = call && hostedUrl(call);
	if (!url) throw new Error("Expected the hosted input image data URL");
	const consumed = await fetch(new URL(url));
	expect(consumed.headers.get("content-type")).toBe(input.mimeType);
	expect(Buffer.from(await consumed.arrayBuffer())).toEqual(IMAGE_BYTES);
});

it("does not tag Antigravity image requests with the requestType that draws false 429 quota errors", async () => {
	const calls: FetchCall[] = [];
	const previous = setAntigravityFetchForTesting(createFetch(calls));
	await generateAntigravityImage(antigravityModel, { prompt: "draw a cat" }, { apiKey: ANTIGRAVITY_KEY }).finally(() =>
		setAntigravityFetchForTesting(previous),
	);
	const call = calls.find(item => item.url.includes(":streamGenerateContent"));
	if (!call) throw new Error("Expected the Antigravity image request");
	const body = jsonBody(call);
	expect(body !== null && typeof body === "object" && "requestType" in body).toBe(false);
});

it("sends the Antigravity image transport the same client identity as the stream transport", async () => {
	const saved = process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
	const generate = async () => {
		const calls: FetchCall[] = [];
		// Antigravity image requests leave through the helper, never `options.fetch`; this stands in for it.
		const previous = setAntigravityFetchForTesting(createFetch(calls));
		await generateAntigravityImage(antigravityModel, { prompt: "draw a cat" }, { apiKey: ANTIGRAVITY_KEY }).finally(
			() => setAntigravityFetchForTesting(previous),
		);
		const call = calls.find(item => item.url.includes(":streamGenerateContent"));
		if (!call) throw new Error("Expected the Antigravity image request");
		return {
			body: jsonBody(call) as { requestId?: string; userAgent?: string },
			headers: new Headers(call.init?.headers),
		};
	};
	try {
		// The default agy CLI: exactly the captured header set (the helper adds Accept-Encoding), bare envelope userAgent.
		delete process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
		const cli = await generate();
		expect(cli.body.userAgent).toBe("antigravity");
		expect(cli.headers.get("user-agent")).toBe(getAntigravityUserAgent());
		expect([...cli.headers.keys()].sort()).toEqual(["authorization", "content-type", "user-agent"]);

		// The hub names the same client in the body and on the wire, plus per-request
		// identity headers; `Headers` lowercases the names.
		process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = "hub";
		const hub = await generate();
		expect(hub.body.userAgent).toBe(getAntigravityUserAgent());
		expect(hub.headers.get("user-agent")).toBe(getAntigravityUserAgent());
		expect(hub.headers.get("x-cloudaicompanion-trace-id")).toMatch(/^[0-9a-f]{32}$/);
		expect(hub.headers.get("x-aicode-request-id")).toBe(String(hub.body.requestId));
	} finally {
		if (saved === undefined) delete process.env.PI_AI_ANTIGRAVITY_SUBCLIENT;
		else process.env.PI_AI_ANTIGRAVITY_SUBCLIENT = saved;
	}
});
