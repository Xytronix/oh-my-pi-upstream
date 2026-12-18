import { describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { generateImage } from "@oh-my-pi/pi-ai/images";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { toDataUrl } from "../src/images/shared";
import { factoryModel } from "./helpers/factory-droid";
import { GW_TOKEN, type GatewayOptions, startGateway } from "./helpers/tai7";

const IMAGE_DATA = Buffer.from("gateway-image").toString("base64");
const imageAnswer = (extra: object = {}) => Response.json({ data: [{ b64_json: IMAGE_DATA }], ...extra });
const unexpectedUpstream = () => {
	throw new Error("unexpected upstream call");
};

const imageModel = (provider: string, id: string, api: Api = "openai-images"): Model<Api> =>
	buildModel({
		id,
		name: `${provider}/${id}`,
		provider,
		api,
		kind: "image",
		baseUrl: `https://${provider}.example/v1`,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 4096,
	});

/** A gateway serving `model` with its provider's key seeded as `key-<provider>`. */
const imageGateway = (model: Model<Api>, upstream: GatewayOptions["upstream"], seed = true) =>
	startGateway({ models: [model], upstream, keys: seed ? { [model.provider]: `key-${model.provider}` } : {} });
/** The multipart form the gateway sent upstream. */
function formOf(init: RequestInit | undefined): FormData {
	if (!(init?.body instanceof FormData)) throw new Error("Expected multipart upstream body");
	return init.body;
}

describe("auth gateway images", () => {
	it("serves Factory Droid image models through the Factory Images route", async () => {
		await using gw = await imageGateway(factoryModel("gpt-image-2.5-flare"), () =>
			imageAnswer({ usage: { input_tokens: 3, output_tokens: 4 } }),
		);
		const response = await gw.post("/v1/images/generations", {
			model: "factory-droid/gpt-image-2.5-flare",
			prompt: "paint a lighthouse",
		});
		expect(response.status).toBe(200);
		expect(gw.calls.map(call => call.url)).toEqual(["https://api.factory.ai/api/llm/o/v1/images/generations"]);
	});

	it("translates OpenAI generations and returns the OpenAI image wire response", async () => {
		await using gw = await imageGateway(imageModel("openai", "gpt-image-test"), () =>
			imageAnswer({ created: 1, usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } }),
		);
		const response = await gw.post("/v1/images/generations", {
			model: "openai/gpt-image-test",
			prompt: "paint a lighthouse",
			n: 2,
			size: "1536x1024",
			response_format: "b64_json",
		});
		expect(response.status).toBe(200);
		expect(gw.calls).toMatchObject([
			{
				url: "https://openai.example/v1/images/generations",
				auth: "Bearer key-openai",
				json: { model: "gpt-image-test", prompt: "paint a lighthouse", n: 2, size: "1536x1024" },
			},
		]);
		expect(gw.calls[0].json).not.toHaveProperty("response_format");
		expect(await response.json()).toMatchObject({
			data: [{ b64_json: IMAGE_DATA }],
			usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
		});
	});

	it("accepts OpenAI multipart edits and forwards a multipart edit upstream", async () => {
		await using gw = await imageGateway(imageModel("openai", "gpt-image-edit"), () => imageAnswer());
		const form = new FormData();
		form.set("model", "gpt-image-edit");
		form.set("prompt", "replace the sky");
		form.set("size", "1024x1024");
		form.set("n", "1");
		form.set("image", new File([new TextEncoder().encode("source-image")], "source.png", { type: "image/png" }));
		const response = await fetch(`${gw.url}/v1/images/edits`, {
			method: "POST",
			headers: { Authorization: `Bearer ${GW_TOKEN}` },
			body: form,
		});
		expect(response.status).toBe(200);
		expect(gw.calls).toMatchObject([{ url: "https://openai.example/v1/images/edits", auth: "Bearer key-openai" }]);
		// fetch derives the multipart boundary itself.
		expect(gw.calls[0].headers.get("content-type")).toBeNull();
		const upstream = formOf(gw.calls[0].init);
		expect(upstream.get("prompt")).toBe("replace the sky");
		const image = upstream.get("image");
		if (!(image instanceof File)) throw new Error("Expected an upstream image file");
		expect(image.type).toBe("image/png");
	});

	it("translates OpenRouter fields and attributes observed usage to the caller", async () => {
		await using gw = await imageGateway(imageModel("openrouter", "router-image-test", "openrouter-images"), () =>
			Response.json({
				created: 1,
				data: [{ b64_json: IMAGE_DATA, media_type: "image/webp" }],
				usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14, cost: 0.42 },
			}),
		);
		const recorded: object[] = [];
		vi.spyOn(gw.storage.usage, "observe").mockImplementation(entry => recorded.push(entry));
		const body = {
			model: "router-image-test",
			prompt: "paint a forest",
			n: 1,
			aspect_ratio: "16:9",
			image_size: "1536x1024",
			response_format: "b64_json",
		};
		try {
			const response = await gw.post("/v1/images", body, {
				"x-omp-install-id": "image-client",
				"x-omp-hostname": "render-box",
				"x-omp-app": "image-suite",
			});
			expect(response.status).toBe(200);
			expect(gw.calls).toMatchObject([
				{ url: "https://openrouter.example/v1/images", auth: "Bearer key-openrouter", json: body },
			]);
			await response.json();
			expect(recorded).toMatchObject([
				{
					provider: "openrouter",
					model: "router-image-test",
					usage: { input: 5, output: 9, cacheRead: 0, cacheWrite: 0 },
					costUsd: 0.42,
					client: { installId: "image-client", hostname: "render-box", app: "image-suite" },
				},
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("serves the configured Bifrost image route through real HTTP with private per-request headers", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7x8AAAAASUVORK5CYII=";
		const calls: Array<{ path: string; headers: Headers; body: unknown }> = [];
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				calls.push({ path, headers: req.headers, body: await req.json() });
				if (path !== "/bf/v1/images/generations") return new Response("wrong image endpoint", { status: 404 });
				return Response.json({
					data: [{ b64_json: png }],
					usage: { prompt_tokens: 13, completion_tokens: 7, cost: 0.08 },
				});
			},
		});
		let headerResolutions = 0;
		const model: Model<Api> = {
			...imageModel("bifrost", "Opera/gpt-image-2.5-sunburst", "openai-images"),
			requestModelId: "Opera/gpt-image-2.5-sunburst",
			baseUrl: `http://127.0.0.1:${upstream.port}/bf/v1/`,
			headers: { "x-stale-private": "do-not-replay", authorization: "Bearer unselected-static-key" },
			resolveHeaders: async signal => {
				expect(signal).toBeInstanceOf(AbortSignal);
				headerResolutions++;
				return {
					"x-provider-private": "provider-secret",
					"x-model-private": `image-secret-${headerResolutions}`,
					authorization: "Bearer unselected-resolved-key",
				};
			},
		};
		try {
			await using gw = await startGateway({
				models: [model],
				keys: { bifrost: "key-bifrost" },
				listModels: () => [model],
			});
			const { url, storage } = gw;
			const catalog = await gw.get("/v1/models");
			expect(catalog.status).toBe(200);
			const catalogText = await catalog.text();
			expect(catalogText).toContain("bifrost/Opera/gpt-image-2.5-sunburst");
			for (const value of ["provider-secret", "image-secret", "do-not-replay", model.baseUrl]) {
				expect(catalogText).not.toContain(value);
			}
			expect(headerResolutions).toBe(0);

			const observed: Parameters<AuthStorage["usage"]["observe"]>[0][] = [];
			const observe = vi.spyOn(storage.usage, "observe").mockImplementation(entry => observed.push(entry));
			try {
				const response = await gw.post(
					"/v1/images/generations",
					{
						model: "bifrost/Opera/gpt-image-2.5-sunburst",
						prompt: "A lighthouse at dawn",
						n: 1,
						size: "1536x1024",
						response_format: "b64_json",
					},
					{ "x-omp-app": "bifrost-image-client", "x-client-private": "caller-only-secret" },
				);
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					data: [{ b64_json: png }],
					usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20, cost: 0.08 },
				});
				expect(response.headers.get("x-litellm-response-cost")).toBe("0.08");
				expect(response.headers.get("x-provider-private")).toBeNull();
				expect(response.headers.get("x-model-private")).toBeNull();
				const consumer: Model<Api> = {
					...imageModel("caller", "image-alias", "openai-images"),
					baseUrl: `${url}/v1`,
					requestModelId: "bifrost/Opera/gpt-image-2.5-sunburst",
					headers: { "x-omp-app": "bifrost-image-client" },
				};
				const result = await generateImage(
					consumer,
					{ prompt: "A lighthouse at dawn", count: 1, imageSize: "1536x1024" },
					{ apiKey: GW_TOKEN },
				);
				expect(result.images).toEqual([{ data: png, mimeType: "image/png" }]);
				expect(result.usage).toMatchObject({ input: 13, output: 7, totalTokens: 20, cost: { total: 0.08 } });
				expect(calls).toHaveLength(2);
				for (const [index, call] of calls.entries()) {
					expect(call.path).toBe("/bf/v1/images/generations");
					expect(call.body).toEqual({
						model: "Opera/gpt-image-2.5-sunburst",
						prompt: "A lighthouse at dawn",
						n: 1,
						size: "1536x1024",
					});
					expect(call.headers.get("authorization")).toBe("Bearer key-bifrost");
					expect(call.headers.get("x-provider-private")).toBe("provider-secret");
					expect(call.headers.get("x-model-private")).toBe(`image-secret-${index + 1}`);
					expect(call.headers.get("x-stale-private")).toBeNull();
					expect(call.headers.get("x-client-private")).toBeNull();
				}
				expect(headerResolutions).toBe(2);
				expect(observed).toHaveLength(2);
				expect(observed).toEqual([
					expect.objectContaining({
						provider: "bifrost",
						model: "Opera/gpt-image-2.5-sunburst",
						costUsd: 0.08,
						client: expect.objectContaining({ app: "bifrost-image-client" }),
					}),
					expect.objectContaining({
						provider: "bifrost",
						model: "Opera/gpt-image-2.5-sunburst",
						costUsd: 0.08,
						client: expect.objectContaining({ app: "bifrost-image-client" }),
					}),
				]);
			} finally {
				observe.mockRestore();
			}
		} finally {
			upstream.stop(true);
		}
	});

	it("rejects configured image models without an implemented image API", async () => {
		const model = imageModel("bifrost", "not-an-image-wire", "openai-completions");
		await using gw = await imageGateway(model, unexpectedUpstream);
		const response = await gw.post("/v1/images/generations", { model: "bifrost/not-an-image-wire", prompt: "paint" });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				type: "invalid_request_error",
				message: expect.stringContaining("does not support image generation"),
			},
		});
		expect(gw.calls).toHaveLength(0);
	});

	it.each([false, true])(
		"rejects invalid input images before resolving provider credentials (seeded: %p)",
		async seed => {
			await using gw = await imageGateway(imageModel("openai", "gpt-image-test"), unexpectedUpstream, seed);
			const credentialResolution = vi.spyOn(gw.storage.keys, "getWithCredential");
			try {
				for (const url of ["data:image/png;base64,Y", `data:image/x#test;base64,${IMAGE_DATA}`]) {
					const response = await gw.post("/v1/images/generations", {
						model: "gpt-image-test",
						prompt: "paint",
						input_references: [{ url }],
					});
					expect(response.status).toBe(400);
					expect(await response.json()).toMatchObject({ error: { code: 400, type: "invalid_request_error" } });
				}
				expect(credentialResolution).not.toHaveBeenCalled();
				expect(gw.calls).toHaveLength(0);
			} finally {
				credentialResolution.mockRestore();
			}
		},
	);

	it.each(["legacy", "OpenAI"])("preserves image bytes and MIME punctuation in %s JSON edits", async format => {
		const mimeType = "image/x!$&^_.+-test";
		const inlineImage = toDataUrl({ data: IMAGE_DATA, mimeType });
		await using gw = await imageGateway(imageModel("openai", "gpt-image-mime-test"), () => imageAnswer());
		const response = await gw.post(format === "legacy" ? "/v1/images/generations" : "/v1/images/edits", {
			model: "gpt-image-mime-test",
			prompt: "paint",
			...(format === "legacy"
				? { input_references: [{ type: "image_url", url: inlineImage }] }
				: { images: [{ image_url: inlineImage }] }),
		});
		expect(response.status).toBe(200);
		expect(gw.calls).toHaveLength(1);
		const image = formOf(gw.calls[0].init).get("image");
		if (!(image instanceof File)) throw new Error("Expected upstream image file");
		expect(image.type).toBe(mimeType);
		expect(new Uint8Array(await image.arrayBuffer())).toEqual(Buffer.from(IMAGE_DATA, "base64"));
	});

	it("rejects URL responses before dispatch and reports unknown models", async () => {
		await using gw = await imageGateway(imageModel("openai", "gpt-image-test"), unexpectedUpstream);
		const unsupported = await gw.post("/v1/images/generations", {
			model: "gpt-image-test",
			prompt: "paint",
			response_format: "url",
		});
		expect(unsupported.status).toBe(400);
		expect(await unsupported.json()).toMatchObject({ error: { code: 400, type: "invalid_request_error" } });

		const missing = await gw.post("/v1/images/generations", { model: "missing-image-model", prompt: "paint" });
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({
			error: { code: 404, type: "invalid_request_error", message: "Unknown model: missing-image-model" },
		});
		expect(gw.calls).toHaveLength(0);
	});

	it("downloads URL image responses into canonical inline bytes", async () => {
		const bytes = new TextEncoder().encode("downloaded-image");
		const fetchStub: FetchImpl = async input =>
			input.toString() === "https://cdn.example/result.webp"
				? new Response(bytes, { headers: { "content-type": "image/webp" } })
				: Response.json({ data: [{ url: "https://cdn.example/result.webp" }] });
		const result = await generateImage(
			imageModel("openai", "url-image-test"),
			{ prompt: "paint" },
			{ apiKey: "test-key", fetch: fetchStub },
		);
		expect(result.images).toEqual([{ data: bytes.toBase64(), mimeType: "image/webp" }]);
	});

	it("keeps an upstream-reported zero cost and prices unreported usage from model rates", async () => {
		const model = imageModel("openrouter", "cost-precedence-image", "openrouter-images");
		const generate = (usage: Record<string, number>) =>
			generateImage(
				model,
				{ prompt: "paint" },
				{
					apiKey: "test-key",
					fetch: async () => Response.json({ data: [{ b64_json: IMAGE_DATA }], usage }),
				},
			);
		const reportedZero = await generate({ prompt_tokens: 1_000_000, completion_tokens: 500_000, cost: 0 });
		expect(reportedZero.usage.cost.total).toBe(0);
		const unreported = await generate({ prompt_tokens: 1_000_000, completion_tokens: 500_000 });
		// $1/M input + $2/M output.
		expect(unreported.usage.cost.total).toBeCloseTo(2, 12);
	});
});
