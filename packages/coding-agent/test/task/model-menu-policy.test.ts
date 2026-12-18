import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildPolicyMenu, policyMenu } from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	assertPerCallDispatchModel,
	assertPerCallModelApproved,
	getPerCallModelAdvertisement,
	PerCallModelError,
	renderModelMenu,
} from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { YAML } from "bun";

const fixture = YAML.parse(
	fs.readFileSync(path.join(import.meta.dir, "../fixtures/model-policy/sample.yml"), "utf8"),
) as {
	modelRoles: Record<string, string>;
	modelPolicy: { models: Record<string, string[]>; chainOnly: string[]; kinds: Record<string, string> };
};

/** The chat models `omp models --policy` lists in the fixture. */
const SAMPLE_CHAT_MODELS = [
	"anthropic/claude-fable-5-2",
	"anthropic/claude-haiku-5-5",
	"anthropic/claude-opus-5-5",
	"bifrost/vendor/reasoner",
	"bifrost/studio/claude-fable-5-2",
	"bifrost/anthropic/claude-opus-5-5",
	"bifrost/gemini/gemini-3.5-flash-lite",
	"factory-droid/claude-haiku-5-5",
	"factory-droid/deepseek-v4.1-flash-1017",
	"factory-droid/gpt-6-luna",
	"factory-droid/gpt-6-luna-fast",
	"google-antigravity/gemini-3.8-flash",
	"xai-grok-build/grok-4.7",
];
/** Kept for roles and fallback chains; never a per-call pick. */
const CHAIN_ONLY = [
	"bifrost/studio/claude-fable-5-2",
	"bifrost/anthropic/claude-opus-5-5",
	"anthropic/claude-haiku-5-5",
];
const OFFERED = SAMPLE_CHAT_MODELS.filter(id => !CHAIN_ONLY.includes(id));

function mock(id: string, chat: boolean): Model<Api> {
	const slash = id.indexOf("/");
	const model = createMockModel({ provider: id.slice(0, slash), id: id.slice(slash + 1) });
	return chat ? model : ({ ...model, kind: "image" } as Model<Api>);
}

/** The fixture catalog for the policy's ids: the 13 chat models, every other entry a non-chat kind. */
const catalog = Object.keys(fixture.modelPolicy.models).map(id => mock(id, SAMPLE_CHAT_MODELS.includes(id)));
const registry = { getAll: () => catalog, getAvailable: () => catalog };
const byId = (id: string) => catalog.find(model => `${model.provider}/${model.id}` === id)!;

function sampleSettings(mode: "report" | "enforce" = "report"): Settings {
	return Settings.isolated({
		modelRoles: fixture.modelRoles,
		modelPolicy: { ...fixture.modelPolicy, mode },
		"modelPolicy.select": "on",
	});
}

describe("model menu under the sample policy", () => {
	it("matches the sample: three chain-only models", () => {
		expect([...fixture.modelPolicy.chainOnly].sort()).toEqual([...CHAIN_ONLY].sort());
	});

	it("counts the runnable in-policy chat models for the hint instead of listing them", () => {
		const advertisement = getPerCallModelAdvertisement(sampleSettings(), undefined, registry);
		expect(advertisement.models).toEqual([]);
		expect(advertisement.omittedModels).toBe(OFFERED.length);
		const menu = renderModelMenu(advertisement);
		expect(menu).toContain("Any exact model policy id with an allowed level is also accepted.");
		for (const id of [
			...OFFERED,
			...CHAIN_ONLY,
			"bifrost/ranking/drex-max-v1.1",
			"web/parallel",
			"xai-grok-build/grok-tts",
		]) {
			expect(menu).not.toContain(`\`${id}\``);
		}
	});

	it("keeps the runnable count even for models no role names", () => {
		const advertisement = getPerCallModelAdvertisement(sampleSettings(), undefined, registry);
		expect(advertisement.models).toEqual([]);
		expect(advertisement.omittedModels).toBe(OFFERED.length);
	});

	it("discounts a model this host cannot run from the count", () => {
		const reachable = catalog.filter(model => `${model.provider}/${model.id}` !== "xai-grok-build/grok-4.7");
		const advertisement = getPerCallModelAdvertisement(sampleSettings(), undefined, {
			getAll: () => catalog,
			getAvailable: () => reachable,
		});
		expect(advertisement.models).toEqual([]);
		expect(advertisement.omittedModels).toBe(OFFERED.length - 1);
	});

	it("without a catalog, counts the models that have an effort list, minus chain-only ones", () => {
		const advertisement = getPerCallModelAdvertisement(sampleSettings());
		expect(advertisement.models).toEqual([]);
		expect(advertisement.omittedModels).toBe(OFFERED.length);
	});

	it("marks chain-only models in omp models --policy and keeps them out of the refusal menu", () => {
		const menu = buildPolicyMenu(sampleSettings(), registry, {});
		const marked = menu.models.filter(model => model.chainOnly).map(model => model.id);
		expect(marked.sort()).toEqual([...CHAIN_ONLY].sort());
		const refusal = policyMenu(sampleSettings());
		for (const id of CHAIN_ONLY) expect(refusal).not.toContain(`\`${id}\``);
		expect(refusal).toContain("`xai-grok-build/grok-4.7`");
	});
});

describe("a host catalog that disagrees with the policy's kinds", () => {
	// A follower can classify these models differently from the configured policy.
	const misclassified = [
		"bifrost/studio/opera-tts",
		"bifrost/gemini/gemini-3.8-flash-tts",
		"bifrost/openrouter/perplexity/pplx-decider-v1.3:free",
	];
	const followerCatalog = Object.keys(fixture.modelPolicy.models).map(id =>
		mock(id, SAMPLE_CHAT_MODELS.includes(id) || misclassified.includes(id)),
	);
	const follower = { getAll: () => followerCatalog, getAvailable: () => followerCatalog };
	const followerById = (id: string) => followerCatalog.find(model => `${model.provider}/${model.id}` === id)!;

	it("records control's kind for every policy model", () => {
		const kinds = fixture.modelPolicy.kinds;
		expect(Object.keys(kinds).sort()).toEqual(Object.keys(fixture.modelPolicy.models).sort());
		expect(kinds["bifrost/studio/opera-tts"]).toBe("tts");
	});

	it("still counts exactly the policy's chat models", () => {
		const advertisement = getPerCallModelAdvertisement(sampleSettings(), undefined, follower);
		expect(advertisement.models).toEqual([]);
		expect(advertisement.omittedModels).toBe(OFFERED.length);
		const menu = buildPolicyMenu(sampleSettings(), follower, {});
		for (const id of misclassified) expect(menu.models.find(model => model.id === id)?.chat).toBe(false);
	});

	it("makes a per-call pick of a non-chat policy model a violation", () => {
		const grants = { settings: sampleSettings("enforce"), agentName: "task" };
		expect(() => assertPerCallModelApproved(followerById("bifrost/studio/opera-tts"), grants, follower)).toThrow(
			"is a tts model in modelPolicy; an agent needs a chat model",
		);
		expect(
			assertPerCallModelApproved(
				followerById("bifrost/studio/opera-tts"),
				{ ...grants, settings: sampleSettings() },
				follower,
			),
		).toContain("is a tts model in modelPolicy");
	});
});

describe("chain-only models on the per-call path", () => {
	const grants = (mode: "report" | "enforce") => ({ settings: sampleSettings(mode), agentName: "task" });

	it("refuses a per-call pick under enforce", () => {
		for (const id of CHAIN_ONLY) {
			expect(() => assertPerCallModelApproved(byId(id), grants("enforce"), registry, { selector: id })).toThrow(
				PerCallModelError,
			);
		}
		expect(() => assertPerCallModelApproved(byId("anthropic/claude-haiku-5-5"), grants("enforce"), registry)).toThrow(
			"is chain-only in modelPolicy",
		);
	});

	it("reports a per-call pick under report", () => {
		expect(assertPerCallModelApproved(byId("bifrost/studio/claude-fable-5-2"), grants("report"), registry)).toContain(
			"bifrost/studio/claude-fable-5-2 is chain-only in modelPolicy",
		);
	});

	it("still lets a running worker fall back to one", () => {
		expect(() =>
			assertPerCallDispatchModel(byId("anthropic/claude-haiku-5-5"), grants("enforce"), registry),
		).not.toThrow();
	});
});
