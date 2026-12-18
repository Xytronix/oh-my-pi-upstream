import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyModelPolicy,
	buildPolicyMenu,
	canonicalModelId,
	cfgModelPolicyChainOnly,
	cfgModelPolicyModels,
	cfgModelPolicyRoutes,
	checkModelSelection,
	cliModelPolicyApplies,
	nearestPolicyEffort,
	findPolicyModel,
	loadModelPolicy,
	ModelPolicyError,
	modelPolicyConfigWarnings,
	modelPolicySelectEnabled,
	policyMenu,
	resolvePolicySelection,
	setModelPolicyChainOnly,
	setModelPolicyGrant,
	splitPolicySelector,
} from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getLogsDir } from "@oh-my-pi/pi-utils";

const policyBlock = {
	mode: "enforce",
	routes: { worker1: "bifrost/team-gateway/" },
	models: {
		"anthropic/claude-opus-5-5": ["xhigh", "medium", "high"],
		"factory-droid/claude-haiku-5-5": ["xhigh"],
		"bifrost/vendor/sample-reasoner:free": ["max"],
		"bifrost/Drex/drex-max-v1.1": [],
	},
	guide: { task: "code that ships", cyber: "security research" },
	select: "on",
};

function settingsWith(policy: Record<string, unknown> = policyBlock, extra: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		modelPolicy: policy,
		modelRoles: {
			task: "anthropic/claude-opus-5-5:medium",
			cyber: "bifrost/vendor/sample-reasoner:free:max",
			smol: "factory-droid/claude-haiku-5-5:xhigh",
		},
		...extra,
	});
}

const logPath = () => path.join(getLogsDir(), "model-policy.jsonl");

afterEach(() => {
	fs.rmSync(logPath(), { force: true });
});

describe("loadModelPolicy", () => {
	it("is unconfigured without models and never checks anything", () => {
		const policy = loadModelPolicy(Settings.isolated());
		expect(policy.configured).toBe(false);
		expect(checkModelSelection(policy, { path: "cli", model: "any/thing", effort: "max" })).toEqual({
			allowed: true,
		});
	});

	it("sorts efforts least to most intensive and keeps the guide order", () => {
		const policy = loadModelPolicy(settingsWith());
		expect(policy.models.get("anthropic/claude-opus-5-5")).toEqual(["medium", "high", "xhigh"]);
		expect(policy.guide.map(entry => entry.role)).toEqual(["task", "cyber"]);
		expect(policy.routes).toEqual(["bifrost/team-gateway/"]);
	});

	it("rejects an effort outside the vocabulary", () => {
		expect(() => settingsWith({ models: { "a/b": ["ultra"] } })).toThrow(/not one of/);
	});

	it("admits per-call eval only under select: eval", () => {
		const settings = settingsWith({ ...policyBlock, select: "eval" });
		expect(modelPolicySelectEnabled(settings, "eval")).toBe(true);
		expect(modelPolicySelectEnabled(settings, "task")).toBe(false);
	});
});

describe("canonical ids and routes", () => {
	it("maps a gateway route to its canonical id", () => {
		expect(canonicalModelId("bifrost/team-gateway/anthropic/claude-opus-5-5", ["bifrost/team-gateway/"])).toBe(
			"anthropic/claude-opus-5-5",
		);
		const policy = loadModelPolicy(settingsWith());
		expect(findPolicyModel(policy, "bifrost/team-gateway/anthropic/claude-opus-5-5")?.id).toBe(
			"anthropic/claude-opus-5-5",
		);
		expect(findPolicyModel(policy, "bifrost/other/anthropic/claude-opus-5-5")).toBeUndefined();
	});

	it("applies every route on every host: keys are labels, never matched against the hostname", () => {
		const label = `not-${os.hostname()}`;
		const policy = loadModelPolicy(
			Settings.isolated({
				"modelPolicy.models": { "anthropic/claude-opus-5-5": ["medium"] },
				"modelPolicy.routes": { [label]: "bifrost/team-gateway/" },
			}),
		);
		expect(canonicalModelId("bifrost/team-gateway/anthropic/claude-opus-5-5", policy.routes)).toBe(
			"anthropic/claude-opus-5-5",
		);
		expect(findPolicyModel(policy, "bifrost/team-gateway/anthropic/claude-opus-5-5")?.id).toBe(
			"anthropic/claude-opus-5-5",
		);
	});

	it("keeps a literal id with a colon whole before splitting an effort", () => {
		const policy = loadModelPolicy(settingsWith());
		expect(splitPolicySelector(policy, "bifrost/vendor/sample-reasoner:free")).toEqual({
			identity: "bifrost/vendor/sample-reasoner:free",
		});
		expect(splitPolicySelector(policy, "bifrost/vendor/sample-reasoner:free:max")).toEqual({
			identity: "bifrost/vendor/sample-reasoner:free",
			effort: "max",
		});
	});
});

describe("checkModelSelection", () => {
	const policy = () => loadModelPolicy(settingsWith());
	it.each([
		{ model: "anthropic/claude-opus-5-5", effort: undefined, allowed: true },
		{ model: "anthropic/claude-opus-5-5", effort: "high", allowed: true },
		{ model: "anthropic/claude-opus-5-5", effort: "low", allowed: false },
		{ model: "anthropic/claude-opus-5-5", effort: "auto", allowed: true },
		{ model: "bifrost/team-gateway/anthropic/claude-opus-5-5", effort: "xhigh", allowed: true },
		{ model: "bifrost/Drex/drex-max-v1.1", effort: undefined, allowed: true },
		{ model: "bifrost/Drex/drex-max-v1.1", effort: "high", allowed: false },
		{ model: "openai-codex/gpt-6-luna", effort: undefined, allowed: false },
	])("$model at $effort -> $allowed", ({ model, effort, allowed }) => {
		expect(checkModelSelection(policy(), { path: "task", model, effort }).allowed).toBe(allowed);
	});
});

describe("applyModelPolicy", () => {
	it("refuses under enforce with the menu and logs the refusal", () => {
		const settings = settingsWith();
		let error: unknown;
		try {
			applyModelPolicy(settings, {
				path: "cli",
				selector: "@smol:low",
				model: "factory-droid/claude-haiku-5-5",
				effort: "low",
			});
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(ModelPolicyError);
		expect((error as ModelPolicyError).message).toContain("refused by modelPolicy");
		expect((error as ModelPolicyError).menu).toContain("`@cyber` bifrost/vendor/sample-reasoner:free:max");
		const record = JSON.parse(fs.readFileSync(logPath(), "utf8").trim());
		expect(record).toMatchObject({ path: "cli", action: "refused", mode: "enforce", selector: "@smol:low" });
	});

	it("reports without refusing under report", () => {
		const settings = settingsWith({ ...policyBlock, mode: "report" });
		const violation = applyModelPolicy(settings, { path: "task", model: "openai-codex/gpt-6-luna" });
		expect(violation).toBe("openai-codex/gpt-6-luna: openai-codex/gpt-6-luna is not in modelPolicy.models");
		expect(JSON.parse(fs.readFileSync(logPath(), "utf8").trim())).toMatchObject({ action: "reported" });
	});

	it("does nothing when off or in policy", () => {
		expect(
			applyModelPolicy(settingsWith({ ...policyBlock, mode: "off" }), { path: "cli", model: "x/y" }),
		).toBeUndefined();
		expect(
			applyModelPolicy(settingsWith(), { path: "cli", model: "anthropic/claude-opus-5-5", effort: "medium" }),
		).toBeUndefined();
		expect(fs.existsSync(logPath())).toBe(false);
	});
});

describe("policyMenu and startup warnings", () => {
	it("renders advertised roles at their configured values", () => {
		const menu = policyMenu(settingsWith());
		expect(menu).toContain("- `@task` anthropic/claude-opus-5-5:medium: code that ships");
		expect(menu).toContain("`bifrost/Drex/drex-max-v1.1` (default effort)");
	});

	it("warns on role values and chain entries outside the policy", () => {
		const settings = settingsWith(policyBlock, {
			modelRoles: { task: "anthropic/claude-opus-5-5:low", smol: "factory-droid/claude-haiku-5-5:xhigh" },
		});
		expect(
			modelPolicyConfigWarnings(settings, {
				smol: ["openai-codex/gpt-6-luna:max", "factory-droid/claude-haiku-5-5:xhigh", "web/*"],
			}),
		).toEqual([
			"modelRoles.task anthropic/claude-opus-5-5:low: effort low is not allowed for anthropic/claude-opus-5-5 (allowed: medium|high|xhigh)",
			"retry.fallbackChains.smol openai-codex/gpt-6-luna:max: openai-codex/gpt-6-luna is not in modelPolicy.models",
		]);
	});
});

describe("buildPolicyMenu", () => {
	const chatModel = (provider: string, id: string) =>
		buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider,
			baseUrl: "https://gateway.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		});
	const gatewayOpus = chatModel("bifrost", "team-gateway/anthropic/claude-opus-5-5");
	const gatewayHaiku = chatModel("bifrost", "team-gateway/factory-droid/claude-haiku-5-5");
	const registry = { getAll: () => [gatewayOpus, gatewayHaiku], getAvailable: () => [gatewayOpus] };

	it("resolves canonical ids to this host's routes and marks what can run", () => {
		const menu = buildPolicyMenu(settingsWith(), registry, {});
		expect(menu.configured).toBe(true);
		expect(menu.models.find(model => model.id === "anthropic/claude-opus-5-5")).toEqual({
			id: "anthropic/claude-opus-5-5",
			route: "bifrost/team-gateway/anthropic/claude-opus-5-5",
			efforts: ["medium", "high", "xhigh"],
			available: true,
			chat: true,
		});
		expect(menu.models.find(model => model.id === "factory-droid/claude-haiku-5-5")).toMatchObject({
			available: false,
			chat: true,
		});
		expect(menu.roles.find(role => role.role === "task")).toEqual({
			role: "task",
			model: "anthropic/claude-opus-5-5",
			route: "bifrost/team-gateway/anthropic/claude-opus-5-5",
			effort: "medium",
			inPolicy: true,
			guide: "code that ships",
		});
		expect(menu.roles.find(role => role.role === "smol")).not.toHaveProperty("guide");
	});

	it("lists the chat role values at every supported effort while unconfigured", () => {
		const settings = Settings.isolated({
			modelRoles: { task: "bifrost/team-gateway/anthropic/claude-opus-5-5:medium" },
		});
		const menu = buildPolicyMenu(settings, registry, {});
		expect(menu.configured).toBe(false);
		expect(menu.models.map(model => model.id)).toEqual(["bifrost/team-gateway/anthropic/claude-opus-5-5"]);
		expect(menu.roles).toEqual([expect.objectContaining({ role: "task", effort: "medium", inPolicy: true })]);
	});
});

describe("modelPolicy.chainOnly", () => {
	const settings = () =>
		Settings.isolated({
			modelRoles: { memory: "bifrost/Opera/claude-fable-5-2" },
			"modelPolicy.models": { "bifrost/Opera/claude-fable-5-2": [], "anthropic/claude-haiku-5-5": ["xhigh"] },
			"modelPolicy.chainOnly": ["bifrost/Opera/claude-fable-5-2", "bifrost/team-gateway/anthropic/claude-haiku-5-5"],
			"modelPolicy.routes": { worker1: "bifrost/team-gateway/" },
		});

	it("refuses every per-call path, by exact id, route form or role", () => {
		const policy = loadModelPolicy(settings());
		for (const path of ["task", "eval", "cli", "supervisor"] as const) {
			expect(checkModelSelection(policy, { path, model: "bifrost/Opera/claude-fable-5-2" })).toEqual({
				allowed: false,
				reason:
					"bifrost/Opera/claude-fable-5-2 is chain-only in modelPolicy (role values and fallbacks only, never a per-call pick)",
			});
		}
		// A chainOnly entry in route form names the canonical model.
		expect(checkModelSelection(policy, { path: "task", model: "anthropic/claude-haiku-5-5" }).allowed).toBe(false);
		expect(checkModelSelection(policy, resolvePolicySelection(settings(), "cli", "@memory")).allowed).toBe(false);
	});

	it("keeps role values and fallback targets running", () => {
		const policy = loadModelPolicy(settings());
		expect(checkModelSelection(policy, { path: "implicit", model: "bifrost/Opera/claude-fable-5-2" }).allowed).toBe(
			true,
		);
		expect(
			checkModelSelection(policy, {
				path: "fallback",
				model: "bifrost/team-gateway/anthropic/claude-haiku-5-5",
				effort: "xhigh",
			}),
		).toEqual({ allowed: true });
		expect(modelPolicyConfigWarnings(settings(), {})).toEqual([]);
	});
});

describe("Global policy writes", () => {
	it("stores a grant's efforts in policy order, and chain-only off drops every spelling of the model", () => {
		const settings = Settings.isolated();
		cfgModelPolicyRoutes.set(settings, { worker1: "bifrost/team-gateway/" });
		setModelPolicyGrant(settings, "anthropic/claude-haiku-5-5", ["xhigh", "low", "off"]);
		expect(cfgModelPolicyModels.get(settings)["anthropic/claude-haiku-5-5"]).toEqual(["off", "low", "xhigh"]);

		cfgModelPolicyChainOnly.set(settings, [
			"bifrost/team-gateway/anthropic/claude-haiku-5-5",
			"anthropic/claude-haiku-5-5",
			"bifrost/Opera/claude-fable-5-2",
		]);
		setModelPolicyChainOnly(settings, "anthropic/claude-haiku-5-5", false);
		expect(cfgModelPolicyChainOnly.get(settings)).toEqual(["bifrost/Opera/claude-fable-5-2"]);

		setModelPolicyGrant(settings, "anthropic/claude-haiku-5-5", undefined);
		expect(loadModelPolicy(settings).configured).toBe(false);
	});
});

describe("nearestPolicyEffort", () => {
	it("keeps a listed level, else the nearest below, else the lowest above", () => {
		expect(nearestPolicyEffort(["low", "xhigh"], "low")).toBe("low");
		expect(nearestPolicyEffort(["low", "xhigh"], "high")).toBe("low");
		expect(nearestPolicyEffort(["high", "xhigh"], "low")).toBe("high");
		expect(nearestPolicyEffort(["max"], "low")).toBe("max");
	});

	it("runs a default-effort-only model at its default and keeps non-effort selectors", () => {
		expect(nearestPolicyEffort([], "high")).toBeUndefined();
		expect(nearestPolicyEffort(["high"], "auto")).toBe("auto");
	});
});

describe("cliModelPolicyApplies", () => {
	const configured = { "modelPolicy.models": { "anthropic/claude-opus-5-5": ["high"] } };
	it("applies to agent children, everything under cli: all, and OMP_MODEL_POLICY=enforce", () => {
		const children = Settings.isolated(configured);
		expect(cliModelPolicyApplies(children, {})).toBe(false);
		expect(cliModelPolicyApplies(children, { PI_TOOL_CALL_ID: "call-1" })).toBe(true);
		expect(cliModelPolicyApplies(children, { OMP_MODEL_POLICY: "enforce" })).toBe(true);
		expect(cliModelPolicyApplies(Settings.isolated({ ...configured, "modelPolicy.cli": "all" }), {})).toBe(true);
		expect(
			cliModelPolicyApplies(Settings.isolated({ ...configured, "modelPolicy.cli": "off" }), {
				PI_TOOL_CALL_ID: "x",
			}),
		).toBe(false);
	});

	it("never applies while the policy is unconfigured or off", () => {
		expect(cliModelPolicyApplies(Settings.isolated(), { OMP_MODEL_POLICY: "enforce" })).toBe(false);
		expect(
			cliModelPolicyApplies(Settings.isolated({ ...configured, "modelPolicy.mode": "off" }), {
				OMP_MODEL_POLICY: "enforce",
			}),
		).toBe(false);
	});
});

describe("policy routes on bare selectors", () => {
	const chatModel = (provider: string, id: string) =>
		buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider,
			baseUrl: "https://gateway.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		});

	const gatewayOpus = chatModel("bifrost", "team-gateway/anthropic/claude-opus-5-5");
	const directOpus = chatModel("bifrost", "anthropic/claude-opus-5-5");
	const gatewaySwe = chatModel("bifrost", "team-gateway/devin/swe-2-1");
	const models = [gatewayOpus, directOpus, gatewaySwe];
	const registry = {
		getAll: () => models,
		getAvailable: () => models,
		hasProvider: (id: string) => id === "bifrost",
	} as unknown as ModelRegistry;
	const settings = () => Settings.isolated({ "modelPolicy.routes": { worker1: "bifrost/team-gateway/" } });

	it("binds a bare provider/id to its policy route, not a sibling route", () => {
		const resolved = resolveCliModel({
			cliModel: "anthropic/claude-opus-5-5",
			modelRegistry: registry,
			settings: settings(),
		});
		expect(resolved.model).toBe(gatewayOpus);
		expect(resolved.selector).toBe("bifrost/team-gateway/anthropic/claude-opus-5-5");
	});

	it("resolves a model that exists only under a route", () => {
		const resolved = resolveCliModel({ cliModel: "devin/swe-2-1", modelRegistry: registry, settings: settings() });
		expect(resolved.model).toBe(gatewaySwe);
		expect(resolved.selector).toBe("bifrost/team-gateway/devin/swe-2-1");
	});

	it("leaves a selector that already names a route alone", () => {
		const resolved = resolveCliModel({
			cliModel: "bifrost/anthropic/claude-opus-5-5",
			modelRegistry: registry,
			settings: settings(),
		});
		expect(resolved.model).toBe(directOpus);
	});
});
