import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import {
	buildXaiOAuthStaticSeed,
	xaiOAuthModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { mergePreviousSnapshotModels } from "../scripts/generate-models";

const transcriber = "grok-voice-transcribe-2.0";
const voices = [
	transcriber,
	"grok-voice-transcribe-3.0",
	"grok-stt-1",
	"grok-voice-latest",
	"grok-voice-think-fast",
	"grok-voice-fast-1",
];

describe("xAI OAuth discovery", () => {
	test("enriches the sparse 4.7 model without turning voice IDs into chat rows (#12697)", async () => {
		const requests: [string, string | undefined, string | null][] = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push([String(input), init?.method, new Headers(init?.headers).get("authorization")]);
			return Response.json({ data: ["grok-4.7", ...voices].map(id => ({ id })) });
		};
		const options = xaiOAuthModelManagerOptions({ apiKey: "xai-oauth-test", fetch });
		const specs = await options.fetchDynamicModels?.();
		// Discovery also enriches rows from the vendor catalog through this same fetch; assert only the roster request.
		expect(requests.filter(([url]) => url.startsWith("https://api.x.ai/"))).toEqual([
			["https://api.x.ai/v1/models", "GET", "Bearer xai-oauth-test"],
		]);
		// Rule-classified voice ids are admitted only as runner rows (`xai-stt`, `xai-realtime`); none may land
		// on the chat transport.
		const voice = specs?.filter(model => /^(grok-voice|grok-stt)/.test(model.id)) ?? [];
		expect(voice.filter(model => model.api === "openai-responses" || model.kind === undefined)).toEqual([]);
		expect(voice.map(model => model.id)).not.toContain("grok-voice-fast-1");
		const model = specs?.find(model => model.id === "grok-4.7");
		if (!model) throw new Error("Expected the enriched grok-4.7 model");
		expect(model).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 500_000,
			maxTokens: 500_000,
		});
		expect(getSupportedEfforts(buildModel(model))).toEqual([
			Effort.Minimal,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
		]);
		expect(options.staticModels?.find(model => model.id === transcriber)).toMatchObject({
			api: "xai-stt",
			baseUrl: "https://api.x.ai/v1",
		});
	});

	test("a previous snapshot cannot resurrect excluded grok-voice ids alongside the seeded transcriber", () => {
		const seed = buildXaiOAuthStaticSeed().find(model => model.id === transcriber);
		if (!seed) throw new Error("Expected the grok-voice-transcribe-2.0 seed row");
		const chat = buildModel({ ...seed, id: "grok-4.7" });
		const realtime = buildModel({ ...seed, id: "grok-voice-latest" });
		const merged = mergePreviousSnapshotModels(
			[seed],
			{ "xai-oauth": { [chat.id]: chat, [realtime.id]: realtime, [seed.id]: buildModel(seed) } },
			new Set(),
		);
		expect(merged.map(model => model.id)).toEqual([transcriber, "grok-4.7"]);
	});
});

describe("xai-oauth media rows", () => {
	test("admit only kinds with a declared runner API, realtime voice on xai-realtime", async () => {
		const fetchMock: FetchImpl = async () =>
			Response.json({
				object: "list",
				data: [
					{ id: "grok-4.6" },
					{ id: "grok-imagine-image-2.0" },
					{ id: "grok-imagine-video-1.5" },
					{ id: "grok-voice-transcribe-2.0" },
					{ id: "grok-voice-latest" },
					{ id: "grok-voice-think-fast-2.0" },
				],
			});
		const specs = (await xaiOAuthModelManagerOptions({ apiKey: "t", fetch: fetchMock }).fetchDynamicModels?.()) ?? [];
		// Image has the provider's `openai-images` runner and realtime voice its
		// `xai-realtime` row; video has no xAI runner declared, and seeded runner
		// ids (the transcriber, grok-voice-latest) come from the seed, not discovery.
		expect(specs.find(model => model.id === "grok-imagine-image-2.0")).toMatchObject({
			api: "openai-images",
			kind: "image",
			supportsTools: false,
		});
		expect(specs.find(model => model.id === "grok-voice-think-fast-2.0")).toMatchObject({
			api: "xai-realtime",
			kind: "realtime",
			supportsTools: false,
		});
		const ids = specs.map(model => model.id);
		for (const id of ["grok-imagine-video-1.5", "grok-voice-transcribe-2.0", "grok-voice-latest"]) {
			expect(ids).not.toContain(id);
		}
		expect(ids).toContain("grok-4.6");
	});

	test("generation keeps the authored runner seeds and drops excluded unseeded voice ids", () => {
		const seed = buildXaiOAuthStaticSeed().find(model => model.id === transcriber);
		if (!seed) throw new Error("Expected the grok-voice-transcribe-2.0 seed row");
		const realtime = { ...seed, id: "grok-voice-latest" };
		const thinking = { ...seed, id: "grok-voice-think-fast-2.0" };
		expect(filterModelsDevCatalogRows([seed, realtime, thinking]).map(model => model.id)).toEqual([
			"grok-voice-transcribe-2.0",
			"grok-voice-latest",
		]);
	});

	test("excluded chat seed rows (retired Anthropic price references) stay out", () => {
		const retired = {
			...buildXaiOAuthStaticSeed()[0],
			provider: "anthropic",
			api: "anthropic-messages" as const,
			id: "claude-sonnet-4-20250514",
		};
		expect(filterModelsDevCatalogRows([retired])).toEqual([]);
	});
});
