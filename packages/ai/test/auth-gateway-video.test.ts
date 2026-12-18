import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { decodeGatewayJobId, encodeGatewayJobId } from "@oh-my-pi/pi-ai/providers/video-server";
import { downloadVideo, pollVideo, submitVideo } from "@oh-my-pi/pi-ai/video";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, GW_TOKEN, startGateway, type UpstreamCall } from "./helpers/tai7";

const VIDEO_BYTES = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
const UPSTREAM_JOB = "https://openrouter.ai/api/v1/videos/job-upstream-123";

const videoModel = (id: string, api: Api = "openrouter-video", kind?: "video"): Model<Api> =>
	buildModel({
		id,
		name: id,
		api,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...(kind && { kind }),
	} satisfies ModelSpec<Api>);

function answer({ url, method }: UpstreamCall): Response {
	if (url.endsWith("/videos") && method === "POST") {
		return Response.json({ id: "job-upstream-123", polling_url: UPSTREAM_JOB, status: "pending" }, { status: 202 });
	}
	if (url === UPSTREAM_JOB) {
		return Response.json({
			id: "job-upstream-123",
			generation_id: "generation-456",
			polling_url: UPSTREAM_JOB,
			status: "completed",
			unsigned_urls: [`${UPSTREAM_JOB}/content?index=0`],
			usage: { cost: 0.4, is_byok: false },
		});
	}
	if (url.endsWith("/videos/job-upstream-123/content")) {
		return new Response(VIDEO_BYTES, {
			headers: { "Content-Type": "video/mp4", "Content-Length": String(VIDEO_BYTES.byteLength) },
		});
	}
	return Response.json({ error: { message: "unexpected upstream request" } }, { status: 500 });
}

const SUBMISSION = {
	prompt: "A lighthouse in a storm",
	duration: 8,
	resolution: "1080p",
	aspect_ratio: "16:9",
	frame_images: [
		{ type: "image_url", image_url: { url: "https://example.com/first.png" }, frame_type: "first_frame" },
	],
	generate_audio: true,
	seed: 42,
};

describe("auth-gateway asynchronous video generation", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
	});
	const boot = async () => {
		gw = await startGateway({
			keys: { openrouter: "openrouter-secret" },
			models: [
				videoModel("google/veo-3.1", "openrouter-video", "video"),
				videoModel("openrouter/auto", "openrouter"),
			],
			upstream: answer,
		});
		return gw;
	};
	/** Submits SUBMISSION and returns the stateless gateway job id. */
	async function submit(harness: Gateway): Promise<string> {
		const response = await harness.post("/v1/videos", { model: "openrouter/google/veo-3.1", ...SUBMISSION });
		expect(response.status).toBe(202);
		const { id } = (await response.json()) as { id: string };
		return id;
	}

	it("submits with the broker credential and returns a stateless gateway job id", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/videos", { model: "openrouter/google/veo-3.1", ...SUBMISSION });
		expect(response.status).toBe(202);
		const body = (await response.json()) as { id: string };
		expect(decodeGatewayJobId(body.id)).toEqual({
			provider: "openrouter",
			modelId: "google/veo-3.1",
			upstreamId: "job-upstream-123",
		});
		expect(body).toMatchObject({ status: "pending", polling_url: `${harness.url}/v1/videos/${body.id}` });
		expect(harness.calls).toMatchObject([
			{
				url: "https://openrouter.ai/api/v1/videos",
				method: "POST",
				auth: "Bearer openrouter-secret",
				json: { model: "google/veo-3.1", ...SUBMISSION },
			},
		]);
	});

	it("polls upstream, rewrites content URLs, and records reported completion cost", async () => {
		const harness = await boot();
		const observed: object[] = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		const id = await submit(harness);
		const response = await harness.get(`/v1/videos/${id}`, { "x-omp-app": "video-client" });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id,
			status: "completed",
			polling_url: `${harness.url}/v1/videos/${id}`,
			generation_id: "generation-456",
			unsigned_urls: [`${harness.url}/v1/videos/${id}/content`],
			usage: { cost: 0.4 },
		});
		expect(harness.calls.at(-1)).toMatchObject({
			url: UPSTREAM_JOB,
			method: "GET",
			auth: "Bearer openrouter-secret",
		});
		expect(observed).toMatchObject([{ provider: "openrouter", model: "google/veo-3.1", costUsd: 0.4 }]);
	});

	it("streams content bytes and the upstream media type", async () => {
		const harness = await boot();
		const response = await harness.get(`/v1/videos/${await submit(harness)}/content`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		expect(response.headers.get("content-length")).toBe(String(VIDEO_BYTES.byteLength));
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(VIDEO_BYTES);
		expect(harness.calls.at(-1)).toMatchObject({ url: `${UPSTREAM_JOB}/content`, auth: "Bearer openrouter-secret" });
	});

	it("preserves native proxy identity and private headers across real HTTP video submit, poll, and content", async () => {
		const calls: Array<{ path: string; method: string; headers: Headers; body?: unknown }> = [];
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				calls.push({
					path,
					method: req.method,
					headers: req.headers,
					...(req.method === "POST" ? { body: await req.json() } : {}),
				});
				if (path === "/bf/v1/videos" && req.method === "POST") {
					return Response.json({ id: "job-private-123", status: "pending" }, { status: 202 });
				}
				if (path === "/bf/v1/videos/job-private-123") {
					return Response.json({
						id: "job-private-123",
						status: "completed",
						polling_url: new URL("/bf/v1/videos/job-private-123", req.url).href,
						unsigned_urls: [new URL("/bf/v1/videos/job-private-123/content", req.url).href],
						usage: { cost: 0.4 },
					});
				}
				if (path === "/bf/v1/videos/job-private-123/content") {
					return new Response(VIDEO_BYTES, {
						headers: { "Content-Type": "video/mp4", "Content-Length": String(VIDEO_BYTES.byteLength) },
					});
				}
				return new Response("wrong video endpoint", { status: 404 });
			},
		});
		let headerResolutions = 0;
		const nativeModel: Model<Api> = {
			...videoModel("catalog-video", "openrouter-video", "video"),
			provider: "bifrost",
			requestModelId: "google/veo-3.1",
			baseUrl: `http://127.0.0.1:${upstream.port}/bf/v1/`,
			headers: { "x-stale-private": "do-not-replay" },
			resolveHeaders: async signal => {
				expect(signal).toBeInstanceOf(AbortSignal);
				headerResolutions++;
				return {
					"x-provider-private": "video-provider-secret",
					"x-model-private": `video-secret-${headerResolutions}`,
					authorization: "Bearer $$BEARERTOKEN_PPQJ60PFVFW3:L$$",
				};
			},
		};
		await using gateway = await startGateway({ keys: { bifrost: "bf-video-key" }, models: [nativeModel] });
		const { storage } = gateway;
		const observed: Parameters<AuthStorage["usage"]["observe"]>[0][] = [];
		const observe = vi.spyOn(storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		try {
			const consumer: Model<Api> = {
				...nativeModel,
				provider: "caller",
				id: "video-alias",
				requestModelId: "bifrost/catalog-video",
				baseUrl: `${gateway.url}/v1`,
				headers: {
					"x-omp-app": "bf-video-client",
					"x-client-private": "caller-only-secret",
					"x-opencode-session-id": "video-child",
					"x-opencode-parent-session-id": "video-parent",
					"x-opencode-project": "video-project",
					"x-session-affinity": "video-parent",
					"X-Session-Id": "video-parent",
				},
				resolveHeaders: undefined,
			};
			const options = { apiKey: GW_TOKEN };
			const submitted = await submitVideo(
				consumer,
				{ prompt: "A lighthouse in a storm", duration: 8, aspectRatio: "16:9", generateAudio: true },
				options,
			);
			expect(submitted.status).toBe("pending");
			expect(decodeGatewayJobId(submitted.id)).toEqual({
				provider: "bifrost",
				modelId: "catalog-video",
				upstreamId: "job-private-123",
			});
			expect(submitted.pollingUrl).toBe(`${gateway.url}/v1/videos/${submitted.id}`);
			const completed = await pollVideo(consumer, submitted.id, options);
			expect(completed).toMatchObject({
				id: submitted.id,
				status: "completed",
				pollingUrl: `${gateway.url}/v1/videos/${submitted.id}`,
				contentUrls: [`${gateway.url}/v1/videos/${submitted.id}/content`],
				usage: { cost: { total: 0.4 } },
			});
			const content = await downloadVideo(consumer, submitted.id, options);
			expect(content.contentType).toBe("video/mp4");
			expect(content.contentLength).toBe(VIDEO_BYTES.byteLength);
			expect(new Uint8Array(await new Response(content.body).arrayBuffer())).toEqual(VIDEO_BYTES);
			expect(calls.map(call => ({ path: call.path, method: call.method }))).toEqual([
				{ path: "/bf/v1/videos", method: "POST" },
				{ path: "/bf/v1/videos/job-private-123", method: "GET" },
				{ path: "/bf/v1/videos/job-private-123/content", method: "GET" },
			]);
			expect(calls[0]?.body).toEqual({
				model: "google/veo-3.1",
				prompt: "A lighthouse in a storm",
				duration: 8,
				aspect_ratio: "16:9",
				generate_audio: true,
			});
			for (const [index, call] of calls.entries()) {
				expect(call.headers.get("authorization")).toBe("Bearer bf-video-key");
				expect(call.headers.get("x-provider-private")).toBe("video-provider-secret");
				expect(call.headers.get("x-model-private")).toBe(`video-secret-${index + 1}`);
				expect(call.headers.get("x-stale-private")).toBeNull();
				expect(call.headers.get("x-client-private")).toBeNull();
				expect(call.headers.get("x-bf-session-id")).toBe("video-child");
				expect(call.headers.get("x-bf-lh-parent-session")).toBe("video-parent");
				expect(call.headers.get("x-bf-lh-project")).toBe("video-project");
				expect(call.headers.get("x-bf-lh-purpose")).toBe("main");
				expect(call.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
			}
			expect(new Set(calls.map(call => call.headers.get("x-request-id"))).size).toBe(3);
			expect(calls[2]?.headers.get("accept")).toBe("video/*");
			expect(headerResolutions).toBe(3);
			expect(observed).toHaveLength(1);
			expect(observed[0]).toMatchObject({
				provider: "bifrost",
				model: "catalog-video",
				costUsd: 0.4,
				client: { app: "bf-video-client" },
			});
		} finally {
			observe.mockRestore();
			upstream.stop(true);
		}
	});

	it("rejects garbage ids, unknown encoded models, and models on the wrong API before upstream dispatch", async () => {
		const harness = await boot();
		const garbage = await harness.get("/v1/videos/not-base64!");
		expect(garbage.status).toBe(400);
		expect(await garbage.json()).toMatchObject({ error: { code: 400, type: "invalid_request_error" } });
		const unknown = encodeGatewayJobId({ provider: "missing", modelId: "video", upstreamId: "job-1" });
		expect((await harness.get(`/v1/videos/${unknown}`)).status).toBe(404);
		const wrongApi = encodeGatewayJobId({ provider: "openrouter", modelId: "openrouter/auto", upstreamId: "job-1" });
		const response = await harness.get(`/v1/videos/${wrongApi}`);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { message: expect.stringContaining("does not support video") },
		});
		expect(harness.calls).toHaveLength(0);
	});
});
