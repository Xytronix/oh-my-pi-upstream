import { describe, expect, it } from "bun:test";
import { NativeJudge } from "../src/judgment/native";
import { validateJudgmentRequest } from "../src/judgment/request";
import { TextJudge } from "../src/judgment/text";
import type { JudgmentRequest } from "../src/judgment/types";

const request = {
	state: "A harmless fixture",
	questions: { yes: { type: "noul", instructions: "Is this a fixture?" } },
} as const;
const payload = {
	model: "jev-1.13.0",
	answers: { yes: { type: "noul", noul: 0.9 } },
	usage: { input_tokens: 5, output_tokens: 1 },
};

describe("shared TypeSafe transport policy", () => {
	it("uses the current versioned model rather than a moving alias by default", () => {
		expect(new NativeJudge({ apiKey: "fixture" }).model).toBe("jev-1.13.0");
	});
	it("refuses redirects and reports native distribution provenance", async () => {
		let redirect: RequestInit["redirect"];
		const judge = new NativeJudge({
			apiKey: "fixture",
			fetch: async (_url, init) => {
				redirect = init?.redirect;
				return Response.json(payload);
			},
		});
		const result = await judge.judge(request);
		expect(redirect).toBe("error");
		expect(result.confidenceKind).toBe("distribution");
		expect(result.requestedModel).toBe("jev-1.13.0");
	});
	it("bounds retries across credential rotation, not independently for each key", async () => {
		let calls = 0;
		const judge = new NativeJudge({
			apiKey: ctx => (ctx.error === undefined ? "stale-fixture" : "fresh-fixture"),
			maxAttempts: 2,
			fetch: async () => {
				calls++;
				return new Response(null, { status: calls === 1 ? 401 : 429, headers: { "retry-after-ms": "0" } });
			},
		});
		await expect(judge.judge(request)).rejects.toThrow();
		expect(calls).toBe(2);
	});
	it("honors a single-attempt consumer without retry multiplication", async () => {
		let calls = 0;
		const judge = new NativeJudge({
			apiKey: "fixture",
			maxAttempts: 1,
			fetch: async () => {
				calls++;
				return new Response(null, { status: 503, headers: { "retry-after-ms": "0" } });
			},
		});
		await expect(judge.judge(request)).rejects.toThrow();
		expect(calls).toBe(1);
	});
	it("caps response bytes before parsing an untrusted envelope", async () => {
		const judge = new NativeJudge({
			apiKey: "fixture",
			maxResponseBytes: 64,
			fetch: async () => Response.json({ ...payload, extra: "x".repeat(100) }),
		});
		await expect(judge.judge(request)).rejects.toThrow(/response-too-large/);
	});
	it("does not reflect a remote error body into authentication diagnostics", async () => {
		const judge = new NativeJudge({
			apiKey: "fixture",
			fetch: async () => new Response("private-state-echo", { status: 422 }),
		});
		try {
			await judge.judge(request);
			throw new Error("expected rejection");
		} catch (error) {
			expect(String(error)).not.toContain("private-state-echo");
		}
	});
	it("marks text-derived one-hot answers categorical rather than native confidence", async () => {
		const judge = new TextJudge({
			api: "fixture",
			provider: "local",
			model: "fixture",
			complete: async () => ({ text: "yes" }),
		});
		const result = await judge.judge(request);
		expect(result.confidenceKind).toBe("categorical");
	});
});

it("preserves the HTTP failure when response cleanup rejects", async () => {
	const judge = new NativeJudge({
		apiKey: "fixture",
		maxAttempts: 1,
		fetch: async () =>
			new Response(
				new ReadableStream({
					cancel() {
						throw new Error("cleanup failed");
					},
				}),
				{ status: 401 },
			),
	});
	await expect(judge.judge(request)).rejects.toMatchObject({ status: 401 });
});

it("bounds a stalled credential resolver by the operation deadline", async () => {
	const started = performance.now();
	const judge = new NativeJudge({
		apiKey: () => Promise.withResolvers<string>().promise,
		timeoutMs: 20,
		fetch: async () => {
			throw new Error("unexpected network call");
		},
	});
	await expect(judge.judge(request)).rejects.toThrow();
	expect(performance.now() - started).toBeLessThan(500);
});

const imageRequest = {
	state: { photo: "fixture-image" },
	assets: { "fixture-image": { format: "png", data_base64: "aW1hZ2U=" } },
	questions: { locate: { type: "box", instructions: ["Find the target in `photo`", { target: "rectangle" }] } },
} as const;

describe("multimodal judgment boundaries", () => {
	it("keeps native asset Box and structured Score independent of separate-image capability", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
		const nativeRequest = {
			state: { photo: "snapshot", context: [null, { scene: "one rectangle" }] },
			assets: { snapshot: { format: "png", data_base64: png } },
			questions: {
				locate: { type: "box", instructions: ["Find the target", { image: "snapshot" }] },
				severity: { type: "score", instructions: null, criteria: [null, { label: "high" }] },
			},
		} as const;
		const answers = {
			locate: { type: "box", box: { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 }, confidence: 0.8 },
			severity: {
				type: "score",
				score: 0.75,
				probabilities: { "0": 0.25, "1": 0.75 },
				confidence: 0.6,
				legend: { "0": null, "1": { label: "high" } },
			},
		} as const;
		let forwarded: unknown;
		let headers = new Headers();
		const judge = new NativeJudge({
			api: "typesafe",
			provider: "native-proxy",
			model: "router/preview",
			expectedModel: "jev-preview",
			baseUrl: "https://native.example.test/root",
			apiKey: "selected-key",
			supportsImages: false,
			fetch: async (url, init) => {
				expect(String(url)).toBe("https://native.example.test/root/v1/systemone");
				forwarded = JSON.parse(String(init?.body));
				headers = new Headers(init?.headers);
				return Response.json({
					model: "jev-1.14.0",
					answers,
					usage: { input_tokens: 5, output_tokens: 2 },
				});
			},
		});
		const result = await judge.judge(nativeRequest, { headers: { "TypeSafe-Danger-Zone-Images": "true" } });
		expect(judge.supportsImages).not.toBe(true);
		expect(forwarded).toEqual({ ...nativeRequest, model: "router/preview" });
		expect(headers.get("authorization")).toBe("Bearer selected-key");
		expect(headers.get("typesafe-danger-zone-images")).toBe("true");
		expect(result).toMatchObject({
			api: "typesafe",
			provider: "native-proxy",
			requestedModel: "router/preview",
			model: "jev-1.14.0",
			confidenceKind: "native",
			answers,
		});
	});

	it("rejects empty native assets and noncanonical trailing bits without weakening reference validation", () => {
		for (const asset of [
			{ format: "png", data_base64: "AB==" },
			{ format: "jpeg", data_base64: "AAB=" },
			{ data: new Blob([], { type: "image/png" }) },
		]) {
			expect(() => validateJudgmentRequest({ ...imageRequest, assets: { "fixture-image": asset } })).toThrow();
		}
		for (const images of [null, {}, [{ type: "image", data: "AQ==", mimeType: "image/png", detail: null }]]) {
			expect(() => validateJudgmentRequest({ ...imageRequest, images })).toThrow();
		}
	});

	it.each([
		{ top: 0.5, bottom: 0.5, left: 0, right: 1 },
		{ top: 0, bottom: 1, left: 0.9, right: 0.1 },
		{ top: -0.1, bottom: 1, left: 0, right: 1 },
		{ top: 0, bottom: Number.NaN, left: 0, right: 1 },
	])("rejects invalid native Box geometry %#", async box => {
		const judge = new NativeJudge({
			apiKey: "fixture",
			model: "jev-preview",
			fetch: async () =>
				Response.json({
					model: "jev-1.14.0",
					answers: { locate: { type: "box", box, confidence: 0.9 } },
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
		});
		await expect(judge.judge(imageRequest)).rejects.toThrow(/invalid "box" answer/);
	});

	it("does not mistake an object key for an image reference", () => {
		expect(() =>
			validateJudgmentRequest({
				state: { "fixture-image": "not an image reference" },
				assets: imageRequest.assets,
				questions: request.questions,
			}),
		).toThrow(/every asset must be referenced/);
	});

	it("rejects unsupported image assets and Box without invoking a backend", async () => {
		let calls = 0;
		const text = new TextJudge({
			api: "fixture",
			provider: "local",
			model: "fixture",
			complete: async () => {
				calls++;
				return { text: "yes" };
			},
		});
		const decisions = new NativeJudge({
			api: "openai-decisions",
			apiKey: "fixture",
			fetch: async () => {
				calls++;
				return Response.json({});
			},
		});
		const unsupportedRequests: JudgmentRequest[] = [
			{ ...imageRequest, questions: request.questions },
			{ state: "text", questions: imageRequest.questions },
			imageRequest,
		];
		for (const unsupported of unsupportedRequests) {
			await expect(text.judge(unsupported)).rejects.toThrow();
			await expect(decisions.judge(unsupported)).rejects.toThrow();
		}
		expect(calls).toBe(0);
	});

	it("keeps each chunk's required images and opt-in without sending unrelated assets", async () => {
		const answers = { a: { type: "noul", noul: 0.8 }, b: { type: "noul", noul: 0.2 } } as const;
		const judge = new NativeJudge({
			apiKey: "fixture",
			provider: "compatible-native",
			model: "native-model",
			maxQuestions: 1,
			fetch: async (_url, init) => {
				const chunk = JSON.parse(String(init?.body)) as {
					state: string;
					questions: Record<string, unknown>;
					assets?: Record<string, unknown>;
				};
				const content = JSON.stringify({ state: chunk.state, questions: chunk.questions });
				const expected = ["shared-image", "a" in chunk.questions ? "only-a-image" : "only-b-image"];
				if (
					new Headers(init?.headers).get("typesafe-danger-zone-images") !== "true" ||
					expected.some(reference => !Object.hasOwn(chunk.assets ?? {}, reference)) ||
					Object.keys(chunk.assets ?? {}).some(reference => !content.includes(reference))
				)
					return new Response(null, { status: 422 });
				return Response.json({ model: "native-model", answers, usage: { input_tokens: 1, output_tokens: 1 } });
			},
		});
		const result = await judge.judge(
			{
				state: "shared-image",
				assets: {
					"shared-image": imageRequest.assets["fixture-image"],
					"only-a-image": imageRequest.assets["fixture-image"],
					"only-b-image": imageRequest.assets["fixture-image"],
				},
				questions: {
					a: { type: "noul", instructions: { question: "Compare with only-a-image" } },
					b: { type: "noul", instructions: ["Compare", "only-b-image"] },
				},
			},
			{ headers: { "TypeSafe-Danger-Zone-Images": "true" } },
		);
		expect(result.answers).toEqual(answers);
		expect(result.usage.input).toBe(2);
	});
});
