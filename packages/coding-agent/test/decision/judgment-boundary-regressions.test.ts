import { afterEach, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../../src/config/model-registry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../src/config/settings";
import { decide } from "../../src/decision";
import { resolveTypesafeConfig } from "../../src/decision/resolve";
import { resolveTypeSafeCredential } from "../../src/judgment/config";
import { migrateTypeSafeAuth } from "../../src/judgment/migrate-auth";
import { testPolicy } from "./fixtures";
import {
	cfgDecisionBackend,
	cfgDecisionManualMode,
	cfgDecisionTypesafeApiKey,
	cfgDecisionTypesafeBaseUrl,
	cfgDecisionTypesafeModel,
} from "../../src/decision/settings";
import { cfgJudgmentTypesafeBaseUrl, cfgJudgmentTypesafeModel } from "../../src/judgment/settings";

const stores: AuthStorage[] = [];
const servers: Bun.Server<undefined>[] = [];
const savedEnv = process.env.TYPESAFE_API_KEY;
afterEach(() => {
	vi.restoreAllMocks();
	for (const server of servers.splice(0)) server.stop(true);
	for (const store of stores.splice(0)) store.close();
	if (savedEnv === undefined) delete process.env.TYPESAFE_API_KEY;
	else process.env.TYPESAFE_API_KEY = savedEnv;
});
async function storage(): Promise<AuthStorage> {
	delete process.env.TYPESAFE_API_KEY;
	const store = await AuthStorage.create(":memory:");
	stores.push(store);
	return store;
}

it("diagnostics distinguish environment-only authentication from stored login", async () => {
	const authStorage = await storage();
	process.env.TYPESAFE_API_KEY = "environment-test-fixture";
	const credential = resolveTypeSafeCredential(Settings.isolated({}), { authStorage });
	expect(credential.source).toBe("environment");
	expect(typeof credential.apiKey).toBe("function");
});

it("the compatibility resolver uses canonical shared model and endpoint settings", () => {
	const settings = Settings.isolated({});
	cfgJudgmentTypesafeModel.set(settings, "canonical-model-fixture");
	cfgJudgmentTypesafeBaseUrl.set(settings, "https://canonical.invalid");
	cfgDecisionTypesafeModel.set(settings, "legacy-model-fixture");
	cfgDecisionTypesafeBaseUrl.set(settings, "https://legacy.invalid");
	const config = resolveTypesafeConfig(settings);
	expect(config.model).toBe("canonical-model-fixture");
	expect(config.baseUrl).toBe("https://canonical.invalid");
});

it("the real policy entry resolves stored-login-only authentication on its first call", async () => {
	const authStorage = await storage();
	await authStorage.credentials.set("typesafe", { type: "api_key", key: "stored-policy-fixture", source: "login" });
	let authorization: string | null = null;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: req => {
			authorization = req.headers.get("authorization");
			return Response.json({
				model: "jev-1.13.0",
				answers: { pick: { type: "choice", choice: "a", confidence: 0.9, probabilities: { a: 0.95, b: 0.05 } } },
				usage: { input_tokens: 10, output_tokens: 1 },
			});
		},
	});
	servers.push(server);
	const settings = Settings.isolated({});
	settings.setModelRole("judge", "typesafe/jev-latest");
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/login-policy-models.yml");
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([
		{ ...getBundledModel("typesafe", "jev-latest")!, baseUrl: server.url.toString() },
	]);
	cfgDecisionBackend.set(settings, "typesafe");
	cfgDecisionManualMode.set(settings, "suggest");
	const outcome = await decide(testPolicy(), "fixture", {
		settings,
		modelRegistry,
		sessionId: "login-policy-test",
		generation: 1,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
	});
	expect(String(authorization)).toBe("Bearer " + "stored-policy-fixture");
	expect(outcome.proposed).toBe("cand-a");
	expect(outcome.result?.provenance.modelVersion).toBe("jev-1.13.0");
});

it("migration preserves previously stored TypeSafe accounts", async () => {
	const authStorage = await storage();
	await authStorage.credentials.set("typesafe", { type: "api_key", key: "existing-account-fixture", source: "login" });
	const priorIds = authStorage.credentials.list("typesafe").map(row => row.id);
	const settings = Settings.isolated({});
	cfgDecisionTypesafeApiKey.set(settings, "migrating-account-fixture");
	await migrateTypeSafeAuth(settings, authStorage, { fetch: async () => Response.json({ models: [] }) });
	const ids = authStorage.credentials.list("typesafe").map(row => row.id);
	expect(ids.length).toBe(2);
	for (const id of priorIds) expect(ids).toContain(id);
});
