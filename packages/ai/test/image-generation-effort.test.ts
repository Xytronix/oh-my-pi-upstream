import { describe, expect, test } from "bun:test";
import { setAntigravityFetchForTesting } from "@oh-my-pi/pi-catalog/wire/antigravity-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { generateAntigravityImage } from "../src/images/google-antigravity";
import { generateGoogleImage } from "../src/images/google-generative-ai";
import { generateOpenAIImage } from "../src/images/openai-images";
import type { FetchImpl } from "../src/types";

const IMAGE_DATA = Buffer.from("image bytes").toString("base64");

interface CapturedRequest {
	body: Record<string, unknown>;
	headers: Headers;
}

function capture(response: () => Response): { fetch: FetchImpl; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		requests.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
		return response();
	};
	return { fetch, requests };
}

function googleImageModel(
	cost: ModelSpec["cost"] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
): Model<"google-generative-ai"> {
	return buildModel({
		id: "gemini-3.1-flash-image",
		name: "Gemini 3.1 Flash Image",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://google.example/v1beta",
		kind: "image",
		reasoning: true,
		thinking: { mode: "google-level", efforts: [Effort.Minimal, Effort.High], defaultLevel: Effort.Minimal },
		input: ["text", "image"],
		cost,
		contextWindow: 65_536,
		maxTokens: 32_768,
	} satisfies ModelSpec<"google-generative-ai">);
}

function googleResponse(): Response {
	return Response.json({
		candidates: [{ content: { parts: [{ inlineData: { data: IMAGE_DATA, mimeType: "image/png" } }] } }],
	});
}

function openAIImageModel(provider: string, gateway?: "bifrost"): Model<"openai-images"> {
	return buildModel({
		id: "Opera/gemini-nano-banana-2.1",
		name: "Nano Banana 2.1",
		api: "openai-images",
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind: "image",
		...(gateway ? { gateway } : {}),
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: [Effort.Minimal, Effort.Medium, Effort.High],
			defaultLevel: Effort.Medium,
		},
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	} satisfies ModelSpec<"openai-images">);
}

function openAIResponse(): Response {
	return Response.json({ data: [{ b64_json: IMAGE_DATA }] });
}

describe("Gemini image thinking effort", () => {
	test("maps the effort onto generationConfig.thinkingConfig", async () => {
		const { fetch, requests } = capture(googleResponse);
		await generateGoogleImage(googleImageModel(), { prompt: "a fox", effort: Effort.High }, { apiKey: "key", fetch });
		expect(requests[0]?.body.generationConfig).toEqual({
			responseModalities: ["IMAGE"],
			thinkingConfig: { thinkingLevel: "HIGH" },
		});
	});

	test("omits thinkingConfig without an effort or for an effort outside the ladder", async () => {
		const { fetch, requests } = capture(googleResponse);
		await generateGoogleImage(googleImageModel(), { prompt: "a fox" }, { apiKey: "key", fetch });
		await generateGoogleImage(
			googleImageModel(),
			{ prompt: "a fox", effort: Effort.Medium },
			{ apiKey: "key", fetch },
		);
		for (const request of requests) {
			expect(request.body.generationConfig).not.toHaveProperty("thinkingConfig");
		}
	});

	async function imageUsage(usageMetadata: Record<string, number>) {
		const fetch: FetchImpl = async () =>
			Response.json({
				candidates: [{ content: { parts: [{ inlineData: { data: IMAGE_DATA, mimeType: "image/png" } }] } }],
				usageMetadata,
			});
		const model = googleImageModel({ input: 0.5, output: 30, cacheRead: 0, cacheWrite: 0 });
		const result = await generateGoogleImage(
			model,
			{ prompt: "a fox", effort: Effort.High },
			{ apiKey: "key", fetch },
		);
		return result.usage;
	}

	test("bills thinking tokens as output, as chat does", async () => {
		const usage = await imageUsage({
			promptTokenCount: 12,
			candidatesTokenCount: 1290,
			thoughtsTokenCount: 310,
			totalTokenCount: 1612,
		});
		expect(usage).toMatchObject({ input: 12, output: 1600, reasoningTokens: 310, totalTokens: 1612 });
		// The model's output rate prices the thoughts too.
		expect(usage.cost.output).toBeCloseTo((1600 * 30) / 1_000_000, 12);
	});

	test("derives the total from its parts only when Google omits totalTokenCount", async () => {
		const parts = { promptTokenCount: 12, candidatesTokenCount: 1290, thoughtsTokenCount: 310 };
		expect(await imageUsage(parts)).toMatchObject({ output: 1600, totalTokens: 1612 });
		expect(await imageUsage({ ...parts, totalTokenCount: 1650 })).toMatchObject({ totalTokens: 1650 });
	});
});

describe("OpenAI-compatible image thinking effort", () => {
	test("passes the effort through Bifrost as extra_params with the passthrough header", async () => {
		const { fetch, requests } = capture(openAIResponse);
		await generateOpenAIImage(
			openAIImageModel("bifrost"),
			{ prompt: "a fox", effort: Effort.Minimal },
			{ apiKey: "key", fetch },
		);
		expect(requests[0]?.body.extra_params).toEqual({ reasoning_effort: "minimal" });
		expect(requests[0]?.headers.get("x-bf-passthrough-extra-params")).toBe("true");
	});

	test("carries the effort on Bifrost JSON edits", async () => {
		const { fetch, requests } = capture(openAIResponse);
		await generateOpenAIImage(
			openAIImageModel("omp-gw", "bifrost"),
			{ prompt: "a fox", effort: Effort.High, inputImages: [{ data: IMAGE_DATA, mimeType: "image/png" }] },
			{ apiKey: "key", fetch },
		);
		expect(requests[0]?.body.extra_params).toEqual({ reasoning_effort: "high" });
		expect(requests[0]?.headers.get("x-bf-passthrough-extra-params")).toBe("true");
	});

	test("sends no effort fields without an effort, off the ladder, or outside Bifrost", async () => {
		const { fetch, requests } = capture(openAIResponse);
		await generateOpenAIImage(openAIImageModel("bifrost"), { prompt: "a fox" }, { apiKey: "key", fetch });
		await generateOpenAIImage(
			openAIImageModel("bifrost"),
			{ prompt: "a fox", effort: Effort.XHigh },
			{ apiKey: "key", fetch },
		);
		await generateOpenAIImage(
			openAIImageModel("gateway"),
			{ prompt: "a fox", effort: Effort.High },
			{ apiKey: "key", fetch },
		);
		expect(requests).toHaveLength(3);
		for (const request of requests) {
			expect(request.body).not.toHaveProperty("extra_params");
			expect(request.headers.has("x-bf-passthrough-extra-params")).toBe(false);
		}
	});
});

describe("Antigravity image usage", () => {
	function antigravityImageModel(): Model<"google-antigravity"> {
		return buildModel({
			id: "gemini-3.1-flash-image",
			name: "Gemini 3.1 Flash Image",
			api: "google-antigravity",
			provider: "google-antigravity",
			baseUrl: "https://antigravity.example",
			kind: "image",
			reasoning: true,
			thinking: { mode: "google-level", efforts: [Effort.Minimal, Effort.High], defaultLevel: Effort.Minimal },
			input: ["text", "image"],
			cost: { input: 0.5, output: 30, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 65_536,
			maxTokens: 32_768,
		} satisfies ModelSpec<"google-antigravity">);
	}

	function sseFetch(usageMetadata: Record<string, number>): FetchImpl {
		return async input => {
			const url = String(input);
			if (url.includes(":streamGenerateContent")) {
				const chunk = {
					response: {
						candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: IMAGE_DATA } }] } }],
						usageMetadata,
					},
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			// The model-roster probe failing falls back to the model id.
			return new Response("not found", { status: 404 });
		};
	}

	test("bills thinking tokens and derives a missing total over the SSE stream", async () => {
		const parts = { promptTokenCount: 12, candidatesTokenCount: 1290, thoughtsTokenCount: 310 };
		const credentials = JSON.stringify({ token: "tok", projectId: "proj" });
		// Antigravity image requests leave through the helper, never `options.fetch`; `sseFetch` stands in for it.
		const generate = (usageMetadata: Record<string, number>) => {
			const previous = setAntigravityFetchForTesting(sseFetch(usageMetadata));
			return generateAntigravityImage(antigravityImageModel(), { prompt: "a fox" }, { apiKey: credentials }).finally(
				() => setAntigravityFetchForTesting(previous),
			);
		};
		const withoutTotal = await generate(parts);
		expect(withoutTotal.usage).toMatchObject({ input: 12, output: 1600, reasoningTokens: 310, totalTokens: 1612 });
		expect(withoutTotal.usage.cost.output).toBeCloseTo((1600 * 30) / 1_000_000, 12);
		const withTotal = await generate({ ...parts, totalTokenCount: 1650 });
		expect(withTotal.usage.totalTokens).toBe(1650);
	});
});
