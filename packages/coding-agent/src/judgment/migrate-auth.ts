/** Explicit migration through the same provider login operation used by /login. */
import { type AuthStorage, NativeJudge } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type { Settings } from "../config/settings";
import { readTrustedGlobalSetting, resolvePrivacyMode } from "../decision/resolve";
import { createJudgmentPolicyScope, resolveTypeSafeConfig } from "./config";
import { cfgDecisionTypesafeApiKey } from "../decision/settings";

export interface TypeSafeMigrationResult {
	migrated: boolean;
	source: "login" | "unchanged";
	dryRun: boolean;
	pending: boolean;
	model: string;
}
export async function migrateTypeSafeAuth(
	settings: Settings,
	storage: AuthStorage,
	options: { dryRun?: boolean; signal?: AbortSignal; fetch?: FetchImpl } = {},
): Promise<TypeSafeMigrationResult> {
	const config = resolveTypeSafeConfig(settings);
	const legacy = readTrustedGlobalSetting(settings, cfgDecisionTypesafeApiKey);
	const pending = typeof legacy === "string" && legacy.trim().length > 0;
	const result: TypeSafeMigrationResult = {
		migrated: false,
		source: "unchanged",
		dryRun: options.dryRun === true,
		pending,
		model: config.model,
	};
	if (!pending || options.dryRun) return result;
	const privacy = resolvePrivacyMode(settings);
	if (privacy === "no-network" || privacy === "local-only")
		throw new Error(`judgment privacy ${privacy} does not permit login validation`);
	const scope = createJudgmentPolicyScope(settings, options.signal);
	try {
		const validator = new NativeJudge({ ...config, apiKey: legacy.trim(), fetch: options.fetch, maxAttempts: 1 });
		// AuthStorage.oauth.login validates and upserts; unlike set(), it preserves other accounts.
		const identity = await storage.oauth.login("typesafe", {
			signal: scope.signal,
			onAuth: () => {},
			onProgress: () => {},
			onPrompt: async () => legacy.trim(),
			fetch: async () => Response.json({ models: await validator.listModels(scope.signal) }),
		});
		if (identity?.type !== "api_key") throw new Error("TypeSafe login did not acknowledge stored authentication");
	} finally {
		scope.dispose();
	}
	// Authentication migration must not pin or otherwise rewrite model/privacy preferences.
	cfgDecisionTypesafeApiKey.set(settings, undefined);
	try {
		await settings.flush();
	} catch {
		cfgDecisionTypesafeApiKey.set(settings, typeof legacy === "string" ? legacy : undefined);
		// Restore the old config entry when the storage failure was transient. The newly
		// persisted login remains usable even if the configuration volume stays unavailable.
		await settings.flush().catch(() => {});
		throw new Error("TypeSafe login was stored, but legacy configuration cleanup failed; retry migration");
	}
	return { migrated: true, source: "login", dryRun: false, pending: false, model: config.model };
}
