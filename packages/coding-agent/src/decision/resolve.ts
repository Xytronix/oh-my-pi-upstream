import { typesafeBaseUrl, typesafeModel } from "@oh-my-pi/pi-ai/judgment/native";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { lookup, type AnySetting } from "../config/registry";
import {
	cfgDecisionBackend,
	cfgDecisionLog,
	cfgDecisionPrivacyCompletionRecipients,
	cfgDecisionPrivacyMode,
	cfgDecisionTypesafeApiKey,
	cfgDecisionTypesafeApiKeyEnv,
	cfgDecisionTypesafeBaseUrl,
	cfgDecisionTypesafeModel,
	cfgDecisionTypesafeRetryableStatuses,
} from "./settings";
import {
	cfgJudgmentEnabled,
	cfgJudgmentPrivacyCompletionRecipients,
	cfgJudgmentPrivacyMode,
	cfgJudgmentTypesafeBaseUrl,
	cfgJudgmentTypesafeModel,
} from "../judgment/settings";
import { deterministicBackend } from "./deterministic-backend";
import { offBackend } from "./off-backend";
import {
	DECISION_BACKEND_IDS,
	DECISION_FALLBACKS,
	DECISION_MODES,
	DECISION_PRIVACY_MODES,
	type DecisionBackend,
	type DecisionBackendId,
	type DecisionFeature,
	type DecisionFeatureConfig,
	type DecisionMode,
	type DecisionPrivacyMode,
} from "./types";

export type { DecisionFeatureConfig, DecisionLogLevel } from "./types";

/**
 * Module ids of the two lazily-loaded backends.
 *
 * Exported so tests and diagnostics can name them without duplicating the
 * strings; the `import()` calls below stay literal because bundlers must be
 * able to see them.
 */
export const DECISION_LAZY_BACKEND_MODULES = {
	completion: "./completion-backend",
	typesafe: "./typesafe-backend",
} as const satisfies Record<"completion" | "typesafe", string>;

/**
 * Factory export each lazy module must provide, taking the `Settings`
 * instance that selected it so per-caller state (credential, breaker, spend)
 * stays isolated.
 */
export const DECISION_LAZY_BACKEND_FACTORIES = {
	completion: "createCompletionBackend",
	typesafe: "createTypesafeBackend",
} as const satisfies Record<"completion" | "typesafe", string>;

export interface DecisionBackendResolution {
	readonly backend: DecisionBackend;
	/** What settings asked for, before any fail-soft degradation. */
	readonly requestedId: DecisionBackendId;
	/** Present iff the requested backend could not be loaded. */
	readonly degradedReason?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// Settings readers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Read a schema path with runtime narrowing.
 *
 * Every `decision.*` path is a real schema key, so the cast is safe; the
 * runtime check exists because settings values are *user data* and a typo in
 * `.omp/config.yml` must degrade one knob rather than crash a turn.
 */
function registered(setting: AnySetting | string): AnySetting {
	if (typeof setting !== "string") return setting;
	const found = lookup(setting);
	if (!found) throw new Error(`Unknown setting "${setting}"`);
	return found;
}

/**
 * Read a registered setting with runtime narrowing.
 *
 * Dynamic ids (`decision.${feature}.mode`) go through {@link lookup} and throw
 * when unregistered. A configured value of
 * the wrong type degrades to `fallback` instead of failing the turn.
 */
function readEnum<T extends string>(
	settings: Settings,
	setting: AnySetting | string,
	allowed: readonly T[],
	fallback: T,
): T {
	const raw = registered(setting).get(settings);
	return typeof raw === "string" && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

function readNumber(settings: Settings, setting: AnySetting | string, fallback: number): number {
	const raw = registered(setting).get(settings);
	return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

/**
 * Read a value from one raw settings layer.
 *
 * Handles both shapes a YAML layer can produce: a nested `decision: {…}` map
 * and a literal flat `"decision.privacy.mode"` key.
 */
function readLayer(layer: Record<string, unknown> | undefined, path: string): unknown {
	if (!layer) return undefined;
	const flat = layer[path];
	if (flat !== undefined) return flat;
	let current: unknown = layer;
	for (const segment of path.split(".")) {
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

/**
 * Read a setting from the GLOBAL layer only, ignoring any project overlay
 * (INVARIANT-I19).
 *
 * Used for privacy and for the backend endpoint/credential: a repository
 * checkout must not be able to widen privacy or redirect a credential to
 * another host. Returns `undefined` when the global layer is silent —
 * deliberately not the merged value, which would readmit the project layer.
 */
export function readTrustedGlobalOverride(settings: Settings, setting: AnySetting | string): unknown {
	const handle = registered(setting);
	const path = handle.id;
	const project = readLayer(settings.getProjectSettings() as Record<string, unknown>, path);
	const global = readLayer(settings.getGlobalSettings() as Record<string, unknown>, path);
	if (project !== undefined && project !== global) {
		warnOnce(`decision: ignoring project override of trusted-global setting ${path}`);
	}
	return global;
}

export function readTrustedGlobalSetting(settings: Settings, setting: AnySetting | string): unknown {
	const handle = registered(setting);
	const global = readTrustedGlobalOverride(settings, handle);
	return global !== undefined ? global : handle.default;
}

function readTrustedGlobalEnum<T extends string>(
	settings: Settings,
	setting: AnySetting | string,
	allowed: readonly T[],
	fallback: T,
): T {
	const value = readTrustedGlobalSetting(settings, setting);
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

const warnedOnce = new Set<string>();

function warnOnce(message: string): void {
	if (warnedOnce.has(message)) return;
	warnedOnce.add(message);
	logger.warn(message);
}

/** Test seam: forget one-time warnings so each test observes the first one. */
export function __resetDecisionResolveWarningsForTesting(): void {
	warnedOnce.clear();
}

// ═══════════════════════════════════════════════════════════════════════════
// Mode / backend / feature configuration
// ═══════════════════════════════════════════════════════════════════════════

const MODE_RANK: Record<DecisionMode, number> = { off: 0, shadow: 1, suggest: 2, automatic: 3 };

/** `min` over the mode ladder — a project config may only ever lower a mode. */
export function clampMode(globalMode: DecisionMode, projectMode: DecisionMode | undefined): DecisionMode {
	if (projectMode === undefined) return globalMode;
	return MODE_RANK[projectMode] < MODE_RANK[globalMode] ? projectMode : globalMode;
}

/**
 * Effective mode for a feature: `min(global, project)`.
 *
 * A merged read already lets project win, with project winning, which is wrong in the
 * escalating direction, so the two layers are compared explicitly.
 */
export function resolveMode(settings: Settings, feature: DecisionFeature): DecisionMode {
	const path = `decision.${feature}.mode`;
	const setting = registered(path);
	const defaultMode = setting.default;
	const rawGlobal = readLayer(settings.getGlobalSettings() as Record<string, unknown>, path);
	const rawProject = readLayer(settings.getProjectSettings() as Record<string, unknown>, path);
	const globalMode = isMode(rawGlobal)
		? rawGlobal
		: isMode(rawProject)
			? isMode(defaultMode)
				? defaultMode
				: "off"
			: readEnum(settings, setting, DECISION_MODES, "off");
	const projectMode = isMode(rawProject) ? rawProject : undefined;
	const clamped = clampMode(globalMode, projectMode);
	if (projectMode !== undefined && clamped !== projectMode) {
		warnOnce(`decision: project config may not raise ${path} (kept ${clamped})`);
	}
	return clamped;
}

function isMode(value: unknown): value is DecisionMode {
	return typeof value === "string" && (DECISION_MODES as readonly string[]).includes(value);
}

/** Requested backend id for a feature, with `inherit` resolved to the global. */
export function resolveJudgmentEnabled(settings: Settings): boolean {
	return readTrustedGlobalSetting(settings, cfgJudgmentEnabled) === true;
}

export function resolveBackendId(settings: Settings, feature: DecisionFeature): DecisionBackendId {
	if (!resolveJudgmentEnabled(settings)) return "off";
	const global = readEnum(settings, cfgDecisionBackend, DECISION_BACKEND_IDS, "off");
	if (global === "off") return "off";
	const perFeature = readEnum(
		settings,
		`decision.${feature}.backend`,
		["inherit", ...DECISION_BACKEND_IDS] as const,
		"inherit",
	);
	return perFeature === "inherit" ? global : perFeature;
}

export function resolveFeatureConfig(settings: Settings, feature: DecisionFeature): DecisionFeatureConfig {
	const perFeatureLog = readEnum(
		settings,
		`decision.${feature}.log`,
		["inherit", "off", "decisions", "verbose"] as const,
		"inherit",
	);
	const globalLog = readEnum(settings, cfgDecisionLog, ["off", "decisions", "verbose"] as const, "decisions");
	const rawModel = registered(`decision.${feature}.model`).get(settings);
	return {
		feature,
		mode: resolveMode(settings, feature),
		backendId: resolveBackendId(settings, feature),
		model: typeof rawModel === "string" ? rawModel : "",
		deadlineMs: readNumber(settings, `decision.${feature}.deadlineMs`, 1000),
		retries: readNumber(settings, `decision.${feature}.retries`, 0),
		maxStateBytes: readNumber(settings, `decision.${feature}.maxStateBytes`, 60_000),
		concurrency: readNumber(settings, `decision.${feature}.concurrency`, 1),
		spendCapUsd: readNumber(settings, `decision.${feature}.spendCapUsd`, 0),
		fallback: readEnum(settings, `decision.${feature}.fallback`, DECISION_FALLBACKS, "existing"),
		log: perFeatureLog === "inherit" ? globalLog : perFeatureLog,
	};
}

/** Privacy is trusted-global: a checked-in project config can never widen it. */
export function resolvePrivacyMode(settings: Settings): DecisionPrivacyMode {
	const shared = readTrustedGlobalOverride(settings, cfgJudgmentPrivacyMode);
	if (shared !== undefined) {
		return typeof shared === "string" && (DECISION_PRIVACY_MODES as readonly string[]).includes(shared)
			? (shared as DecisionPrivacyMode)
			: "no-network";
	}
	return readTrustedGlobalEnum(settings, cfgDecisionPrivacyMode, DECISION_PRIVACY_MODES, "full-context");
}

/**
 * Authorized recipients for the `completion` backend as `provider/model`
 * patterns. Empty = no recipient restriction (this host's default).
 *
 * Trusted-global: a project overlay may not add a recipient.
 */
export function resolveCompletionRecipients(settings: Settings): string[] {
	const value =
		readTrustedGlobalOverride(settings, cfgJudgmentPrivacyCompletionRecipients) ??
		readTrustedGlobalSetting(settings, cfgDecisionPrivacyCompletionRecipients);
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Is `providerModel` (`provider/model`) an authorized recipient?
 *
 * An empty recipient list means "no restriction" on this host. A pattern
 * matches literally, or as a `provider/*` prefix.
 */
export function isAuthorizedCompletionRecipient(recipients: readonly string[], providerModel: string): boolean {
	if (recipients.length === 0) return true;
	return recipients.some(pattern =>
		pattern.endsWith("/*") ? providerModel.startsWith(pattern.slice(0, -1)) : pattern === providerModel,
	);
}

export interface TypesafeBackendConfig {
	baseUrl: string;
	apiKeyEnv: string;
	/** In-settings credential; the env var wins when both are present. */
	apiKey: string | undefined;
	/** Pinned model version, part of every cache key. */
	model: string;
	retryableStatuses: number[];
}

/**
 * Endpoint + credential + pinned model for the `typesafe` backend, read
 * trusted-global at CALL time (INVARIANT-I2: no startup request, no mandatory
 * credential).
 */
export function resolveTypesafeConfig(settings: Settings): TypesafeBackendConfig {
	const baseUrl =
		readTrustedGlobalOverride(settings, cfgJudgmentTypesafeBaseUrl) ??
		readTrustedGlobalOverride(settings, cfgDecisionTypesafeBaseUrl);
	const apiKeyEnv = readTrustedGlobalSetting(settings, cfgDecisionTypesafeApiKeyEnv);
	const apiKey = readTrustedGlobalSetting(settings, cfgDecisionTypesafeApiKey);
	const model =
		readTrustedGlobalOverride(settings, cfgJudgmentTypesafeModel) ??
		readTrustedGlobalOverride(settings, cfgDecisionTypesafeModel);
	const statuses = readTrustedGlobalSetting(settings, cfgDecisionTypesafeRetryableStatuses);
	return {
		baseUrl: (typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : typesafeBaseUrl()).replace(
			/[/]+$/,
			"",
		),
		apiKeyEnv: typeof apiKeyEnv === "string" && apiKeyEnv.length > 0 ? apiKeyEnv : "TYPESAFE_API_KEY",
		apiKey: typeof apiKey === "string" && apiKey.length > 0 ? apiKey : undefined,
		model: typeof model === "string" && model.trim() ? model.trim() : typesafeModel(),
		retryableStatuses: Array.isArray(statuses)
			? statuses.filter((entry): entry is number => typeof entry === "number")
			: [408, 429, 500, 502, 503, 504, 529],
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// Backend selection
// ═══════════════════════════════════════════════════════════════════════════

function isBackend(value: unknown): value is DecisionBackend {
	if (value === null || typeof value !== "object") return false;
	const candidate = value as Partial<DecisionBackend>;
	return typeof candidate.evaluate === "function" && typeof candidate.status === "function";
}

/**
 * One backend instance per (Settings, backend id).
 *
 * A lazy backend is constructed from the Settings instance that selected it,
 * so its `status()` (credential presence, breaker, per-session spend) belongs
 * to that caller. A `WeakMap` because test settings instances are created and
 * dropped constantly and must not be retained.
 */
const lazyBackendCache = new WeakMap<Settings, Map<LazyBackendId, DecisionBackend>>();

export type LazyBackendId = "completion" | "typesafe";

/**
 * Load one of the two model-consuming backends.
 *
 * `await import()` (not a static import) is required here for two reasons a
 * static import cannot satisfy: keeping every vendor-shaped module out of the
 * process while `decision.backend=off` (INVARIANT-I1), and degrading to
 * `deterministic` when the module is absent instead of failing the build —
 * the same mixed eager/lazy shape as `memory-backend/resolve.ts`.
 */
/**
 * Build a backend from a loaded module, or explain why it is unusable.
 *
 * Separated from the `import()` so the fail-soft contract (factory first,
 * plain instance accepted, a throwing factory is a reason and not a crash) is
 * exercisable without module-loading tricks.
 */
export function backendFromModule(id: LazyBackendId, mod: unknown, settings: Settings): DecisionBackend | string {
	const moduleId = DECISION_LAZY_BACKEND_MODULES[id];
	if (!mod || typeof mod !== "object") return `module ${moduleId} exported nothing usable`;
	const exports = mod as Record<string, unknown>;
	const factory = exports[DECISION_LAZY_BACKEND_FACTORIES[id]];
	let built: unknown;
	if (typeof factory === "function") {
		try {
			built = (factory as (s: Settings) => unknown)(settings);
		} catch (error) {
			return `module ${moduleId} factory threw: ${String(error)}`;
		}
	}
	// A plain exported instance stays acceptable so a stateless backend does
	// not have to pretend to be settings-bound.
	const backend = isBackend(built) ? built : exports[`${id}Backend`];
	if (!isBackend(backend)) {
		return `module ${moduleId} does not export ${DECISION_LAZY_BACKEND_FACTORIES[id]}() or ${id}Backend`;
	}
	return backend;
}

async function loadLazyBackend(
	settings: Settings,
	id: LazyBackendId,
	loadModule?: (id: LazyBackendId) => Promise<unknown>,
): Promise<DecisionBackend | string> {
	const cached = lazyBackendCache.get(settings)?.get(id);
	if (cached) return cached;
	let mod: unknown;
	try {
		mod = loadModule
			? await loadModule(id)
			: id === "completion"
				? await import("./completion-backend")
				: await import("./typesafe-backend");
	} catch (error) {
		return `module ${DECISION_LAZY_BACKEND_MODULES[id]} failed to load: ${String(error)}`;
	}
	const backend = backendFromModule(id, mod, settings);
	if (typeof backend === "string") return backend;
	let perSettings = lazyBackendCache.get(settings);
	if (!perSettings) {
		perSettings = new Map();
		lazyBackendCache.set(settings, perSettings);
	}
	perSettings.set(id, backend);
	return backend;
}

/**
 * Pick the active decision backend for a feature — the single selector every
 * decision consumer routes through.
 *
 * Loading policy (report §5.2, mirroring `memory-backend/resolve.ts`):
 *   - `off` / `deterministic`  → eagerly constructed statics: both are pure,
 *     allocation-free at rest, and needed by every fallback path.
 *   - `completion` / `typesafe` → `await import()`ed on first use, so nothing
 *     vendor-shaped loads while the layer is disabled.
 *
 * Fail-soft: if a lazy backend is absent or malformed the resolution degrades
 * to `deterministic` and carries a reason, because a decision layer that
 * throws would be worse than one that answers only what code can answer.
 */
export async function resolveDecisionBackend(
	settings: Settings,
	feature: DecisionFeature,
	/** Optional module loader for embedded deployments and isolated resolver tests. */
	loadModule?: (id: LazyBackendId) => Promise<unknown>,
): Promise<DecisionBackendResolution> {
	const requestedId = resolveBackendId(settings, feature);
	if (requestedId === "off") return { backend: offBackend, requestedId };
	if (requestedId === "deterministic") return { backend: deterministicBackend, requestedId };
	const loaded = await loadLazyBackend(settings, requestedId, loadModule);
	if (typeof loaded === "string") {
		const degradedReason = `decision backend "${requestedId}" unavailable, using deterministic: ${loaded}`;
		warnOnce(degradedReason);
		return { backend: deterministicBackend, requestedId, degradedReason };
	}
	return { backend: loaded, requestedId };
}
