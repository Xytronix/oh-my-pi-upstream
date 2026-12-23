import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { JSONC, YAML } from "bun";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import {
	JUDGMENT_API_PATHS,
	type JudgmentApi,
	type NativeJudgeRouteDraft,
	NativeJudgeRouteSavedError,
	validateNativeJudgeEndpointRoot,
	validateNativeJudgeProviderId,
} from "@oh-my-pi/pi-ai/judgment/native";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";

import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const PROVIDER = "native-editor-fixture";
const MODEL_ID = "catalog-model:high";
const WIRE_ID = "wire-model/original:high";
const TOKEN = "SYNTHETIC_NATIVE_EDITOR_TOKEN";
const NEW_MODEL_ID = "new-owner/native-judge:high";
const NATIVE_ROOTS: Record<JudgmentApi, string> = {
	typesafe: "http://127.0.0.1:9123/native",
	"openrouter-decisions": "https://native.invalid/api/alpha",
	"workers-ai-systemone": "https://api.cloudflare.com/client/v4/accounts/<account>/ai/run",
	"openai-decisions": "https://native.invalid/v1",
	"google-decisions": "https://native.invalid/v1beta",
	"liquid-systemone": "https://native.invalid/liquid",
	"nace-systemone": "https://native.invalid/nace",
	"ollama-systemone": "https://native.invalid/ollama",
	"stencil-systemone": "https://native.invalid/stencil",
	"subq-systemone": "https://native.invalid/subq",
};
const runtimeModel: NonNullable<ProviderConfigInput["models"]>[number] = {
	id: MODEL_ID,
	requestModelId: WIRE_ID,
	name: "Native editor fixture",
	reasoning: false,
	input: ["text"],
	supportsTools: true,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

function fixtureDocument() {
	return {
		fixtureRootField: { keep: true },
		providers: {
			[PROVIDER]: {
				baseUrl: "https://chat.invalid/v1",
				api: "openai-completions",
				apiKey: TOKEN,
				authHeader: true,
				headers: { "X-Provider-Fixture": "provider-value", "X-Secret-Fixture": "SYNTHETIC_HEADER_TOKEN" },
				fixtureProviderField: ["keep", "unchanged"],
				models: [
					{
						id: MODEL_ID,
						requestModelId: WIRE_ID,
						api: "openai-completions",
						supportsTools: true,
						reasoning: true,
						thinking: { mode: "effort", levels: ["low", "high"], defaultLevel: "high" },
						headers: { "X-Model-Fixture": "model-value" },
						fixtureModelField: { retain: 42 },
					},
					{ id: "chat-sibling", api: "openai-completions", supportsTools: true },
				],
				modelOverrides: { "chat-sibling": { name: "Unchanged chat sibling" } },
			},
			other: {
				baseUrl: "http://other.invalid",
				api: "openai-completions",
				auth: "none",
				models: [{ id: "other-model" }],
			},
		},
	};
}

describe("ModelRegistry native Judge route persistence", () => {
	let tempDir: string;
	let authPath: string;
	let authStorage: AuthStorage;
	let discoveryRequests: number;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = path.join(os.tmpdir(), `pi-native-editor-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authPath = path.join(tempDir, "auth.db");
		authStorage = await AuthStorage.create(authPath);
		await authStorage.credentials.set(PROVIDER, [{ type: "api_key", key: TOKEN }]);
		discoveryRequests = 0;
	});

	afterEach(() => {
		authStorage.close();
		resetSettingsForTest();
		removeSyncWithRetries(tempDir);
	});

	function registryAt(modelsPath: string, storage = authStorage): ModelRegistry {
		return new ModelRegistry(storage, modelsPath, {
			fetch: () => {
				discoveryRequests++;
				return Promise.reject(new Error("Network discovery is forbidden in native editor tests"));
			},
		});
	}

	function selected(registry: ModelRegistry): Model<Api> {
		const model = registry.find(PROVIDER, MODEL_ID);
		if (!model || model.id !== MODEL_ID || model.provider !== PROVIDER)
			throw new Error("Missing exact fixture model");
		return model;
	}

	function creationDraft(overrides: Partial<NativeJudgeRouteDraft> = {}): NativeJudgeRouteDraft {
		return {
			provider: PROVIDER,
			id: NEW_MODEL_ID,
			api: "typesafe",
			baseUrl: NATIVE_ROOTS.typesafe,
			...overrides,
		};
	}

	test("shares canonical provider and endpoint validation with native route callers", () => {
		expect(validateNativeJudgeProviderId(" new-native_provider ", [PROVIDER])).toBe("new-native_provider");
		expect(() => validateNativeJudgeProviderId("native-editor-fixture", ["Native-Editor-Fixture"])).toThrow();
		expect(() => validateNativeJudgeProviderId("constructor")).toThrow();
		for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
			expect(validateNativeJudgeEndpointRoot(api, ` ${NATIVE_ROOTS[api]}/ `, NEW_MODEL_ID)).toBe(NATIVE_ROOTS[api]);
		}
	});

	for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
		test(`creates an unknown ${api} model offline with minimal metadata and reusable stored auth`, async () => {
			const modelsPath = path.join(tempDir, "models.yml");
			const registry = registryAt(modelsPath);
			expect(registry.getProviderModels(PROVIDER)).toEqual([]);
			const credentials = authStorage.credentials.snapshot().credentials;
			const draft = creationDraft({
				api,
				baseUrl: ` ${NATIVE_ROOTS[api]}/ `,
				requestModelId: "wire-owner/family:stable",
				expectedResponseModelId: "producer/clef-3.2",
			});
			const saved = await registry.createNativeJudgeRoute(draft);
			const definition = {
				id: NEW_MODEL_ID,
				api,
				baseUrl: NATIVE_ROOTS[api],
				requestModelId: draft.requestModelId,
				expectedResponseModelId: draft.expectedResponseModelId,
				kind: "judge",
				supportsTools: false,
			};
			expect(YAML.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual({
				providers: { [PROVIDER]: { models: [definition] } },
			});
			expect(fs.statSync(modelsPath).mode & 0o777).toBe(0o600);
			expect(authStorage.credentials.snapshot().credentials).toEqual(credentials);
			expect(saved).toMatchObject({ ...definition, provider: PROVIDER, kind: "judge" });
			expect(saved.transport).toBeUndefined();
			expect(registry.find(PROVIDER, NEW_MODEL_ID)).toBe(saved);
			expect(await registry.getApiKey(saved)).toBe(TOKEN);
			expect(
				registry.getAvailable("all").some(model => model.provider === PROVIDER && model.id === NEW_MODEL_ID),
			).toBe(true);
			const freshAuth = await AuthStorage.create(authPath);
			await freshAuth.credentials.reload();
			try {
				const fresh = registryAt(modelsPath, freshAuth);
				const reloaded = fresh.find(PROVIDER, NEW_MODEL_ID);
				if (!reloaded) throw new Error("Missing newly declared native Judge model");
				expect(fresh.getError()).toBeUndefined();
				expect(reloaded).toMatchObject({ ...definition, provider: PROVIDER, kind: "judge" });
				expect(fresh.hasConfiguredAuthForProvider(PROVIDER)).toBe(true);
				expect(await fresh.getApiKey(reloaded)).toBe(TOKEN);
			} finally {
				freshAuth.close();
			}
			expect(discoveryRequests).toBe(0);
		});

		test(`edited ${api} routes use shared endpoint-root normalization and survive fresh reload`, async () => {
			const modelsPath = path.join(tempDir, "models.json");
			fs.writeFileSync(modelsPath, JSON.stringify(fixtureDocument()));
			const registry = registryAt(modelsPath);
			const saved = await registry.saveNativeJudgeRoute(selected(registry), api, ` ${NATIVE_ROOTS[api]}/// `);
			expect(saved.baseUrl).toBe(NATIVE_ROOTS[api]);
			expect(saved.api).toBe(api);
			const fresh = registryAt(modelsPath);
			expect(fresh.getError()).toBeUndefined();
			expect(selected(fresh)).toMatchObject({
				api,
				baseUrl: NATIVE_ROOTS[api],
				requestModelId: WIRE_ID,
				kind: "judge",
				supportsTools: false,
			});
			expect(await fresh.getApiKey(selected(fresh))).toBe(TOKEN);
			expect(discoveryRequests).toBe(0);
		});
	}

	test("does not invent provider defaults, optional identities, or keyless authentication", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const registry = registryAt(modelsPath);
		const draft = creationDraft({ provider: "native-unconfigured-provider" });
		const saved = await registry.createNativeJudgeRoute(draft);
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual({
			providers: {
				[draft.provider]: {
					models: [{ id: draft.id, api: draft.api, baseUrl: draft.baseUrl, kind: "judge", supportsTools: false }],
				},
			},
		});
		expect(saved.requestModelId).toBeUndefined();
		expect(saved.expectedResponseModelId).toBeUndefined();
		expect(registry.hasConfiguredAuthForProvider(draft.provider)).toBe(false);
		expect(await registry.getApiKey(saved)).toBeUndefined();
		expect(registry.getAvailable("all").some(model => model.provider === draft.provider)).toBe(false);
		const fresh = registryAt(modelsPath);
		expect(fresh.find(draft.provider, draft.id)).toMatchObject({
			api: draft.api,
			kind: "judge",
			supportsTools: false,
		});
		expect(fresh.hasConfiguredAuthForProvider(draft.provider)).toBe(false);
		expect(discoveryRequests).toBe(0);
	});

	for (const extension of ["json", "jsonc", "yml"] as const) {
		test(`creation preserves provider defaults, discovery, credentials, siblings and overrides in ${extension}`, async () => {
			const modelsPath = path.join(tempDir, `models.${extension}`);
			const original = fixtureDocument();
			Object.assign(original.providers[PROVIDER], {
				transport: "pi-native",
				discovery: { type: "openai-models-list", injectV1: false },
			});
			Object.assign(original.providers[PROVIDER].modelOverrides, {
				[NEW_MODEL_ID]: {
					name: "Preserved override name",
					api: "openai-completions",
					supportsTools: true,
					maxTokens: 2048,
					headers: { "X-New-Override": "preserved" },
					fixtureOverrideField: { retain: true },
				},
			});
			fs.writeFileSync(modelsPath, extension === "yml" ? YAML.stringify(original) : JSON.stringify(original));
			const registry = registryAt(modelsPath);
			const credentials = authStorage.credentials.snapshot().credentials;
			const draft = creationDraft({
				requestModelId: "nested/wire:high",
				expectedResponseModelId: "nested/producer",
			});
			const saved = await registry.createNativeJudgeRoute(draft);
			const definition = {
				id: draft.id,
				api: draft.api,
				baseUrl: draft.baseUrl,
				kind: "judge",
				supportsTools: false,
				requestModelId: draft.requestModelId,
				expectedResponseModelId: draft.expectedResponseModelId,
			};
			const expected = {
				...original,
				providers: {
					...original.providers,
					[PROVIDER]: {
						...original.providers[PROVIDER],
						models: [...original.providers[PROVIDER].models, definition],
					},
				},
			};
			const content = fs.readFileSync(modelsPath, "utf-8");
			expect(extension === "yml" ? YAML.parse(content) : JSONC.parse(content)).toEqual(expected);
			expect(authStorage.credentials.snapshot().credentials).toEqual(credentials);
			expect(saved).toMatchObject({
				...definition,
				kind: "judge",
				name: "Preserved override name",
				maxTokens: 2048,
			});
			expect(saved.transport).toBeUndefined();
			expect(await registry.getApiKey(saved)).toBe(TOKEN);
			expect(await registry.resolveModelHeaders(saved)).toMatchObject({
				"X-Provider-Fixture": "provider-value",
				"X-New-Override": "preserved",
			});
			expect(selected(registry)).toMatchObject({
				api: "openai-completions",
				baseUrl: original.providers[PROVIDER].baseUrl,
				transport: "pi-native",
				requestModelId: WIRE_ID,
			});
			const fresh = registryAt(modelsPath);
			expect(fresh.getError()).toBeUndefined();
			expect(fresh.find(PROVIDER, draft.id)).toMatchObject({ ...definition, kind: "judge" });
			expect(fresh.find(PROVIDER, "chat-sibling")).toMatchObject({
				name: "Unchanged chat sibling",
				api: "openai-completions",
				transport: "pi-native",
			});
			expect(discoveryRequests).toBe(0);
		});
	}

	test("rejects unsafe, noncanonical, reserved, and invalid model IDs before changing metadata", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = JSON.stringify(fixtureDocument());
		fs.writeFileSync(modelsPath, original);
		const registry = registryAt(modelsPath);
		for (const provider of [
			"",
			" ",
			"Native-Provider",
			"bad provider",
			"bad/provider",
			"bad:provider",
			".bad",
			"bad.",
			"-bad",
			"bad-",
			"bad--provider",
			"bad__provider",
			"__proto__",
			"constructor",
			"prototype",
			"toString",
			"tostring",
			"default",
			"inherit",
		]) {
			await expect(registry.createNativeJudgeRoute(creationDraft({ provider }))).rejects.toThrow();
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		}
		for (const id of [
			"",
			" ",
			"bad model",
			"bad\u0000model",
			"/nested/model",
			"nested/model/",
			"nested//model",
			"nested/./model",
			"nested/../model",
			"bad\\model",
			"bad?model",
			"bad#model",
		]) {
			await expect(registry.createNativeJudgeRoute(creationDraft({ id }))).rejects.toThrow();
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		}
		expect(discoveryRequests).toBe(0);
	});

	test("rejects unsupported APIs, invalid/full roots and empty optional identities without writes", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = JSON.stringify(fixtureDocument());
		fs.writeFileSync(modelsPath, original);
		const registry = registryAt(modelsPath);
		for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
			for (const baseUrl of [
				"",
				"/relative",
				"ftp://native.invalid",
				"https:native.invalid",
				"https://user:password@native.invalid",
				"https://@native.invalid",
				"https://native.invalid?secret=token",
				"https://native.invalid?",
				"https://native.invalid#fragment",
				"https://native.invalid#",
				"https://native.invalid/pre\nfix",
				"https://native.invalid/%zz",
				"https://native.invalid/%00",
				"https://native.invalid/v1/systemone/",
				"https://native.invalid/v1%2fsystemone",
				"https://native.invalid/api/alpha/decisions",
				"https://native.invalid/v1/decisions/",
				"https://native.invalid/{model}",
			]) {
				await expect(registry.createNativeJudgeRoute(creationDraft({ api, baseUrl }))).rejects.toThrow();
				expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
			}
		}
		for (const baseUrl of [
			"https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clef",
			"https://worker.invalid/custom/wire-owner/family:stable",
		]) {
			await expect(
				registry.createNativeJudgeRoute(
					creationDraft({ api: "workers-ai-systemone", baseUrl, requestModelId: "wire-owner/family:stable" }),
				),
			).rejects.toThrow();
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		}
		await expect(
			registry.createNativeJudgeRoute(creationDraft({ api: "openai-completions" as JudgmentApi })),
		).rejects.toThrow();
		for (const identity of ["", " \t "]) {
			await expect(registry.createNativeJudgeRoute(creationDraft({ requestModelId: identity }))).rejects.toThrow();
			await expect(
				registry.createNativeJudgeRoute(creationDraft({ expectedResponseModelId: identity })),
			).rejects.toThrow();
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		}
		expect(discoveryRequests).toBe(0);
	});

	test("checks provider capitalization against credentials and the latest locked document", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const registry = registryAt(modelsPath);
		await authStorage.credentials.set("Native-Credential-Only", [{ type: "api_key", key: TOKEN }]);
		await expect(
			registry.createNativeJudgeRoute(creationDraft({ provider: "native-credential-only" })),
		).rejects.toThrow("collides");
		expect(fs.existsSync(modelsPath)).toBe(false);
		const original = JSON.stringify({
			...fixtureDocument(),
			providers: {
				...fixtureDocument().providers,
				"Native-Disk-Only": { headers: { "X-Existing": "preserved" } },
			},
		});
		fs.writeFileSync(modelsPath, original);
		await expect(registry.createNativeJudgeRoute(creationDraft({ provider: "native-disk-only" }))).rejects.toThrow(
			"collides",
		);
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		expect(discoveryRequests).toBe(0);
	});

	test("rejects exact catalog conflicts and duplicate declarations added after registry loading", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = JSON.stringify(fixtureDocument());
		fs.writeFileSync(modelsPath, original);
		const registry = registryAt(modelsPath);
		await expect(registry.createNativeJudgeRoute(creationDraft({ id: MODEL_ID }))).rejects.toThrow("already exists");
		const bundled = registry.getProviderModels("openai")[0];
		if (!bundled) throw new Error("Missing bundled OpenAI catalog fixture");
		await expect(
			registry.createNativeJudgeRoute(creationDraft({ provider: bundled.provider, id: bundled.id })),
		).rejects.toThrow("already exists");
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		const duplicate = fixtureDocument();
		const definition = {
			id: NEW_MODEL_ID,
			api: "typesafe",
			baseUrl: NATIVE_ROOTS.typesafe,
			kind: "judge",
			supportsTools: false,
		};
		duplicate.providers[PROVIDER].models.push(definition, definition);
		const content = JSON.stringify(duplicate);
		fs.writeFileSync(modelsPath, content);
		await expect(registry.createNativeJudgeRoute(creationDraft())).rejects.toThrow("duplicate declarations");
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(content);
		expect(discoveryRequests).toBe(0);
	});

	test("exact persisted native retries reload without rewriting; different identities/routes conflict", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const registry = registryAt(modelsPath);
		const draft = creationDraft({ requestModelId: "wire/selector", expectedResponseModelId: "producer/model" });
		await registry.createNativeJudgeRoute(draft);
		const content = fs.readFileSync(modelsPath, "utf-8");
		const inode = fs.statSync(modelsPath).ino;
		const fresh = registryAt(modelsPath);
		const retry = await fresh.createNativeJudgeRoute(draft);
		expect(await fresh.getApiKey(retry)).toBe(TOKEN);
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(content);
		expect(fs.statSync(modelsPath).ino).toBe(inode);
		for (const change of [
			{ api: "openai-decisions" as JudgmentApi },
			{ baseUrl: "https://other-native.invalid/root" },
			{ requestModelId: "wire/different" },
			{ expectedResponseModelId: "producer/different" },
		]) {
			await expect(fresh.createNativeJudgeRoute({ ...draft, ...change })).rejects.toThrow("different route");
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(content);
		}
		expect(discoveryRequests).toBe(0);
	});

	test("marks durable metadata when offline refresh fails and permits an exact no-write retry", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const registry = registryAt(modelsPath);
		const refresh = registry.refresh.bind(registry);
		registry.refresh = async () => {
			throw new Error("Synthetic offline refresh failure");
		};
		let failure: unknown;
		try {
			await registry.createNativeJudgeRoute(creationDraft());
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(NativeJudgeRouteSavedError);
		expect(failure).toMatchObject({ nativeJudgeRouteSaved: true });
		expect(String(failure)).toContain("was saved");
		const content = fs.readFileSync(modelsPath, "utf-8");
		const inode = fs.statSync(modelsPath).ino;
		registry.refresh = refresh;
		const saved = await registry.createNativeJudgeRoute(creationDraft());
		expect(saved).toMatchObject({ provider: PROVIDER, id: NEW_MODEL_ID, api: "typesafe", kind: "judge" });
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(content);
		expect(fs.statSync(modelsPath).ino).toBe(inode);
		expect(discoveryRequests).toBe(0);
	});

	test("marks persisted verification failures without constructing a substitute Model", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const registry = registryAt(modelsPath);
		const getProviderModels = registry.getProviderModels.bind(registry);
		registry.getProviderModels = () => [];
		await expect(registry.createNativeJudgeRoute(creationDraft())).rejects.toBeInstanceOf(NativeJudgeRouteSavedError);
		const content = fs.readFileSync(modelsPath, "utf-8");
		registry.getProviderModels = getProviderModels;
		const saved = await registry.createNativeJudgeRoute(creationDraft());
		expect(await registry.getApiKey(saved)).toBe(TOKEN);
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(content);
		expect(discoveryRequests).toBe(0);
	});

	test("concurrent creations preserve sibling additions under the physical configuration lock", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = fixtureDocument();
		fs.writeFileSync(modelsPath, JSON.stringify(original));
		const first = registryAt(modelsPath);
		const second = registryAt(modelsPath);
		await Promise.all([
			first.createNativeJudgeRoute(creationDraft({ id: "parallel/first" })),
			second.createNativeJudgeRoute(creationDraft({ id: "parallel/second", api: "openai-decisions" })),
		]);
		const firstDefinition = {
			id: "parallel/first",
			api: "typesafe",
			baseUrl: NATIVE_ROOTS.typesafe,
			kind: "judge",
			supportsTools: false,
		};
		const secondDefinition = {
			id: "parallel/second",
			api: "openai-decisions",
			baseUrl: NATIVE_ROOTS.typesafe,
			kind: "judge",
			supportsTools: false,
		};
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toHaveProperty(
			`providers.${PROVIDER}.models`,
			expect.arrayContaining([...original.providers[PROVIDER].models, firstDefinition, secondDefinition]),
		);
		const fresh = registryAt(modelsPath);
		expect(fresh.getProviderModels(PROVIDER)).toHaveLength(original.providers[PROVIDER].models.length + 2);
		expect(fresh.find(PROVIDER, "parallel/first")).toMatchObject(firstDefinition);
		expect(fresh.find(PROVIDER, "parallel/second")).toMatchObject(secondDefinition);
		expect(discoveryRequests).toBe(0);
	});

	test("concurrent conflicting exact IDs admit one declaration rather than duplicating or overwriting it", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const outcomes = await Promise.allSettled([
			registryAt(modelsPath).createNativeJudgeRoute(creationDraft({ baseUrl: "https://native.invalid/first" })),
			registryAt(modelsPath).createNativeJudgeRoute(creationDraft({ baseUrl: "https://native.invalid/second" })),
		]);
		expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
		expect(outcomes.filter(outcome => outcome.status === "rejected")).toHaveLength(1);
		const created = outcomes.find(outcome => outcome.status === "fulfilled");
		if (!created || created.status !== "fulfilled") throw new Error("Missing successful concurrent creation");
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toHaveProperty(`providers.${PROVIDER}.models`, [
			{
				id: NEW_MODEL_ID,
				api: "typesafe",
				baseUrl: created.value.baseUrl,
				kind: "judge",
				supportsTools: false,
			},
		]);
		expect(discoveryRequests).toBe(0);
	});

	test("creation retains a YAML fallback symlink and writes only its physical target", async () => {
		const modelsPath = path.join(tempDir, "models.yml");
		const yamlPath = path.join(tempDir, "models.yaml");
		const target = path.join(tempDir, "model-document.dat");
		const original = fixtureDocument();
		fs.writeFileSync(target, YAML.stringify(original));
		fs.symlinkSync(path.basename(target), yamlPath);
		await registryAt(modelsPath).createNativeJudgeRoute(creationDraft());
		expect(fs.lstatSync(yamlPath).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(yamlPath)).toBe(path.basename(target));
		expect(fs.existsSync(modelsPath)).toBe(false);
		expect(YAML.parse(fs.readFileSync(target, "utf-8"))).toHaveProperty(`providers.${PROVIDER}.models`, [
			...original.providers[PROVIDER].models,
			{ id: NEW_MODEL_ID, api: "typesafe", baseUrl: NATIVE_ROOTS.typesafe, kind: "judge", supportsTools: false },
		]);
		expect(registryAt(modelsPath).find(PROVIDER, NEW_MODEL_ID)?.kind).toBe("judge");
		expect(discoveryRequests).toBe(0);
	});

	test("creation preserves malformed configurations and never leaks their credential values", async () => {
		for (const [extension, malformed] of [
			["json", '{"providers":{"private":{"apiKey":"SYNTHETIC_DO_NOT_PRINT"}}'],
			["yaml", "providers:\n  private:\n    apiKey: SYNTHETIC_DO_NOT_PRINT\n  [broken"],
			["jsonc", JSON.stringify({ providers: { private: { apiKey: ["SYNTHETIC_DO_NOT_PRINT"] } } })],
		] as const) {
			const modelsPath = path.join(tempDir, `invalid-create.${extension}`);
			const registry = registryAt(modelsPath);
			fs.writeFileSync(modelsPath, malformed);
			let failure: unknown;
			try {
				await registry.createNativeJudgeRoute(creationDraft());
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(Error);
			expect(failure).not.toBeInstanceOf(NativeJudgeRouteSavedError);
			expect(String(failure)).not.toContain("SYNTHETIC_DO_NOT_PRINT");
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(malformed);
		}
		expect(fs.readdirSync(tempDir).some(name => name.endsWith(".tmp"))).toBe(false);
		expect(discoveryRequests).toBe(0);
	});

	test("refuses native creation in gateway mode without changing local configuration", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = JSON.stringify(fixtureDocument());
		fs.writeFileSync(modelsPath, original);
		const registry = new ModelRegistry(authStorage, modelsPath, { ignoreLocalModelConfig: true });
		await expect(registry.createNativeJudgeRoute(creationDraft())).rejects.toThrow("gateway mode");
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
	});

	for (const extension of ["json", "jsonc", "yml"] as const) {
		test(`preserves declarations, raw effort metadata and authentication in ${extension}`, async () => {
			const modelsPath = path.join(tempDir, `models.${extension}`);
			const original = fixtureDocument();
			fs.writeFileSync(modelsPath, extension === "yml" ? YAML.stringify(original) : JSON.stringify(original));
			const registry = registryAt(modelsPath);
			const before = selected(registry);
			const refreshed = await registry.saveNativeJudgeRoute(before, "typesafe", "http://127.0.0.1:9123/native");
			const expected = fixtureDocument();
			Object.assign(expected.providers[PROVIDER].models[0]!, {
				api: "typesafe",
				baseUrl: "http://127.0.0.1:9123/native",
				supportsTools: false,
			});
			const content = fs.readFileSync(modelsPath, "utf-8");
			expect(extension === "yml" ? YAML.parse(content) : JSONC.parse(content)).toEqual(expected);
			expect(refreshed).not.toBe(before);
			expect(before.api).toBe("openai-completions");
			expect(before.baseUrl).toBe(original.providers[PROVIDER].baseUrl);
			expect(before.transport).toBeUndefined();
			expect(refreshed).toMatchObject({
				id: MODEL_ID,
				provider: PROVIDER,
				requestModelId: WIRE_ID,
				kind: "judge",
				supportsTools: false,
			});
			expect(registry.find(PROVIDER, MODEL_ID)).toBe(refreshed);
			expect(await registry.getApiKey(refreshed)).toBe(TOKEN);
			expect(await registry.resolveModelHeaders(refreshed)).toMatchObject({
				"X-Provider-Fixture": "provider-value",
				"X-Model-Fixture": "model-value",
			});
			expect(fs.statSync(modelsPath).mode & 0o777).toBe(0o600);
			expect(discoveryRequests).toBe(0);
		});
	}

	for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
		for (const kind of ["chat", "tiny"] as const) {
			for (const overrideMode of ["none", "inherited-api", "explicit-api"] as const) {
				test(`converts explicit ${kind} kind to ${api} with ${overrideMode} override`, async () => {
					const modelsPath = path.join(tempDir, "models.json");
					const original = fixtureDocument();
					Object.assign(original.providers[PROVIDER].models[0]!, { kind });
					const overrideMetadata = {
						name: "Retained override name",
						maxTokens: 2048,
						headers: { "X-Override-Fixture": "override-value" },
						fixtureOverrideField: { retain: true },
					};
					if (overrideMode !== "none") {
						Object.assign(original.providers[PROVIDER].modelOverrides, {
							[MODEL_ID]: {
								...overrideMetadata,
								kind,
								...(overrideMode === "explicit-api" ? { api: "openai-completions", supportsTools: true } : {}),
							},
						});
					}
					fs.writeFileSync(modelsPath, JSON.stringify(original));
					const registry = registryAt(modelsPath);
					expect(registry.getError()).toBeUndefined();
					const before = selected(registry);
					expect(before.kind).toBe(kind);
					const nativeRoute = { api, baseUrl: "http://127.0.0.1:9123/native", supportsTools: false };
					const refreshed = await registry.saveNativeJudgeRoute(before, api, nativeRoute.baseUrl);
					const expected = fixtureDocument();
					Object.assign(expected.providers[PROVIDER].models[0]!, nativeRoute);
					if (overrideMode !== "none") {
						Object.assign(expected.providers[PROVIDER].modelOverrides, {
							[MODEL_ID]: {
								...overrideMetadata,
								...(overrideMode === "explicit-api" ? { api, supportsTools: false } : {}),
							},
						});
					}
					expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual(expected);
					expect(registry.getError()).toBeUndefined();
					expect(refreshed).toMatchObject({ ...nativeRoute, kind: "judge", requestModelId: WIRE_ID });
					expect(before.kind).toBe(kind);
					expect(await registry.getApiKey(refreshed)).toBe(TOKEN);
					expect(await registry.resolveModelHeaders(refreshed)).toMatchObject({
						"X-Provider-Fixture": "provider-value",
						"X-Model-Fixture": "model-value",
						...(overrideMode === "none" ? {} : overrideMetadata.headers),
					});
					const fresh = registryAt(modelsPath);
					expect(fresh.getError()).toBeUndefined();
					expect(selected(fresh)).toMatchObject({ ...nativeRoute, kind: "judge", requestModelId: WIRE_ID });
					expect(discoveryRequests).toBe(0);
				});
			}
		}
	}

	test("preserves compatible explicit Judge kinds when switching native protocols", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = fixtureDocument();
		Object.assign(original.providers[PROVIDER].models[0]!, {
			api: "typesafe",
			baseUrl: "http://127.0.0.1:9123/original",
			kind: "judge",
			supportsTools: false,
		});
		const override = { api: "typesafe", kind: "judge", name: "Retained Judge name" };
		Object.assign(original.providers[PROVIDER].modelOverrides, { [MODEL_ID]: override });
		fs.writeFileSync(modelsPath, JSON.stringify(original));
		const registry = registryAt(modelsPath);
		const nativeRoute = { api: "openrouter-decisions", baseUrl: "http://127.0.0.1:9123/updated" } as const;
		const refreshed = await registry.saveNativeJudgeRoute(selected(registry), nativeRoute.api, nativeRoute.baseUrl);
		Object.assign(original.providers[PROVIDER].models[0]!, nativeRoute);
		override.api = nativeRoute.api;
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual(original);
		expect(refreshed).toMatchObject({ ...nativeRoute, kind: "judge", supportsTools: false, name: override.name });
		expect(registryAt(modelsPath).getError()).toBeUndefined();
		expect(discoveryRequests).toBe(0);
	});

	test("migrates the selected retired-variant override without editing unrelated models", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const provider = "devin";
		const modelId = "gemini-3-5-flash";
		const retiredId = "gemini-3-5-flash-high";
		const overrideMetadata = { name: "Retained variant name", headers: { "X-Variant-Fixture": "variant-value" } };
		const providerConfig = {
			api: "openai-completions",
			baseUrl: "https://chat.invalid/v1",
			apiKey: TOKEN,
			models: [{ id: modelId, api: "openai-completions", supportsTools: true }],
			modelOverrides: { [retiredId]: { ...overrideMetadata, api: "openai-completions", kind: "tiny" } },
		};
		const original = fixtureDocument();
		Object.assign(original.providers, { [provider]: providerConfig });
		fs.writeFileSync(modelsPath, JSON.stringify(original));
		const registry = registryAt(modelsPath);
		const before = registry.find(provider, modelId);
		if (!before || before.id !== modelId) throw new Error("Missing collapsed variant fixture");
		expect(before.kind).toBe("tiny");
		const nativeRoute = { api: "typesafe", baseUrl: "http://127.0.0.1:9123/native", supportsTools: false } as const;
		const refreshed = await registry.saveNativeJudgeRoute(before, nativeRoute.api, nativeRoute.baseUrl);
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual({
			...original,
			providers: {
				...original.providers,
				[provider]: {
					...providerConfig,
					models: [
						{
							id: modelId,
							...nativeRoute,
							...(before.requestModelId !== undefined ? { requestModelId: before.requestModelId } : {}),
						},
					],
					modelOverrides: { [retiredId]: { ...overrideMetadata, api: nativeRoute.api } },
				},
			},
		});
		expect(refreshed).toMatchObject({ ...nativeRoute, kind: "judge", name: overrideMetadata.name });
		const fresh = registryAt(modelsPath);
		expect(fresh.getError()).toBeUndefined();
		expect(fresh.find(provider, modelId)).toMatchObject({ ...nativeRoute, kind: "judge" });
		expect(discoveryRequests).toBe(0);
	});

	test("answers a matching wildcard override in the model's own entry and leaves the wildcard to its other models", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = fixtureDocument();
		original.providers[PROVIDER].models.push({ id: "catalog-other", api: "openai-completions", supportsTools: true });
		Object.assign(original.providers[PROVIDER].modelOverrides, {
			"catalog-*": { api: "openai-completions", supportsTools: true, maxTokens: 2048 },
		});
		fs.writeFileSync(modelsPath, JSON.stringify(original));
		const registry = registryAt(modelsPath);
		const nativeRoute = { api: "typesafe", baseUrl: "http://127.0.0.1:9123/native", supportsTools: false } as const;
		const refreshed = await registry.saveNativeJudgeRoute(selected(registry), nativeRoute.api, nativeRoute.baseUrl);
		const expected = structuredClone(original);
		Object.assign(expected.providers[PROVIDER].models[0]!, nativeRoute);
		Object.assign(expected.providers[PROVIDER].modelOverrides, {
			[MODEL_ID]: { api: nativeRoute.api, supportsTools: false },
		});
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual(expected);
		expect(refreshed).toMatchObject({ ...nativeRoute, kind: "judge", maxTokens: 2048 });
		const fresh = registryAt(modelsPath);
		expect(fresh.getError()).toBeUndefined();
		expect(selected(fresh)).toMatchObject({ ...nativeRoute, kind: "judge" });
		expect(fresh.find(PROVIDER, "catalog-other")).toMatchObject({ api: "openai-completions", supportsTools: true });
		expect(discoveryRequests).toBe(0);
	});

	test("migrates the model's own override when a wildcard override layers under it", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = fixtureDocument();
		Object.assign(original.providers[PROVIDER].modelOverrides, {
			"catalog-*": { maxTokens: 2048 },
			[MODEL_ID]: { api: "openai-completions", kind: "tiny", name: "Retained own name" },
		});
		fs.writeFileSync(modelsPath, JSON.stringify(original));
		const registry = registryAt(modelsPath);
		const nativeRoute = { api: "typesafe", baseUrl: "http://127.0.0.1:9123/native", supportsTools: false } as const;
		const refreshed = await registry.saveNativeJudgeRoute(selected(registry), nativeRoute.api, nativeRoute.baseUrl);
		const expected = structuredClone(original);
		Object.assign(expected.providers[PROVIDER].models[0]!, nativeRoute);
		Object.assign(expected.providers[PROVIDER].modelOverrides, {
			[MODEL_ID]: { api: nativeRoute.api, name: "Retained own name" },
		});
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual(expected);
		expect(refreshed).toMatchObject({ ...nativeRoute, kind: "judge", name: "Retained own name", maxTokens: 2048 });
		expect(registryAt(modelsPath).getError()).toBeUndefined();
		expect(discoveryRequests).toBe(0);
	});

	test("writes the YAML fallback's physical target without replacing its symlink", async () => {
		const ymlPath = path.join(tempDir, "models.yml");
		const yamlPath = path.join(tempDir, "models.yaml");
		const target = path.join(tempDir, "model-document.data");
		fs.writeFileSync(target, YAML.stringify(fixtureDocument()));
		fs.symlinkSync(path.basename(target), yamlPath);
		const registry = registryAt(ymlPath);
		await registry.saveNativeJudgeRoute(selected(registry), "openrouter-decisions", "http://127.0.0.1:9123/root");
		expect(fs.lstatSync(yamlPath).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(yamlPath)).toBe(path.basename(target));
		expect(fs.existsSync(ymlPath)).toBe(false);
		expect(YAML.parse(fs.readFileSync(target, "utf-8"))).toHaveProperty(
			`providers.${PROVIDER}.models.0.api`,
			"openrouter-decisions",
		);
		expect(registryAt(ymlPath).getError()).toBeUndefined();
		expect(discoveryRequests).toBe(0);
	});

	test("creates a minimal declaration in a missing active-profile file and reuses stored credentials", async () => {
		const modelsPath = path.join(tempDir, "models.yml");
		const registry = registryAt(modelsPath);
		registry.registerProvider(
			PROVIDER,
			{
				baseUrl: "https://chat.invalid/v1",
				apiKey: TOKEN,
				api: "openai-completions",
				models: [{ ...runtimeModel, expectedResponseModelId: "jev-concrete-producer" }],
			},
			"test://native-editor",
		);
		const saved = await registry.saveNativeJudgeRoute(selected(registry), "typesafe", "http://127.0.0.1:9123/native");
		expect(YAML.parse(fs.readFileSync(modelsPath, "utf-8"))).toEqual({
			providers: {
				[PROVIDER]: {
					models: [
						{
							id: MODEL_ID,
							requestModelId: WIRE_ID,
							expectedResponseModelId: "jev-concrete-producer",
							api: "typesafe",
							baseUrl: saved.baseUrl,
							supportsTools: false,
						},
					],
				},
			},
		});
		const freshAuth = await AuthStorage.create(authPath);
		await freshAuth.credentials.reload();
		try {
			const fresh = registryAt(modelsPath, freshAuth);
			expect(fresh.getError()).toBeUndefined();
			expect(fresh.hasConfiguredAuthForProvider(PROVIDER)).toBe(true);
			expect(await fresh.getApiKey(selected(fresh))).toBe(TOKEN);
			expect(selected(fresh)).toMatchObject({
				requestModelId: WIRE_ID,
				expectedResponseModelId: "jev-concrete-producer",
				api: "typesafe",
				supportsTools: false,
			});
		} finally {
			freshAuth.close();
		}
		expect(discoveryRequests).toBe(0);
	});

	for (const api of Object.keys(JUDGMENT_API_PATHS) as JudgmentApi[]) {
		test(`new ${api} declarations override only native route metadata after runtime/gateway projection`, async () => {
			const modelsPath = path.join(tempDir, "models.json");
			const original = fixtureDocument();
			original.providers[PROVIDER].models.shift();
			Object.assign(original.providers[PROVIDER], {
				baseUrl: "https://gateway.invalid/chat",
				transport: "pi-native",
			});
			fs.writeFileSync(modelsPath, JSON.stringify(original));
			const registry = registryAt(modelsPath);
			registry.registerProvider(
				PROVIDER,
				{
					baseUrl: "https://gateway.invalid/chat",
					apiKey: TOKEN,
					api: "openai-completions",
					transport: "pi-native",
					models: [{ ...runtimeModel, headers: { "X-Model-Fixture": "runtime-model-value" } }],
				},
				"test://native-editor",
			);
			const root = "https://native.invalid/prefix";
			const before = selected(registry);
			const beforeHeaders = await registry.resolveModelHeaders(before);
			const refreshed = await registry.saveNativeJudgeRoute(before, api, root);
			expect(refreshed).toMatchObject({
				id: MODEL_ID,
				requestModelId: WIRE_ID,
				api,
				baseUrl: root,
				kind: "judge",
				supportsTools: false,
			});
			expect(refreshed.transport).toBeUndefined();
			expect(before).toMatchObject({
				api: "openai-completions",
				baseUrl: "https://gateway.invalid/chat",
				transport: "pi-native",
			});
			expect(await registry.resolveModelHeaders(refreshed)).toEqual(beforeHeaders);
			expect(registry.find(PROVIDER, "chat-sibling")).toMatchObject({
				api: "openai-completions",
				baseUrl: original.providers[PROVIDER].baseUrl,
				transport: "pi-native",
			});
			const saved = JSONC.parse(fs.readFileSync(modelsPath, "utf-8"));
			expect(saved).toHaveProperty(`providers.${PROVIDER}.models`, [
				...original.providers[PROVIDER].models,
				{ id: MODEL_ID, requestModelId: WIRE_ID, api, baseUrl: root, supportsTools: false },
			]);
			const fresh = registryAt(modelsPath);
			expect(selected(fresh)).toMatchObject({
				id: MODEL_ID,
				requestModelId: WIRE_ID,
				api,
				baseUrl: root,
				kind: "judge",
				supportsTools: false,
			});
			expect(fresh.find(PROVIDER, "chat-sibling")).toMatchObject({
				api: "openai-completions",
				baseUrl: original.providers[PROVIDER].baseUrl,
				transport: "pi-native",
			});
			expect(discoveryRequests).toBe(0);
		});
	}

	test("concurrent saves reread the locked document rather than losing sibling edits", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify(fixtureDocument()));
		const registry = registryAt(modelsPath);
		const sibling = registry.find(PROVIDER, "chat-sibling");
		if (!sibling) throw new Error("Missing sibling fixture");
		await Promise.all([
			registry.saveNativeJudgeRoute(selected(registry), "typesafe", "http://127.0.0.1:9123/first"),
			registry.saveNativeJudgeRoute(sibling, "openrouter-decisions", "http://127.0.0.1:9123/second"),
		]);
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toMatchObject({
			providers: {
				[PROVIDER]: {
					models: [
						{ id: MODEL_ID, api: "typesafe", baseUrl: "http://127.0.0.1:9123/first" },
						{ id: "chat-sibling", api: "openrouter-decisions", baseUrl: "http://127.0.0.1:9123/second" },
					],
				},
			},
		});
		expect(discoveryRequests).toBe(0);
	});

	test("malformed parser/schema inputs remain untouched and their secrets are not included in errors", async () => {
		for (const [extension, malformed] of [
			["json", '{"providers":{"private":{"apiKey":"SYNTHETIC_DO_NOT_PRINT"}}'],
			["yaml", "providers:\n  private:\n    apiKey: SYNTHETIC_DO_NOT_PRINT\n  [broken"],
			["jsonc", JSON.stringify({ providers: { private: { apiKey: ["SYNTHETIC_DO_NOT_PRINT"] } } })],
		] as const) {
			const modelsPath = path.join(tempDir, `invalid.${extension}`);
			fs.writeFileSync(
				modelsPath,
				extension === "yaml" ? YAML.stringify(fixtureDocument()) : JSON.stringify(fixtureDocument()),
			);
			const registry = registryAt(modelsPath);
			const model = selected(registry);
			fs.writeFileSync(modelsPath, malformed);
			let failure: unknown;
			try {
				await registry.saveNativeJudgeRoute(model, "typesafe", "http://127.0.0.1:9123/native");
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(Error);

			expect(String(failure)).not.toContain("SYNTHETIC_DO_NOT_PRINT");

			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(malformed);
		}
		expect(fs.readdirSync(tempDir).some(name => name.endsWith(".tmp"))).toBe(false);
		expect(discoveryRequests).toBe(0);
	});

	test("rejects unsupported protocols, invalid roots, unknown exact IDs, and duplicate declarations before writing", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = JSON.stringify(fixtureDocument());
		fs.writeFileSync(modelsPath, original);
		const registry = registryAt(modelsPath);
		const model = selected(registry);
		for (const root of [
			"",
			"/relative",
			"ftp://native.invalid",
			"https://user:password@native.invalid",
			"https://native.invalid?secret=token",
			"https://native.invalid#fragment",
			"https://native.invalid/v1/systemone/",
			"https://native.invalid/v1%2fsystemone",
			"https://native.invalid/api/alpha/decisions",
			"https://native.invalid/v1/decisions/",
			"https://native.invalid/{model}",
		]) {
			await expect(registry.saveNativeJudgeRoute(model, "typesafe", root)).rejects.toThrow();
			expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		}
		await expect(
			registry.saveNativeJudgeRoute(model, "openai-completions" as JudgmentApi, "http://127.0.0.1:9123"),
		).rejects.toThrow();
		await expect(
			registry.saveNativeJudgeRoute({ ...model, id: "missing-id" }, "typesafe", "http://127.0.0.1:9123"),
		).rejects.toThrow();
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(original);
		const duplicate = fixtureDocument();
		duplicate.providers[PROVIDER].models.push(duplicate.providers[PROVIDER].models[0]!);
		const duplicated = JSON.stringify(duplicate);
		fs.writeFileSync(modelsPath, duplicated);
		await expect(registry.saveNativeJudgeRoute(model, "typesafe", "http://127.0.0.1:9123")).rejects.toThrow();
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(duplicated);
		expect(discoveryRequests).toBe(0);
	});

	test("preserves unrelated duplicate declarations while editing an unambiguous exact model", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		const original = fixtureDocument();
		original.providers.other.models.push({ id: "other-model" });
		fs.writeFileSync(modelsPath, JSON.stringify(original));
		const registry = registryAt(modelsPath);
		await registry.saveNativeJudgeRoute(selected(registry), "typesafe", "https://native.invalid");
		expect(JSONC.parse(fs.readFileSync(modelsPath, "utf-8"))).toHaveProperty(
			"providers.other.models",
			original.providers.other.models,
		);
		expect(discoveryRequests).toBe(0);
	});

	test("rejects an empty wire identity without overwriting the existing document", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify(fixtureDocument()));
		const registry = registryAt(modelsPath);
		const model = selected(registry);
		const invalid = fixtureDocument();
		invalid.providers[PROVIDER].models[0]!.requestModelId = "";
		const content = JSON.stringify(invalid);
		fs.writeFileSync(modelsPath, content);
		await expect(registry.saveNativeJudgeRoute(model, "typesafe", "https://native.invalid")).rejects.toThrow();
		expect(fs.readFileSync(modelsPath, "utf-8")).toBe(content);
	});

	test("refuses dangling symlinks without creating or replacing their targets", async () => {
		const modelsPath = path.join(tempDir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify(fixtureDocument()));
		const registry = registryAt(modelsPath);
		const model = selected(registry);
		fs.unlinkSync(modelsPath);
		fs.symlinkSync("missing.json", modelsPath);
		await expect(registry.saveNativeJudgeRoute(model, "typesafe", "http://127.0.0.1:9123")).rejects.toThrow();
		expect(fs.lstatSync(modelsPath).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(path.join(tempDir, "missing.json"))).toBe(false);
		expect(discoveryRequests).toBe(0);
	});
});
