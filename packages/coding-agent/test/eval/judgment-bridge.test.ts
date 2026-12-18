import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as vm from "node:vm";
import type { Answer, Api, ImageContent, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { JAVASCRIPT_PRELUDE_SOURCE } from "../../src/eval/js/shared/prelude";
import { runEvalJudgment } from "../../src/eval/judgment-bridge";
import { CostCapError, CostGate } from "../../src/session/cost-gate";
import type { ToolSession } from "../../src/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { rejectionOf } from "../helpers/rejection";
import { IMAGE_ONE, IMAGE_TWO, makeModel, trapImageSources, withSaturatedEvalSlots } from "../helpers/tcodingagen23";

const SMOL = makeModel("p", "smol");
const JEV_PREVIEW = makeModel("typesafe", "jev-preview", {
	api: "typesafe",
	baseUrl: "https://judge.example.test/",
	kind: "judge",
} as Partial<Model<Api>>);
const JEV_VISION: Model<Api> = { ...JEV_PREVIEW, input: ["text", "image"] };
const OPENAI_DECISIONS = makeModel("openai", "gpt-6-luna-decisions", {
	requestModelId: "gpt-6-luna",
	name: "GPT-6 Luna Decisions",
	api: "openai-decisions",
	baseUrl: "https://api.openai.com/v1",
	input: ["text", "image"],
} as Partial<Model<Api>>);

/** 320x320 grayscale PNG: inside Jev's 280–1568 px per-side bounds, so it is sent as is. */
const JEV_IMAGE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAUAAAAFACAAAAADo+/p2AAAAeklEQVR42u3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMA3kU8AAamZiz8AAAAASUVORK5CYII=",
	mimeType: "image/png",
};

/** `vision: true` selects OpenAI Decisions; `vision: "typesafe"` an image-capable TypeSafe judge. */
function makeSession(opts: { vision?: boolean | "typesafe"; cwd?: string } = {}): ToolSession {
	const selected = opts.vision === true ? "openai/gpt-6-luna-decisions" : "typesafe/jev-preview";
	const settings = Settings.isolated({
		"task.isolation.enabled": false,
		modelRoles: { judge: selected },
		"retry.fallbackChains": { judge: ["p/smol"] },
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("p", "test-key");
	authStorage.keys.setRuntime("typesafe", "ts-key");
	authStorage.keys.setRuntime("openai", "openai-key");
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/judgment-bridge-models.yml");
	const models = opts.vision === true ? [OPENAI_DECISIONS, SMOL] : [opts.vision ? JEV_VISION : JEV_PREVIEW, SMOL];
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(models);
	return {
		cwd: opts.cwd ?? process.cwd(),
		settings,
		modelRegistry,
		getSessionId: () => "sess-1",
	} as unknown as ToolSession;
}

const QUESTIONS = {
	bucket: {
		type: "choice",
		instructions: "How hard is the request?",
		criteria: { trivial: "one-liner", hard: null },
	},
	tests: { type: "bool", instructions: "Does the request mention tests?" },
	tone: { type: "score", instructions: "How polite is the request?", criteria: ["rude", "neutral", "polite"] },
};

const IMAGE = {
	format: "png",
	data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY5kAAAAASUVORK5CYII=",
} as const;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("eval judge() bridge", () => {
	it("rejects malformed questions before touching any backend", async () => {
		const session = makeSession();
		const spy = vi.spyOn(ai, "completeSimple");
		await expect(
			runEvalJudgment({ state: "x", questions: { q: { type: "rank", instructions: "?" } } }, { session }),
		).rejects.toThrow('question "q" type must be "choice", "bool", "score", or "box"');
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { q: { type: "score", instructions: "?", criteria: ["only"] } } },
				{ session },
			),
		).rejects.toThrow('score question "q" needs at least two levels');
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { q: { type: "choice", instructions: "?", criteria: { a: null } } } },
				{ session },
			),
		).rejects.toThrow('choice question "q" needs at least two options');
		await expect(runEvalJudgment({ state: "", questions: QUESTIONS }, { session })).rejects.toThrow(
			"state must not be empty",
		);
		await expect(runEvalJudgment({ state: { fn: () => 1 }, questions: QUESTIONS }, { session })).rejects.toThrow(
			"state must be a string, a JSON object, or a JSON array",
		);
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { q: { type: "box", instructions: null, criteria: {} } } },
				{ session },
			),
		).rejects.toThrow('box question "q" does not accept criteria');
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { q: { type: "bool", instructions: { invalid: Number.NaN } } } },
				{ session },
			),
		).rejects.toThrow("instructions must be a string, JSON object, JSON array, or null");
		await expect(
			runEvalJudgment(
				{
					state: "<image>",
					questions: { q: { type: "box", instructions: "Find the target." } },
					assets: { "<image>": { data: new Blob(["image"], { type: "image/png" }) } },
				},
				{ session },
			),
		).rejects.toThrow("Blob assets cannot cross eval JSON");
		expect(spy).not.toHaveBeenCalled();
	});

	it("counts native billed attempts against the session's cost cap and refuses at it", async () => {
		// 1.2M input tokens at the selected judge fixture's $1/M.
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				model: "jev-1.13.0",
				answers: { tests: { type: "noul", noul: 0.9 } },
				usage: { input_tokens: 1_200_000, output_tokens: 0 },
			}),
		);
		const complete = vi.spyOn(ai, "completeSimple");
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
		const session = { ...makeSession(), costGate } as ToolSession;

		await runEvalJudgment({ state: "first request", questions: { tests: QUESTIONS.tests } }, { session });
		expect(costGate.spent).toBe(1.2);
		const refused = await rejectionOf(
			runEvalJudgment({ state: "second request", questions: { tests: QUESTIONS.tests } }, { session }),
		);
		expect(refused).toBeInstanceOf(CostCapError);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(complete).not.toHaveBeenCalled();
	});

	it("answers typed questions through the configured native judge", async () => {
		const answers = {
			bucket: { type: "choice", choice: "hard", probabilities: { trivial: 0.1, hard: 0.9 }, confidence: 0.8 },
			tests: { type: "noul", noul: 0.9 },
			tone: { type: "score", score: 1.8, probabilities: { "0": 0, "1": 0.2, "2": 0.8 }, confidence: 0.7 },
		} satisfies Record<string, Answer>;
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ model: "jev-1.13.0", answers, usage: { input_tokens: 3, output_tokens: 1 } }),
		);
		const complete = vi.spyOn(ai, "completeSimple");
		const result = await runEvalJudgment(
			{ state: { request: "please add tests for the parser" }, questions: QUESTIONS },
			{ session: makeSession() },
		);
		expect(result.answers).toEqual({ ...answers, tests: { type: "bool", bool: 0.9 } });
		expect(result.model).toBe("typesafe/jev-1.13.0");
		expect(complete).not.toHaveBeenCalled();
	});

	it("returns the answer for an own __proto__ question id", async () => {
		const questions = JSON.parse('{"__proto__":{"type":"bool","instructions":"Does the request mention tests?"}}');
		// An own `__proto__` key: an object literal would set the prototype instead.
		const reply =
			'{"model":"jev-1.13.0","answers":{"__proto__":{"type":"noul","noul":0.9}},"usage":{"input_tokens":3,"output_tokens":1}}';
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(reply, { headers: { "content-type": "application/json" } }),
		);
		const result = await runEvalJudgment({ state: "add tests", questions }, { session: makeSession() });

		expect(Object.keys(result.answers)).toEqual(["__proto__"]);
		expect(Object.getOwnPropertyDescriptor(result.answers, "__proto__")?.value).toEqual({ type: "bool", bool: 0.9 });
	});

	it("rejects completion-only role selections before credentials or network", async () => {
		const session = makeSession();
		session.settings.setModelRole("judge", "p/smol");
		vi.spyOn(session.modelRegistry!, "getAvailable").mockReturnValue([SMOL]);
		const credentials = vi.spyOn(session.modelRegistry!, "getApiKey");
		const complete = vi.spyOn(ai, "completeSimple");
		const fetch = vi.spyOn(globalThis, "fetch");
		await expect(
			runEvalJudgment({ state: "add tests", questions: { tests: QUESTIONS.tests } }, { session }),
		).rejects.toThrow("judgment: no judge model available");
		expect(credentials).not.toHaveBeenCalled();
		expect(complete).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("routes to the selected TypeSafe judge and forwards questions verbatim", async () => {
		const chat = vi.spyOn(ai, "completeSimple");
		let body: { model: string; state: unknown; questions: unknown } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (url, init) => {
				expect(String(url)).toBe("https://judge.example.test/v1/systemone");
				body = JSON.parse(String(init?.body));
				expect(body).toEqual(expect.objectContaining({ model: "jev-preview" }));
				return Response.json({
					model: "jev-1.13.0",
					answers: { tests: { type: "noul", noul: 0.83 } },
					usage: { input_tokens: 10, output_tokens: 1 },
				});
			}),
		);
		const result = await runEvalJudgment(
			{ state: ["add tests"], questions: { tests: QUESTIONS.tests } },
			{ session: makeSession() },
		);

		expect(result.answers).toEqual({ tests: { type: "bool", bool: 0.83 } });
		expect(body?.state).toEqual(["add tests"]);
		expect(body?.questions).toEqual({ tests: { type: "noul", instructions: QUESTIONS.tests.instructions } });
		expect(chat).not.toHaveBeenCalled();
	});

	it("sends box questions to TypeSafe without their local image index and returns the edges", async () => {
		let body: { questions?: unknown; assets?: Record<string, unknown> } | undefined;
		const box = { top: 0.1, bottom: 0.3, left: 0.2, right: 0.6 };
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return Response.json({
					model: "jev-preview",
					answers: { where: { type: "box", box, confidence: 0.9 } },
					usage: { input_tokens: 10, output_tokens: 1 },
				});
			}),
		);
		const result = await runEvalJudgment(
			{
				state: "a checkout page",
				questions: { where: { type: "box", instructions: "The Pay button", image: 0 } },
				images: [JEV_IMAGE],
			},
			{ session: makeSession({ vision: "typesafe" }) },
		);

		expect(result.answers.where).toEqual({ type: "box", box, confidence: 0.9 });
		expect(body?.questions).toEqual({ where: { type: "box", instructions: "The Pay button" } });
		expect(Object.keys(body?.assets ?? {})).toHaveLength(1);
	});

	it("rejects a box question that names no attached image before contacting a judge", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));
		const session = makeSession({ vision: "typesafe" });
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { where: { type: "box", instructions: "?", image: -1 } } },
				{ session },
			),
		).rejects.toThrow('box question "where" image must be an index into images');
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { where: { type: "box", instructions: "The Pay button", image: 0 } } },
				{ session },
			),
		).rejects.toThrow('box question "where" names image 0, but the request has 0 images');
		// Without an index, the box must measure an asset referenced in its state or instructions.
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { where: { type: "box", instructions: "The Pay button" } } },
				{ session },
			),
		).rejects.toThrow("Box requires an image in its state or instructions");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("passes local and embedded images to native image input without rewriting bytes", async () => {
		const tempDir = TempDir.createSync("@omp-eval-judge-image-");
		const embeddedImage: ImageContent = { ...IMAGE_TWO, detail: "original" };
		try {
			await Bun.write(path.join(tempDir.path(), "local.png"), Buffer.from(IMAGE_ONE.data, "base64"));
			let input: unknown;
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_url, init) => {
					input = JSON.parse(String(init?.body)).input;
					return Response.json({
						model: OPENAI_DECISIONS.requestModelId,
						answers: [{ type: "predicate", name: "tests", probability: 1 }],
					});
				}),
			);
			const result = await runEvalJudgment(
				{
					state: "classify this request",
					questions: { tests: QUESTIONS.tests },
					images: ["local.png", embeddedImage],
				},
				{ session: makeSession({ vision: true, cwd: tempDir.path() }) },
			);
			expect(result.answers.tests).toEqual({ type: "bool", bool: 1 });
			expect(fetch).toHaveBeenCalledTimes(1);
			const serialized = JSON.stringify(input);
			expect(serialized).toContain(`data:image/png;base64,${IMAGE_ONE.data}`);
			expect(serialized).toContain(`data:image/png;base64,${embeddedImage.data}`);
			expect(serialized).toContain('"detail":"original"');
		} finally {
			tempDir.removeSync();
		}
	});

	it("rejects image requests when no compatible judge is available without network calls", async () => {
		const complete = vi.spyOn(ai, "completeSimple");
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));

		await expect(
			runEvalJudgment(
				{ state: "classify this request", questions: { tests: QUESTIONS.tests }, images: [IMAGE_ONE] },
				{ session: makeSession() },
			),
		).rejects.toThrow("no compatible judge candidate supports images");

		expect(complete).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rejects malformed local images instead of silently dropping them", async () => {
		const tempDir = TempDir.createSync("@omp-eval-judge-bad-image-");
		try {
			await Bun.write(path.join(tempDir.path(), "broken.png"), "not an image");
			const complete = vi.spyOn(ai, "completeSimple");
			const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));

			await expect(
				runEvalJudgment(
					{
						state: "classify this request",
						questions: { tests: QUESTIONS.tests },
						images: ["broken.png"],
					},
					{ session: makeSession({ vision: true, cwd: tempDir.path() }) },
				),
			).rejects.toThrow("invalid judgment image source");

			expect(complete).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			tempDir.removeSync();
		}
	});

	it("rejects embedded non-image bytes before contacting a judge", async () => {
		const complete = vi.spyOn(ai, "completeSimple");
		const fetch = vi.spyOn(globalThis, "fetch");
		await expect(
			runEvalJudgment(
				{
					state: "inspect this attachment",
					questions: { tests: QUESTIONS.tests },
					images: [{ ...IMAGE_ONE, data: Buffer.from("not an image").toString("base64") }],
				},
				{ session: makeSession({ vision: true }) },
			),
		).rejects.toThrow("images[0] attachment could not be loaded");
		expect(complete).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("pauses the watchdog before image loading and waits for a shared request slot", async () => {
		await withSaturatedEvalSlots(async releaseOne => {
			const events: unknown[] = [];
			const imageSources = trapImageSources(() => events.push({ op: "image-load" }));
			const request = runEvalJudgment(
				{ state: "x", questions: { tests: QUESTIONS.tests }, images: imageSources },
				{ session: makeSession(), emitStatus: event => events.push(event) },
			);
			expect(events).toEqual([{ op: "timeout-pause" }]);

			releaseOne();
			await expect(request).rejects.toThrow("images[0] path must not be empty");
			expect(events).toEqual([{ op: "timeout-pause" }, { op: "image-load" }, { op: "timeout-resume" }]);
		});
	});

	it("honors a pre-aborted caller before loading images or contacting a judge", async () => {
		const complete = vi.spyOn(ai, "completeSimple");
		const controller = new AbortController();
		controller.abort(new Error("caller cancelled"));

		await expect(
			runEvalJudgment(
				{ state: "x", questions: { tests: QUESTIONS.tests }, images: "not an image list" },
				{ session: makeSession(), signal: controller.signal },
			),
		).rejects.toThrow("caller cancelled");
		expect(complete).not.toHaveBeenCalled();
	});

	it("keeps image-shaped judgment state as JSON when no attachments are supplied", async () => {
		let body: { state?: unknown; images?: unknown } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return Response.json({ model: "jev-1.13.0", answers: { tests: { type: "noul", noul: 1 } } });
			}),
		);
		await runEvalJudgment({ state: IMAGE_ONE, questions: { tests: QUESTIONS.tests } }, { session: makeSession() });
		expect(body?.state).toEqual(IMAGE_ONE);
		expect(body?.images).toBeUndefined();
	});

	it("forwards image and native options through the JavaScript judge helper callback", async () => {
		const calls: Array<{ name: string; args: unknown }> = [];
		const sandbox: Record<string, unknown> = {
			__omp_call_tool__: async (name: string, args: unknown) => {
				calls.push({ name, args });
				if (name === "__judge__") return { answers: { ok: { type: "bool", bool: 1 } }, model: "p/smol" };
				throw new Error(`unexpected bridge call ${name}`);
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);

		await vm.runInContext(
			`judge("ship it", { ok: { type: "bool", instructions: "Is it ready?" } }, {
				images: [${JSON.stringify(IMAGE_ONE)}],
				assets: { "<image>": ${JSON.stringify(IMAGE)} },
				headers: { "TypeSafe-Danger-Zone-Images": "true" },
			})`,
			sandbox,
		);

		expect(calls).toEqual([
			{
				name: "__judge__",
				args: {
					state: "ship it",
					questions: { ok: { type: "bool", instructions: "Is it ready?" } },
					images: [IMAGE_ONE],
					assets: { "<image>": IMAGE },
					headers: { "TypeSafe-Danger-Zone-Images": "true" },
				},
			},
		]);
	});

	it.each([
		{ type: "noul", noul: "yes" },
		{ type: "noul", noul: "0.9" },
		{ type: "noul", noul: true },
		{ type: "noul", noul: null },
		{ type: "noul" },
		{ type: "noul", noul: -0.1 },
		{ type: "noul", noul: 1.1 },
	])("rejects malformed native answer %j without a completion substitute", async answer => {
		const complete = vi.spyOn(ai, "completeSimple");
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ model: "jev-1.13.0", answers: { tests: answer } }));
		await expect(
			runEvalJudgment({ state: "x", questions: { tests: QUESTIONS.tests } }, { session: makeSession() }),
		).rejects.toMatchObject({ name: "ProviderResponseError", provider: "typesafe", kind: "envelope" });
		expect(fetch).toHaveBeenCalled();
		expect(complete).not.toHaveBeenCalled();
	});

	it.each([0, 1])("preserves native noul probability %s", async noul => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ model: "jev-1.13.0", answers: { tests: { type: "noul", noul } } }),
		);
		const result = await runEvalJudgment(
			{ state: "x", questions: { tests: QUESTIONS.tests } },
			{ session: makeSession() },
		);
		expect(result.answers).toEqual({ tests: { type: "bool", bool: noul } });
	});

	it("rejects invalid native boxes without coercing them through a chat fallback", async () => {
		const chat = vi.spyOn(ai, "completeSimple");
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				model: "jev-1.14.0",
				answers: {
					region: { type: "box", box: { top: 0.8, bottom: 0.2, left: 0, right: 1 }, confidence: 0.9 },
				},
			}),
		);
		await expect(
			runEvalJudgment(
				{
					state: { image: "<image>" },
					questions: { region: { type: "box", instructions: { target: ["the marked region", null] } } },
					assets: { "<image>": IMAGE },
					headers: { "TypeSafe-Danger-Zone-Images": "true" },
				},
				{ session: makeSession() },
			),
		).rejects.toThrow('invalid "box" answer');
		expect(chat).not.toHaveBeenCalled();
	});
});

describe("eval js judge() prelude", () => {
	it("preserves native Box confidence, structured Score legends, and bool answers", async () => {
		const session = makeSession();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				model: "jev-1.14.0",
				answers: {
					region: { type: "box", box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: 0.01 },
					visible: { type: "noul", noul: 0.8 },
					quality: {
						type: "score",
						score: 1,
						probabilities: { "0": 0, "1": 1 },
						confidence: 1,
						legend: { "0": null, "1": { meaning: ["visible", { image: "<image>" }] } },
					},
				},
			}),
		);
		const sandbox = {
			__omp_call_tool__: async (name: string, args: unknown) => {
				if (name !== "__judge__") throw new Error(`unexpected bridge call ${name}`);
				return runEvalJudgment(JSON.parse(JSON.stringify(args)), { session });
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);

		const answers = await vm.runInContext(
			`judge(
				{ image: "<image>" },
				{
					region: { type: "box", instructions: { target: ["the full image", null] } },
					visible: { type: "bool", instructions: null, criteria: { true: { image: "<image>" }, false: ["not visible"] } },
					quality: { type: "score", instructions: ["Rate visibility"], criteria: [null, { meaning: ["visible", { image: "<image>" }] }] },
				},
				{ assets: { "<image>": ${JSON.stringify(IMAGE)} }, headers: { "TypeSafe-Danger-Zone-Images": "true" } },
			)`,
			sandbox,
		);

		expect(answers).toEqual({
			region: { type: "box", box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: 0.01 },
			visible: { type: "bool", bool: 0.8 },
			quality: {
				type: "score",
				score: 1,
				probabilities: { "0": 0, "1": 1 },
				confidence: 1,
				legend: { "0": null, "1": { meaning: ["visible", { image: "<image>" }] } },
			},
		});
	});
});
