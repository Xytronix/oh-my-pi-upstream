import { afterEach, describe, expect, it, vi } from "bun:test";
import { type ImageContent, type JudgmentRequest, NativeJudge } from "@oh-my-pi/pi-ai";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { buildGatewayApiKeyResolver } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { readRequestBody } from "@oh-my-pi/pi-ai/providers/systemone-server";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, GW_TOKEN, startGateway, type UpstreamCall } from "./helpers/tai7";

const REQUEST = {
	state: "Help! My payouts have been failing for 3 days.",
	questions: { urgent: { type: "noul", instructions: { question: "Does this convey urgency?", scope: "billing" } } },
};
const UPSTREAM_ANSWER = {
	model: "jev-1.13.0",
	answers: { urgent: { type: "noul", noul: 0.92 } },
	usage: { input_tokens: 300, output_tokens: 20 },
};
const OPENAI_ANSWER = {
	model: "gpt-6-luna",
	answers: [{ type: "predicate", name: "urgent", probability: 0.92 }],
	usage: { input_tokens: 300, output_tokens: 20 },
};
const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
/** 320x320 grayscale PNG: inside Jev's 280–1568 px per-side bounds, unlike the 1x1 `PNG_DATA`. */
const JEV_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAUAAAAFACAAAAADo+/p2AAAAeklEQVR42u3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMA3kU8AAamZiz8AAAAASUVORK5CYII=";
const PNG_IMAGE = { type: "image", data: PNG_DATA, mimeType: "image/png" };

const JEV = getBundledModel("typesafe", "jev-latest");
const OPENROUTER_JEV = getBundledModel("openrouter", "~typesafe/jev-latest");
if (!JEV || !OPENROUTER_JEV) throw new Error("expected bundled Jev models");

const openaiDecisionModel = (id: string, input: ("text" | "image")[]) =>
	buildModel({
		id,
		name: id,
		api: "openai-decisions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		requestModelId: "gpt-6-luna",
		reasoning: false,
		input,
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 0,
	} as ModelSpec<"openai-decisions">);
// Self-hosted OpenJEV: the catalog caps its `questions` map at 16.
const OPENJEV = buildModel({
	id: "openjev-4b",
	name: "openjev-4b",
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "http://localhost:8000",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_000,
	maxTokens: 0,
});
const MODELS = [
	JEV,
	OPENROUTER_JEV,
	OPENJEV,
	createMockModel({ provider: "openrouter", id: "chat-only" }),
	openaiDecisionModel("openai-vision", ["text", "image"]),
	openaiDecisionModel("openai-text-only", ["text"]),
	// A registered (models.yml) row: its configured headers live only behind `resolveHeaders`.
	{
		...openaiDecisionModel("openai-configured", ["text"]),
		resolveHeaders: async () => ({ "X-Configured-Route": "judges" }),
	},
];

const bodyOf = (call: UpstreamCall | undefined) => JSON.parse(String(call?.init?.body));
const questionIds = (call: UpstreamCall) => Object.keys(bodyOf(call).questions);
const splitAnswer = (call: UpstreamCall) =>
	Response.json({
		model: "openjev-4b",
		answers: Object.fromEntries(questionIds(call).map(id => [id, { type: "noul", noul: 0.5 }])),
		usage: { input_tokens: 10, output_tokens: 1 },
	});
const manyQuestions = (count: number) =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => [`q${i}`, { type: "noul", instructions: `Question ${i}?` }]),
	);

describe("auth-gateway POST /v1/systemone", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
	});
	const boot = async (respond: (call: UpstreamCall) => Response = () => Response.json(UPSTREAM_ANSWER)) => {
		gw = await startGateway({
			keys: { typesafe: "ts-secret", openai: "openai-secret", openrouter: "or-secret" },
			models: MODELS,
			upstream: respond,
		});
		return gw;
	};
	const recordUsage = (harness: Gateway) => {
		const recorded: Array<{
			provider: string;
			model: string;
			costUsd?: number;
			usage: object;
			client?: { app?: string };
		}> = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => {
			recorded.push(entry);
		});
		return recorded;
	};

	it("forwards the judgment with the broker credential and re-encodes TypeSafe's answer", async () => {
		const harness = await boot();
		const recorded = recordUsage(harness);
		const response = await harness.post(
			"/v1/systemone",
			{ model: "typesafe/jev-latest", ...REQUEST },
			{
				"x-omp-app": "robomp",
				"TypeSafe-Danger-Zone-Images": "true",
				"TypeSafe-Danger-Zone-Long-Context": "true",
				"x-private-client": "must-not-reach-upstream",
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_ANSWER);
		// The real key, the model's base URL, verbatim structured instructions, and the catalog id.
		expect(harness.calls).toMatchObject([{ url: "https://api.typesafe.ai/v1/systemone", auth: "Bearer ts-secret" }]);
		// Opt-in TypeSafe headers pass through; client identity and private headers stay at the gateway.
		const headers = harness.calls[0].headers;
		expect(headers.get("typesafe-danger-zone-images")).toBe("true");
		expect(headers.get("typesafe-danger-zone-long-context")).toBe("true");
		expect(headers.get("x-omp-app")).toBeNull();
		expect(headers.get("x-private-client")).toBeNull();
		expect(bodyOf(harness.calls[0])).toEqual({ ...REQUEST, model: "jev-latest" });
		// Priced from the catalog (jev bills input only) for the header and the ledger.
		const cost = Number(response.headers.get("x-litellm-response-cost"));
		expect(cost).toBeGreaterThan(0);
		expect(recorded).toMatchObject([
			{ provider: "typesafe", model: "jev-latest", costUsd: cost, client: { app: "robomp" } },
		]);
	});

	it.each([0, 0.25])("preserves reported billing %s instead of the catalog estimate", async cost => {
		const harness = await boot(() =>
			Response.json({
				...UPSTREAM_ANSWER,
				usage: { ...UPSTREAM_ANSWER.usage, cost },
			}),
		);
		const response = await harness.post("/v1/systemone", { model: "jev-latest", ...REQUEST });
		const body = (await response.json()) as { usage: { cost: number } };
		expect(body.usage.cost).toBe(cost);
		expect(Number(response.headers.get("x-litellm-response-cost"))).toBe(cost);
	});

	it("round-trips referenced image assets through NativeJudge and the gateway", async () => {
		const harness = await boot();
		const recorded = recordUsage(harness);
		const reference = "__proto__";
		const state = {
			ticket: "payouts",
			context: { customer: "My payout has been delayed.", attachment: { asset_ref: reference } },
			history: [{ evidence: { image: reference } }],
		};
		const questions = {
			urgent: {
				type: "noul",
				instructions: { question: "Does this convey urgency?", asset_ref: reference },
				criteria: { true: `The referenced ${reference} image is urgent.`, false: "It is not urgent." },
			},
		};
		const imageAssets: Record<string, ImageContent> = {
			[reference]: { type: "image", data: JEV_PNG, mimeType: "image/png" },
		};
		let gatewayResponse: { headers: { get(name: string): string | null }; json(): Promise<unknown> } | undefined;
		let clientHeaders: Headers | undefined;
		const client = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			expectedModel: "jev-latest",
			baseUrl: harness.url,
			apiKey: GW_TOKEN,
			supportsImages: true,
			fetch: async (input, init) => {
				clientHeaders = new Headers(init?.headers);
				const response = await fetch(input, init);
				gatewayResponse = response.clone();
				return response;
			},
		});
		const result = await client.judge({ state, questions } as unknown as JudgmentRequest, { imageAssets });

		expect(result.answers).toEqual({ urgent: { type: "noul", noul: 0.92 } });
		expect(result.usage).toMatchObject({ input: 300, output: 20 });
		expect(clientHeaders?.get("TypeSafe-Danger-Zone-Images")).toBe("true");
		if (!gatewayResponse) throw new Error("NativeJudge did not reach the auth gateway");
		expect(await gatewayResponse.json()).toEqual(UPSTREAM_ANSWER);
		const cost = Number(gatewayResponse.headers.get("x-litellm-response-cost"));
		expect(cost).toBeGreaterThan(0);
		expect(recorded).toMatchObject([{ provider: "typesafe", model: "jev-latest", costUsd: cost }]);

		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0]).toMatchObject({ url: "https://api.typesafe.ai/v1/systemone", auth: "Bearer ts-secret" });
		expect(harness.calls[0].headers.get("TypeSafe-Danger-Zone-Images")).toBe("true");
		expect(bodyOf(harness.calls[0])).toEqual({
			model: "jev-latest",
			state,
			questions,
			assets: { [reference]: { type: "image", format: "png", data_base64: JEV_PNG } },
		});
	});

	it("splits overlapping canonical and separate asset names into gateway-accepted disjoint requests", async () => {
		const harness = await boot(call => {
			const body = bodyOf(call) as { questions: Record<string, unknown> };
			return Response.json({
				...UPSTREAM_ANSWER,
				answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.92 }])),
			});
		});
		const client = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			expectedModel: "jev-latest",
			baseUrl: harness.url,
			apiKey: GW_TOKEN,
			supportsImages: true,
			maxQuestions: 1,
		});
		const result = await client.judge(
			{
				state: "Inspect the requested image.",
				questions: {
					overview: { type: "noul", instructions: { image: "photo" } },
					detail: { type: "noul", instructions: { image: "photo-detail" } },
				},
				// Legacy assets retain their own validation, including this 1x1 image.
				assets: { photo: { format: "png", data_base64: PNG_DATA } },
			},
			{ imageAssets: { "photo-detail": { type: "image", data: JEV_PNG, mimeType: "image/png" } } },
		);

		expect(result.answers).toEqual({
			overview: { type: "noul", noul: 0.92 },
			detail: { type: "noul", noul: 0.92 },
		});
		expect(harness.calls).toHaveLength(2);
		const byQuestion = Object.fromEntries(
			harness.calls.map(call => {
				const body = bodyOf(call) as {
					questions: Record<string, unknown>;
					assets: Record<string, unknown>;
				};
				return [Object.keys(body.questions)[0], Object.keys(body.assets)];
			}),
		);
		expect(byQuestion).toEqual({ overview: ["photo"], detail: ["photo-detail"] });
	});

	const asset = (data_base64: string, extra: object = {}) => ({
		assets: { attachment: { format: "png", data_base64, ...extra } },
	});
	it.each([
		{
			name: "malformed inline assets",
			key: "typesafe",
			bodies: [
				{ ...REQUEST, ...asset("AQ=I") },
				{ ...REQUEST, assets: { attachment: { format: "gif", data_base64: PNG_DATA } } },
				{ ...REQUEST, ...asset(PNG_DATA, { part: "multipart-only" }) },
				{ ...REQUEST, assets: [{ format: "png", data_base64: PNG_DATA }] },
			],
		},
		{
			name: "an unreferenced inline asset",
			key: "typesafe",
			bodies: [{ ...REQUEST, ...asset(JEV_PNG) }],
			message: "referenced",
		},
		{
			name: "image attachments above Jev's per-image cap",
			key: "typesafe",
			bodies: [
				{
					state: { evidence: "attachment" },
					questions: REQUEST.questions,
					images: [
						{ type: "image", data: Buffer.alloc(16 * 1024 * 1024 + 1).toString("base64"), mimeType: "image/png" },
					],
				},
			],
			message: "images[0] is 16777217 bytes",
		},
		{
			name: "a Jev image below the catalog minimum",
			key: "typesafe",
			bodies: [{ state: "Inspect this tiny image.", questions: REQUEST.questions, images: [PNG_IMAGE] }],
			message: "at least 78400 pixels",
		},
		{
			name: "image input for a model without image capability",
			model: "openai-text-only",
			bodies: [{ ...REQUEST, images: [PNG_IMAGE] }],
			message: "does not support image inputs",
		},
	])(
		"rejects $name with 422 before credential lookup",
		async ({ key, model = "typesafe/jev-latest", bodies, message }) => {
			const harness = await boot();
			if (key) harness.storage.keys.removeRuntime(key);
			const credentialLookup = vi.spyOn(harness.storage.keys, "getWithCredential");
			for (const body of bodies) {
				const response = await harness.post("/v1/systemone", { model, ...body });
				expect(response.status).toBe(422);
				if (message) {
					expect(await response.json()).toMatchObject({
						error: { type: "invalid_request_error", message: expect.stringContaining(message) },
					});
				}
			}
			expect(credentialLookup).not.toHaveBeenCalled();
			expect(harness.calls).toHaveLength(0);
		},
	);

	it("serves the OpenRouter Decisions path with the same handler", async () => {
		const harness = await boot();
		expect((await harness.post("/alpha/decisions", { model: "jev-latest", ...REQUEST })).status).toBe(200);
		expect(harness.calls).toHaveLength(1);
	});

	it("routes OpenRouter Jev image judgments through Decisions without TypeSafe image opt-in", async () => {
		const upstreamAnswer = { ...UPSTREAM_ANSWER, model: "typesafe/jev-1.13.0" };
		const harness = await boot(() => Response.json(upstreamAnswer));
		// Caller-owned keys that collide with the image carrier key stay intact.
		const state = {
			__omp_judgment_images: "caller-owned base key",
			__omp_judgment_images_1: { retained: true },
			ticket: "payouts",
		};
		const originalState = structuredClone(state);
		const response = await harness.post("/v1/systemone", {
			model: OPENROUTER_JEV.id,
			state,
			questions: REQUEST.questions,
			images: [{ type: "image", data: JEV_PNG, mimeType: "image/png" }],
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(upstreamAnswer);
		expect(harness.calls).toMatchObject([{ url: `${OPENROUTER_JEV.baseUrl}/decisions`, auth: "Bearer or-secret" }]);
		expect(harness.calls[0].headers.get("TypeSafe-Danger-Zone-Images")).toBeNull();
		expect(bodyOf(harness.calls[0])).toEqual({
			model: OPENROUTER_JEV.id,
			state: {
				...state,
				__omp_judgment_images_2: [{ type: "image_url", image_url: { url: `data:image/png;base64,${JEV_PNG}` } }],
			},
			questions: REQUEST.questions,
		});
		expect(state).toEqual(originalState);
	});

	it("translates embedded images with case-insensitive MIME types and questions to OpenAI Decisions input", async () => {
		const harness = await boot(() => Response.json(OPENAI_ANSWER));
		const state = "Check this image for urgency.";
		const response = await harness.post("/v1/systemone", {
			model: "openai-vision",
			state,
			questions: { urgent: { type: "noul", instructions: "Does the image convey urgency?" } },
			images: [{ ...PNG_IMAGE, mimeType: "IMAGE/PNG" }],
		});

		expect(response.status).toBe(200);
		expect(harness.calls).toMatchObject([
			{ url: "https://api.openai.com/v1/decisions", auth: "Bearer openai-secret" },
		]);
		expect(bodyOf(harness.calls[0])).toEqual({
			model: "gpt-6-luna",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: state },
						{ type: "input_image", image_url: `data:image/png;base64,${PNG_DATA}` },
					],
				},
			],
			questions: [{ type: "predicate", name: "urgent", instructions: "Does the image convey urgency?" }],
		});
	});

	it("sends the routed model's configured header chain upstream", async () => {
		const harness = await boot(() => Response.json(OPENAI_ANSWER));
		const response = await harness.post("/v1/systemone", {
			model: "openai-configured",
			state: "Payouts failing for 3 days.",
			questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
		});

		expect(response.status).toBe(200);
		expect(harness.calls[0]?.headers.get("x-configured-route")).toBe("judges");
	});

	it("accepts valid padded and unpadded image data and a supported detail value", async () => {
		const harness = await boot(() => Response.json(OPENAI_ANSWER));
		for (const { data, detail } of [
			{ data: "AQI=", detail: "high" },
			{ data: "AQI", detail: undefined },
		]) {
			const image = { type: "image", data, mimeType: "image/png", detail };
			expect(
				(await harness.post("/v1/systemone", { model: "openai-vision", ...REQUEST, images: [image] })).status,
			).toBe(200);
			expect(bodyOf(harness.calls.at(-1)).input[0].content.at(-1)).toEqual({
				type: "input_image",
				image_url: `data:image/png;base64,${data}`,
				...(detail && { detail }),
			});
		}
		expect(harness.calls).toHaveLength(2);
	});

	it("keeps image-like JSON state separate from top-level image content", async () => {
		const harness = await boot();
		const body = { model: "jev-latest", state: PNG_IMAGE, questions: REQUEST.questions };
		expect((await harness.post("/v1/systemone", body)).status).toBe(200);
		expect(harness.calls.map(bodyOf)).toEqual([body]);
	});

	it("preserves native asset Box, structured null rubrics, Score legends, and opt-in headers", async () => {
		const request = {
			model: "jev-latest",
			state: { photo: "snapshot" },
			assets: { snapshot: { format: "png", data_base64: PNG_DATA } },
			questions: {
				locate: { type: "box", instructions: ["Locate", { target: "snapshot" }] },
				severity: { type: "score", instructions: null, criteria: [null, { severity: "high" }] },
			},
		};
		const answers = {
			locate: { type: "box", box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: 0.9 },
			severity: {
				type: "score",
				score: 0.75,
				confidence: 0.6,
				probabilities: { "0": 0.25, "1": 0.75 },
				legend: { "0": null, "1": { severity: "high" } },
			},
		};
		const harness = await boot(() => Response.json({ ...UPSTREAM_ANSWER, answers }));
		const response = await harness.post("/v1/systemone", request, {
			"TypeSafe-Danger-Zone-Images": "true",
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ model: UPSTREAM_ANSWER.model, answers });
		expect(harness.calls).toHaveLength(1);
		expect(bodyOf(harness.calls[0])).toEqual(request);
		expect(harness.calls[0].headers.get("typesafe-danger-zone-images")).toBe("true");
	});

	it("preserves native assets alongside image attachments", async () => {
		const harness = await boot(() => Response.json(UPSTREAM_ANSWER));
		const asset = { format: "png", data_base64: PNG_DATA };
		const response = await harness.post(
			"/v1/systemone",
			{
				model: "jev-latest",
				state: { photo: "snapshot" },
				assets: { snapshot: asset },
				questions: { urgent: { type: "noul", instructions: { image: "snapshot" } } },
				images: [{ type: "image", data: JEV_PNG, mimeType: "image/png" }],
			},
			{ "TypeSafe-Danger-Zone-Images": "true" },
		);
		expect(response.status).toBe(200);
		expect(harness.calls).toHaveLength(1);
		const forwarded = bodyOf(harness.calls[0]) as {
			state: Record<string, unknown>;
			assets: Record<string, unknown>;
		};
		expect(forwarded.state.photo).toBe("snapshot");
		expect(forwarded.assets.snapshot).toEqual(asset);
		const references = Object.keys(forwarded.assets).filter(reference => reference !== "snapshot");
		expect(references).toHaveLength(1);
		expect(forwarded.assets[references[0]]).toEqual({
			type: "image",
			format: "png",
			data_base64: JEV_PNG,
		});
		expect(JSON.stringify(forwarded.state)).toContain(references[0]);
		expect(harness.calls[0].headers.get("typesafe-danger-zone-images")).toBe("true");
	});

	it("rejects image attachments below Jev's dimensions before credential lookup", async () => {
		const harness = await boot(() => Response.json(UPSTREAM_ANSWER));
		const lookup = vi.spyOn(harness.storage.keys, "getWithCredential");
		const response = await harness.post("/v1/systemone", {
			model: "jev-latest",
			...REQUEST,
			images: [{ type: "image", data: PNG_DATA, mimeType: "image/png" }],
		});
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			error: { type: "invalid_request_error", message: expect.stringContaining("1x1") },
		});
		expect(lookup).not.toHaveBeenCalled();
		expect(harness.calls).toHaveLength(0);
	});

	it("rejects malformed bodies with 422 before touching upstream", async () => {
		const harness = await boot();
		const bodies = [
			REQUEST,
			{ model: "jev-latest", state: "x", questions: { q: { type: "essay", instructions: "write" } } },
			...[
				{ ...PNG_IMAGE, type: "text" },
				{ ...PNG_IMAGE, data: "https://example.test/image.png" },
				{ ...PNG_IMAGE, data: "A==" },
				{ ...PNG_IMAGE, data: "AAAA==" },
				{ ...PNG_IMAGE, data: "AQ=I" },
				{ ...PNG_IMAGE, mimeType: "text/plain" },
				...["medium", null, 42, {}].map(detail => ({ ...PNG_IMAGE, detail })),
			].map(image => ({ model: "jev-latest", ...REQUEST, images: [image] })),
		];
		for (const body of bodies) expect((await harness.post("/v1/systemone", body)).status).toBe(422);
		expect(harness.calls).toHaveLength(0);
	});

	it("refuses models that do not answer judgments and chat routes refuse judge models", async () => {
		const harness = await boot();
		expect((await harness.post("/v1/systemone", { model: "chat-only", ...REQUEST })).status).toBe(422);
		expect((await harness.post("/v1/systemone", { model: "nope", ...REQUEST })).status).toBe(404);
		const judgeOnChat = await harness.post("/v1/chat/completions", {
			model: "jev-latest",
			messages: [{ role: "user", content: "hi" }],
		});
		expect(judgeOnChat.status).toBe(400);
		expect(await judgeOnChat.json()).toMatchObject({ error: { message: expect.stringContaining("/v1/systemone") } });
		expect(harness.calls).toHaveLength(0);
	});

	it("splits judgments above the routed model's catalog question cap", async () => {
		const harness = await boot(call =>
			questionIds(call).length > 16 ? new Response("too many questions", { status: 422 }) : splitAnswer(call),
		);
		const questions = manyQuestions(20);
		const response = await harness.post("/v1/systemone", { model: "openjev-4b", state: "s", questions });
		expect(response.status).toBe(200);
		const body = (await response.json()) as { answers: Record<string, unknown> };
		expect(Object.keys(body.answers).sort()).toEqual(Object.keys(questions).sort());
		expect(harness.calls.map(call => questionIds(call).length).sort((a, b) => b - a)).toEqual([16, 4]);
	});

	it("records the usage of chunks that succeeded when a split judgment fails", async () => {
		const harness = await boot(call =>
			questionIds(call).includes("q32") ? new Response("bad chunk", { status: 400 }) : splitAnswer(call),
		);
		const recorded = recordUsage(harness);
		const response = await harness.post("/v1/systemone", {
			model: "openjev-4b",
			state: "s",
			questions: manyQuestions(40),
		});
		expect(response.status).toBe(400);
		// Chunks of 16, 16 and 8: the two without q32 were billed upstream.
		expect(recorded).toMatchObject([{ usage: { input: 20, output: 2 } }]);
	});

	it("rotates away from the bearer each chunk sent, not the one a sibling rotated to", async () => {
		const { storage } = await boot();
		const rotatedFrom: (string | undefined)[] = [];
		vi.spyOn(storage.limits, "rotate").mockImplementation(async (_provider, _sessionId, options) => {
			rotatedFrom.push(options?.apiKey);
			return { switched: true };
		});
		vi.spyOn(storage.keys, "getWithCredential").mockImplementation(async () => ({ apiKey: "key-b" }));
		const resolve = buildGatewayApiKeyResolver(
			{ storage },
			JEV,
			"session",
			{ apiKey: "key-a" },
			new AbortController().signal,
			"systemone",
			"peer",
		);
		const forbidden = Object.assign(new Error("403 forbidden"), { status: 403 });
		// Chunk 1 fails with key-a and rotates the shared resolver to key-b.
		expect(await resolve({ lastChance: true, error: forbidden, previousKey: "key-a" })).toMatchObject({
			apiKey: "key-b",
		});
		// Chunk 2's 403 arrives later, but it too was sent with key-a.
		await resolve({ lastChance: true, error: forbidden, previousKey: "key-a" });
		expect(rotatedFrom).toEqual(["key-a", "key-a"]);
	});

	it("maps upstream failures onto TypeSafe's status codes", async () => {
		const harness = await boot(() => new Response(JSON.stringify({ error: "overloaded" }), { status: 529 }));
		expect((await harness.post("/v1/systemone", { model: "jev-latest", ...REQUEST })).status).toBe(529);
		// 529 is transient: the client retried before giving up.
		expect(harness.calls.length).toBeGreaterThan(1);
	});
});

describe("configured native proxy identity over HTTP", () => {
	it.each(["unlisted", "refused"] as const)(
		"does not create a bare Bifrost alias for a scoped client when the host alias is %s",
		async alias => {
			const native = { ...JEV, provider: "bifrost", id: "qualified-only", requestModelId: "jev-latest" };
			const decoy = { ...native, provider: "typesafe" };
			const clientToken = "decision-client-token";
			await using gateway = await startGateway({
				keys: { bifrost: "private-bf-key" },
				clients: [
					{
						name: "decision-client",
						tokenSha256: hashAuthGatewayToken(clientToken),
						models: ["bifrost/*"],
					},
				],
				resolveModel: id => {
					if (id === "bifrost/qualified-only") return native;
					if (id === "typesafe/qualified-only" || (id === native.id && alias === "refused")) return decoy;
					return undefined;
				},
				listModels: () => [decoy, native],
				upstream: () => Response.json(UPSTREAM_ANSWER),
			});
			const lookup = vi.spyOn(gateway.storage.keys, "getWithCredential");
			const headers = { Authorization: `Bearer ${clientToken}` };
			const refused = await gateway.post("/v1/systemone", { model: native.id, ...REQUEST }, headers);
			expect(refused.status).toBe(404);
			expect(lookup).not.toHaveBeenCalled();
			expect(gateway.calls).toHaveLength(0);

			const qualified = await gateway.post(
				"/v1/systemone",
				{ model: "bifrost/qualified-only", ...REQUEST },
				headers,
			);
			expect(qualified.status).toBe(200);
			expect(gateway.calls).toMatchObject([{ auth: "Bearer private-bf-key" }]);
			expect(bodyOf(gateway.calls[0])).toEqual({ model: "jev-latest", ...REQUEST });
		},
	);

	it.each(["typesafe", "openrouter-decisions"] as const)(
		"keeps %s routing, producer identity and private credentials separate",
		async api => {
			const seen: { path: string; authorization: string | null; tenant: string | null; body: unknown }[] = [];
			let responseModel = "jev-1.13.0";
			const upstream = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					seen.push({
						path: new URL(req.url).pathname,
						authorization: req.headers.get("authorization"),
						tenant: req.headers.get("x-private-tenant"),
						body: await req.json(),
					});
					return Response.json({ ...UPSTREAM_ANSWER, model: responseModel });
				},
			});
			let headerResolutions = 0;
			const native = {
				...JEV,
				provider: "bifrost",
				id: "configured/decision-alias",
				requestModelId: "router/jev-preview",
				expectedResponseModelId: "jev-preview",
				api,
				baseUrl: `${upstream.url.toString().replace(/\/$/, "")}/native`,
				resolveHeaders: async (signal?: AbortSignal) => {
					signal?.throwIfAborted();
					headerResolutions++;
					return { "x-private-tenant": `tenant-${headerResolutions}` };
				},
			};
			const chat = { ...createMockModel({ id: "chat" }), expectedResponseModelId: "unrelated" };
			const image = { ...native, id: "image", api: "openai-images" as const, kind: "image" as const };
			const gateway = await startGateway({
				keys: { bifrost: "private-bf-key" },
				resolveModel: id => (id === "bifrost/configured/decision-alias" ? native : undefined),
				listModels: () => [native, chat, image],
			});
			try {
				const catalog = await gateway.get("/v1/models");
				const catalogText = await catalog.text();
				const { data } = JSON.parse(catalogText) as { data: Record<string, unknown>[] };
				expect(data[0]).toMatchObject({
					id: "bifrost/configured/decision-alias",
					api,
					kind: "judge",
					expected_response_model: "jev-preview",
				});
				expect(data[1].expected_response_model).toBeUndefined();
				expect(data[2].expected_response_model).toBeUndefined();
				for (const privateValue of [
					"private-bf-key",
					"x-private-tenant",
					"baseUrl",
					"resolveHeaders",
					upstream.url.host,
				])
					expect(catalogText).not.toContain(privateValue);
				expect(headerResolutions).toBe(0);
				const client = new NativeJudge({
					apiKey: GW_TOKEN,
					baseUrl: gateway.url,
					model: String(data[0].id),
					expectedModel: String(data[0].expected_response_model),
					maxAttempts: 1,
				});
				const request = {
					state: REQUEST.state,
					questions: { urgent: { type: "noul" as const, instructions: "Does this convey urgency?" } },
				};
				const first = await client.judge(request);
				responseModel = "jev-1.14.0";
				const second = await client.judge(request);
				expect(first).toMatchObject({
					model: "jev-1.13.0",
					requestedModel: "bifrost/configured/decision-alias",
					confidenceKind: "distribution",
					answers: UPSTREAM_ANSWER.answers,
					usage: { input: 300, output: 20 },
				});
				expect(second.model).toBe("jev-1.14.0");
				expect(seen).toEqual(
					[1, 2].map(index => ({
						path: api === "typesafe" ? "/native/v1/systemone" : "/native/decisions",
						authorization: "Bearer private-bf-key",
						tenant: `tenant-${index}`,
						body: { ...request, model: "router/jev-preview" },
					})),
				);
				responseModel = "unrelated-model";
				await expect(client.judge(request)).rejects.toMatchObject({ status: 502 });
				expect(seen).toHaveLength(3);
			} finally {
				await gateway.close();
				upstream.stop(true);
			}
		},
	);
});

describe("System One multipart integrity", () => {
	it.each(["duplicate", "missing", "unused", "shared", "first", "media-type"] as const)(
		"rejects %s image parts at the HTTP boundary",
		async failure => {
			const assets: Record<string, { part: string }> = { "image-one": { part: "photo" } };
			if (failure === "shared") assets["image-two"] = { part: "photo" };
			const form = new FormData();
			const photo = new Blob(["image bytes"], { type: failure === "media-type" ? "image/webp" : "image/png" });
			if (failure === "first") form.append("photo", photo, "photo.png");
			form.append(
				"request",
				new Blob(
					[
						JSON.stringify({
							model: "jev-preview",
							state: "image-one image-two",
							assets,
							questions: { q: { type: "noul", instructions: "Is there an image?" } },
						}),
					],
					{ type: "application/json" },
				),
				"request.json",
			);
			if (failure !== "missing" && failure !== "first") form.append("photo", photo, "photo.png");
			if (failure === "duplicate") form.append("photo", photo, "again.png");
			if (failure === "unused") form.append("unused", photo, "unused.png");
			await expect(
				readRequestBody(new Request("http://localhost/v1/systemone", { method: "POST", body: form })),
			).rejects.toThrow(/systemone:/);
		},
	);

	it.each([undefined, "application/octet-stream", "image/png"])(
		"uses original %s MIME with a misleading filename and quoted multipart parameters",
		async mediaType => {
			const boundary = "quoted:boundary";
			const part = 'photo; "quoted"';
			const request = JSON.stringify({
				model: "jev-preview",
				state: "image-reference",
				assets: { "image-reference": { part } },
				questions: { q: { type: "noul", instructions: "Is there an image?" } },
			});
			const payload = Buffer.concat([
				Buffer.from([0, 255]),
				Buffer.from(`\r\n--${boundary}-not-a-delimiter\r\nimage bytes`),
			]);
			const body = Buffer.concat([
				Buffer.from(
					`--${boundary}\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n${request}\r\n` +
						`--${boundary}\r\nContent-Disposition: form-data; name="photo; \\"quoted\\""; filename="misleading.webp"\r\n` +
						(mediaType === undefined ? "" : `Content-Type: ${mediaType}\r\n`) +
						"\r\n",
				),
				payload,
				Buffer.from(`\r\n--${boundary}--\r\n`),
			]);
			const parsed = (await readRequestBody(
				new Request("http://localhost/v1/systemone", {
					method: "POST",
					headers: { "Content-Type": `multipart/form-data; boundary="${boundary}"` },
					body,
				}),
			)) as { assets: { "image-reference": { data: Blob } } };
			const image = parsed.assets["image-reference"].data;
			expect(image.type).toBe(mediaType ?? "");
			expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array(payload));
		},
	);

	it.each(["duplicate-header", "quoted-boundary", "closing-boundary"] as const)(
		"rejects ambiguous or malformed raw %s",
		async failure => {
			const request = JSON.stringify({
				model: "jev-preview",
				state: "image-reference",
				assets: { "image-reference": { part: "photo" } },
				questions: { q: { type: "noul", instructions: "Is there an image?" } },
			});
			const body =
				`--boundary\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n${request}\r\n` +
				`--boundary\r\nContent-Disposition: form-data; name="photo"; filename="photo.png"\r\nContent-Type: image/png\r\n` +
				(failure === "duplicate-header" ? "Content-Type: image/webp\r\n" : "") +
				`\r\nimage bytes\r\n--boundary--${failure === "closing-boundary" ? "invalid" : ""}\r\n`;
			await expect(
				readRequestBody(
					new Request("http://localhost/v1/systemone", {
						method: "POST",
						headers: {
							"Content-Type":
								failure === "quoted-boundary"
									? 'multipart/form-data; boundary="boundary'
									: "multipart/form-data; boundary=boundary",
						},
						body,
					}),
				),
			).rejects.toThrow(/systemone:/);
		},
	);
});
