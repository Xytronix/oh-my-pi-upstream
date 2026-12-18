import { afterEach, beforeEach, expect, test } from "bun:test";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const ANTIGRAVITY_DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const ANTIGRAVITY_SANDBOX_ENDPOINT = "https://daily-cloudcode-pa.sandbox.googleapis.com";
const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const context: Context = {
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "Describe this image." },
				{ type: "image", data: PNG_DATA, mimeType: "image/png" },
			],
			timestamp: 1,
		},
	],
};
const antigravityModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (Antigravity)",
	api: "google-gemini-cli",
	provider: "google-antigravity",
	baseUrl: ANTIGRAVITY_DAILY_ENDPOINT,
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

// This file exercises endpoint failover; pinning the client version keeps the
// manifest lookup off the injected fetch, which only models CCA endpoints.
const savedAntigravityVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;
beforeEach(() => {
	process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
});

afterEach(() => {
	if (savedAntigravityVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
	else process.env.PI_AI_ANTIGRAVITY_VERSION = savedAntigravityVersion;
});

function endpointFromInput(input: Parameters<FetchImpl>[0]): string {
	const url = input instanceof Request ? input.url : input.toString();
	return url.startsWith(ANTIGRAVITY_SANDBOX_ENDPOINT) ? ANTIGRAVITY_SANDBOX_ENDPOINT : ANTIGRAVITY_DAILY_ENDPOINT;
}

function responseWithUrl(response: Response, endpoint: string): Response {
	Object.defineProperty(response, "url", { value: `${endpoint}/v1internal:streamGenerateContent?alt=sse` });
	return response;
}

test("Antigravity Flash fails over when headers arrive without a first SSE event", async () => {
	const requestedEndpoints: string[] = [];
	let dailyBodyCancelled = false;
	const dailyBodyReadStarted = Promise.withResolvers<void>();
	const dailyBodyStall = Promise.withResolvers<void>();

	const fetchMock: FetchImpl = async input => {
		const endpoint = endpointFromInput(input);
		requestedEndpoints.push(endpoint);
		if (endpoint === ANTIGRAVITY_SANDBOX_ENDPOINT) {
			const body = `data: ${JSON.stringify({
				response: {
					candidates: [{ content: { parts: [{ text: "Recovered after stall." }] }, finishReason: "STOP" }],
				},
			})}\n\n`;
			return responseWithUrl(
				new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
				endpoint,
			);
		}

		return responseWithUrl(
			new Response(
				new ReadableStream({
					pull() {
						dailyBodyReadStarted.resolve();
						return dailyBodyStall.promise;
					},
					cancel() {
						dailyBodyStall.resolve();
						dailyBodyCancelled = true;
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			),
			endpoint,
		);
	};

	const stream = streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "auto",
		fetch: fetchMock,
		streamFirstEventTimeoutMs: 5,
	});
	const resultPromise = stream.result();
	await dailyBodyReadStarted.promise;
	const result = await resultPromise;

	expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT, ANTIGRAVITY_SANDBOX_ENDPOINT]);
	expect(dailyBodyCancelled).toBe(true);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "text", text: "Recovered after stall." }]);
});

test("multimodal Flash reports the first-event timeout and cancels its silent SSE body", async () => {
	type CapturedBody = {
		request?: { contents?: Array<{ parts?: Array<Record<string, unknown>> }> };
	};
	let capturedBody: CapturedBody | undefined;
	let bodyCancelled = false;
	const bodyReadStarted = Promise.withResolvers<void>();

	const fetchMock: FetchImpl = async (_input, init) => {
		capturedBody = JSON.parse(String(init?.body)) as CapturedBody;
		return new Response(
			new ReadableStream({
				pull() {
					bodyReadStarted.resolve();
					return new Promise<void>(() => {});
				},
				cancel() {
					bodyCancelled = true;
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	};

	const stream = streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "production",
		streamFirstEventTimeoutMs: 5,
		fetch: fetchMock,
	});
	const resultPromise = stream.result();
	await bodyReadStarted.promise;

	const imageParts = capturedBody?.request?.contents?.[0]?.parts?.filter(part => "inlineData" in part) ?? [];
	expect(imageParts).toEqual([{ inlineData: { mimeType: "image/png", data: PNG_DATA } }]);
	const result = await resultPromise;

	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe("Cloud Code Assist stream timed out while waiting for the first event");
	expect(bodyCancelled).toBe(true);
});

test("Antigravity fails over after a pre-header timeout instead of reporting caller cancellation", async () => {
	const requestedEndpoints: string[] = [];
	const firstFetchStarted = Promise.withResolvers<void>();
	const fetchMock: FetchImpl = async (input, init) => {
		const endpoint = endpointFromInput(input);
		requestedEndpoints.push(endpoint);
		if (endpoint === ANTIGRAVITY_SANDBOX_ENDPOINT) {
			return responseWithUrl(
				new Response(
					`data: ${JSON.stringify({
						response: {
							candidates: [
								{ content: { parts: [{ text: "Recovered before headers." }] }, finishReason: "STOP" },
							],
						},
					})}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				),
				endpoint,
			);
		}
		const signal = init?.signal;
		if (!signal) throw new Error("Timeout scenario requires a transport signal");
		firstFetchStarted.resolve();
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	};
	const resultPromise = streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "auto",
		streamFirstEventTimeoutMs: 10,
		fetch: fetchMock,
	}).result();
	await firstFetchStarted.promise;
	const result = await resultPromise;
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "text", text: "Recovered before headers." }]);
	expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT, ANTIGRAVITY_SANDBOX_ENDPOINT]);
});

test("a pre-header deadline does not cancel the backoff before a successful transport retry", async () => {
	let attempt = 0;
	const fetchMock: FetchImpl = async input => {
		if (attempt++ === 0) return new Response("Temporary service failure", { status: 503 });
		return responseWithUrl(
			new Response(
				`data: ${JSON.stringify({
					response: {
						candidates: [{ content: { parts: [{ text: "Recovered after retry." }] }, finishReason: "STOP" }],
					},
				})}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			),
			endpointFromInput(input),
		);
	};
	const result = await streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "production",
		streamFirstEventTimeoutMs: 20,
		fetch: fetchMock,
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "text", text: "Recovered after retry." }]);
});

test("caller cancellation before headers never selects another endpoint", async () => {
	const controller = new AbortController();
	const firstFetchStarted = Promise.withResolvers<void>();
	const requestedEndpoints: string[] = [];
	const fetchMock: FetchImpl = async (input, init) => {
		requestedEndpoints.push(endpointFromInput(input));
		const signal = init?.signal;
		if (!signal) throw new Error("Cancellation scenario requires a transport signal");
		firstFetchStarted.resolve();
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	};
	const resultPromise = streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "auto",
		streamFirstEventTimeoutMs: 1000,
		signal: controller.signal,
		fetch: fetchMock,
	}).result();
	await firstFetchStarted.promise;
	controller.abort();
	const result = await resultPromise;
	expect(result.stopReason).toBe("aborted");
	expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT]);
});

// Native HTTP body aborts need Bun's platform clock, not fake timers.
// The outer timers only bound cancellation and cleanup if a deadline regresses.

function incompleteErrorResponse(status: number): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"error":"incomplete'));
			},
		}),
		{ status, headers: { "content-type": "application/json" } },
	);
}

test("retryable HTTP error headers do not disable the incomplete-body deadline", async () => {
	const controller = new AbortController();
	let receivedErrorHeaders = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch: () => incompleteErrorResponse(503),
	});
	const outerTimeout = setTimeout(() => controller.abort(), 2000);
	try {
		const result = await streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "production",
			streamFirstEventTimeoutMs: 50,
			signal: controller.signal,
			fetch: async (_input, init) => {
				const response = await fetch(server.url, init);
				receivedErrorHeaders = response.status === 503;
				return response;
			},
		}).result();
		expect(receivedErrorHeaders).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(controller.signal.aborted).toBe(false);
	} finally {
		clearTimeout(outerTimeout);
		controller.abort();
		await server.stop(true);
	}
});

test("an incomplete nonretry error body times out before Antigravity endpoint failover", async () => {
	const controller = new AbortController();
	const requestedEndpoints: string[] = [];
	let receivedDailyErrorHeaders = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch: request => {
			if (new URL(request.url).pathname === "/daily") return incompleteErrorResponse(400);
			return new Response(
				`data: ${JSON.stringify({
					response: {
						candidates: [
							{ content: { parts: [{ text: "Recovered after error-body timeout." }] }, finishReason: "STOP" },
						],
					},
				})}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	const outerTimeout = setTimeout(() => controller.abort(), 2000);
	try {
		const result = await streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			streamFirstEventTimeoutMs: 50,
			signal: controller.signal,
			fetch: async (input, init) => {
				const endpoint = endpointFromInput(input);
				requestedEndpoints.push(endpoint);
				const response = await fetch(
					new URL(endpoint === ANTIGRAVITY_DAILY_ENDPOINT ? "/daily" : "/sandbox", server.url),
					init,
				);
				if (endpoint === ANTIGRAVITY_DAILY_ENDPOINT) receivedDailyErrorHeaders = response.status === 400;
				return response;
			},
		}).result();
		expect(receivedDailyErrorHeaders).toBe(true);
		expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT, ANTIGRAVITY_SANDBOX_ENDPOINT]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Recovered after error-body timeout." }]);
	} finally {
		clearTimeout(outerTimeout);
		controller.abort();
		await server.stop(true);
	}
});

test("caller cancellation of a pending error body never selects another endpoint", async () => {
	const controller = new AbortController();
	const receivedErrorHeaders = Promise.withResolvers<void>();
	const requestedEndpoints: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch: () => incompleteErrorResponse(400),
	});
	const outerTimeout = setTimeout(() => controller.abort(), 2000);
	try {
		const resultPromise = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			streamFirstEventTimeoutMs: 1000,
			signal: controller.signal,
			fetch: async (input, init) => {
				requestedEndpoints.push(endpointFromInput(input));
				const response = await fetch(server.url, init);
				receivedErrorHeaders.resolve();
				return response;
			},
		}).result();
		await Promise.race([
			receivedErrorHeaders.promise,
			resultPromise.then(() => {
				throw new Error("Error headers did not arrive before caller cancellation");
			}),
		]);
		// Let the response reach text() before cancelling its still-incomplete body.
		const bodyReadTurn = Promise.withResolvers<void>();
		setImmediate(bodyReadTurn.resolve);
		await bodyReadTurn.promise;
		controller.abort();
		const result = await resultPromise;
		expect(result.stopReason).toBe("aborted");
		expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT]);
	} finally {
		clearTimeout(outerTimeout);
		controller.abort();
		await server.stop(true);
	}
});
