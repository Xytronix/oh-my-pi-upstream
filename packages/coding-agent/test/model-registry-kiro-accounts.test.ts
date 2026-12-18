import { expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { kiroModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { offlineFetch, providerIds, testModel, useRegistryFixture } from "./helpers/t-model-3";

const LIMITS = { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 };

/** A `ListAvailableModels` entry as a Free login returns it: no request schema. */
function listed(modelId: string, image: boolean, maxInputTokens: number, rateMultiplier: number) {
	return {
		modelId,
		modelName: modelId,
		rateMultiplier,
		rateUnit: "Credit",
		supportedInputTypes: image ? ["TEXT", "IMAGE"] : ["TEXT"],
		tokenLimits: { maxInputTokens, maxOutputTokens: 64_000 },
	};
}

const FREE_ROSTER = [
	listed("auto", true, 1_000_000, 1),
	listed("claude-sonnet-4.5", true, 200_000, 1.3),
	listed("claude-haiku-4.5", true, 200_000, 0.4),
	listed("deepseek-3.2", false, 164_000, 0.25),
	listed("minimax-m2.5", false, 196_000, 0.25),
	listed("minimax-m2.1", false, 196_000, 0.15),
	listed("glm-5", false, 200_000, 0.5),
	listed("qwen3-coder-next", false, 256_000, 0.05),
];

const OPUS = {
	additionalModelRequestFieldsSchema: {
		type: "object",
		properties: {
			thinking: {
				type: "object",
				properties: {
					type: { type: "string", enum: ["adaptive"] },
					display: { type: "string", enum: ["summarized", "omitted"] },
				},
				required: ["type"],
			},
			output_config: {
				type: "object",
				properties: {
					effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
				},
			},
			max_tokens: { type: "integer", minimum: 1024, maximum: 64_000 },
		},
		additionalProperties: false,
	},
	description: "Claude Opus 5.5 model with 1M context window",
	modelId: "claude-opus-5.5",
	modelName: "claude-opus-5.5",
	promptCaching: { supportsPromptCaching: true },
	rateMultiplier: 2,
	rateUnit: "Credit",
	refusalFallbackModels: [{ modelId: "claude-opus-4.8" }],
	supportedInputTypes: ["TEXT", "IMAGE"],
	tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
};

const ROSTERS: Record<string, object> = {
	"Bearer token-free": { defaultModel: { modelId: "auto" }, models: FREE_ROSTER },
	"Bearer token-pro": { defaultModel: { modelId: "auto" }, models: [...FREE_ROSTER, OPUS] },
};

const LOGINS = {
	free: { access: "token-free", refresh: "refresh-free", accountId: "11111111-1111-4111-8111-111111111111" },
	pro: { access: "token-pro", refresh: "refresh-pro", accountId: "22222222-2222-4222-8222-222222222222" },
};

const fx = useRegistryFixture("@pi-test-kiro-");
const registry = (fetch: FetchImpl) => new ModelRegistry(fx.auth, fx.dir.join("models.json"), { fetch });

test.each([
	["Free login first", [LOGINS.free, LOGINS.pro]],
	["Pro login first", [LOGINS.pro, LOGINS.free]],
])("Kiro discovery lists every login's models and routes each to a login serving it (%s)", async (_, logins) => {
	await fx.auth.credentials.set(
		"kiro",
		logins.map(login => ({
			type: "oauth" as const,
			...login,
			expires: Date.now() + 3_600_000,
			region: "us-east-1",
			kiroProfileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/EXAMPLE",
		})),
	);
	const kiro = registry(async (_input, init) => {
		const roster = ROSTERS[new Headers(init?.headers).get("authorization") ?? ""];
		return roster ? Response.json(roster) : new Response("Unauthorized", { status: 401 });
	});
	await kiro.refreshProvider("kiro", "online");

	const ids = kiro
		.getAll()
		.filter(model => model.provider === "kiro")
		.map(model => model.id);
	expect(ids.toSorted()).toEqual([...FREE_ROSTER.map(model => model.modelId), OPUS.modelId].toSorted());
	const opus = kiro.find("kiro", "claude-opus-5.5");
	expect(opus?.accountAccess).toEqual({ [LOGINS.pro.accountId]: {} });
	expect(kiro.find("kiro", "glm-5")?.accountAccess).toEqual({
		[LOGINS.free.accountId]: {},
		[LOGINS.pro.accountId]: {},
	});

	// A session pinned to the Free login moves to the Pro login for a model only Pro serves.
	const sessionId = "kiro-opus-session";
	const free = fx.auth.oauth.accounts("kiro").find(account => account.accountId === LOGINS.free.accountId);
	if (!free || !opus) throw new Error("expected the Free login and Claude Opus 5.5");
	expect(fx.auth.sessions.pin("kiro", sessionId, free.credentialId)).toBe(true);
	expect(await kiro.getApiKey(opus, sessionId)).toContain(`"token":"${LOGINS.pro.access}"`);
});

test("an offline ModelRegistry restores only the Kiro cache keyed by the stored login", async () => {
	const cacheDbPath = fx.dir.join("models.db");
	const apiKey = (region: string) => encodeKiroCredential({ kind: "api_key", token: "ksk_key", region });
	const discovered = { modelId: "kiro-discovered", supportedInputTypes: ["TEXT"], tokenLimits: LIMITS };
	await resolveProviderModels(
		{
			...kiroModelManagerOptions({
				apiKey: apiKey("eu-central-1"),
				fetch: async () => Response.json({ models: [discovered] }),
			}),
			cacheDbPath,
		},
		"online",
	);
	// A bare legacy row (no credential scope) must never be restored.
	const bare = testModel({
		id: "kiro-bare",
		api: "kiro-api",
		provider: "kiro",
		baseUrl: "https://runtime.us-east-1.kiro.dev/",
	});
	writeModelCache("kiro", Date.now(), [bare], true, "", cacheDbPath);

	const restore = async (key: string) => {
		await fx.auth.credentials.set("kiro", { type: "api_key", key, source: "login" });
		const kiro = registry(offlineFetch);
		await kiro.refreshProvider("kiro", "offline");
		return providerIds(kiro, "kiro");
	};
	expect(await restore(apiKey("eu-central-1"))).toEqual(["kiro-discovered"]);
	expect(await restore(apiKey("us-east-1"))).toEqual([]);
});
