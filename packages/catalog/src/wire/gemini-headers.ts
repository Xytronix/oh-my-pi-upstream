import type { FetchImpl } from "@oh-my-pi/pi-utils";
import type { AntigravityModelWireProfile } from "../types";
import { antigravityFetch } from "./antigravity-http";
import { createVersionLookup, getClientVersionChannel, type VersionLookup } from "./client-version-lookup";

/**
 * Antigravity / Cloud Code Assist user agent. Lives in its own file so discovery
 * and usage code can read it without pulling the heavy Cloud Code Assist provider
 * (and its @google/genai → google-auth-library dependency chain) into the startup
 * parse graph.
 *
 * Two native subclients share the wire, selected by PI_AI_ANTIGRAVITY_SUBCLIENT
 * (see {@link getAntigravitySubclient}): the `agy` CLI (the default) and the
 * `antigravity/hub` IDE app (`hub`). Both build the header as
 * `<token>/<version> (aidev_client; os_type=<os>; arch=<arch>; cl=<cl>[; auth_method=<v>][; purpose=<v>])`.
 *
 * CLI (default), from a live capture of agy 1.5.26 signed in with a consumer
 * OAuth token against a localhost stub (2026-12-08). Every Cloud Code Assist
 * call (generate, loadCodeAssist, onboarding, fetchAvailableModels, quota)
 * carries only `Authorization`, `Content-Type: application/json` and
 * `User-Agent: antigravity/cli/1.5.26 (aidev_client; os_type=linux; arch=arm64; cl=1038183979; auth_method=consumer)`,
 * no `X-Aicode-*`, no `x-cloudaicompanion-trace-id`, no `x-goog-api-client`.
 * `auth_method=consumer` is therefore sent by default for the CLI
 * (PI_AI_ANTIGRAVITY_AUTH_METHOD overrides it).
 *
 * Hub: the 2.41.3 language server embeds `changelist 1047239238`; its header
 * names (`X-Aicode-Request-Id`, `X-Aicode-Prompt-Id`, `X-Aicode-Trajectory-Id`,
 * `x-cloudaicompanion-trace-id`) come from static analysis and are sent only
 * for the hub subclient (see {@link sendsAntigravityCorrelationHeaders}), which
 * sends no `auth_method` unless PI_AI_ANTIGRAVITY_AUTH_METHOD sets one. A
 * `purpose=%s` format literal exists in both builds; its value on the
 * user-OAuth path is unverified, so it goes out only when
 * PI_AI_ANTIGRAVITY_PURPOSE sets it. Both builds also carry an
 * `X-Aicode-Account-Track` header (new since agy 1.5.21) that the consumer
 * capture does not send: it is never sent.
 *
 * The backend gates newer models (e.g. gemini-3.7-flash) on the client version,
 * so the version tracks the selected subclient's latest release via its update
 * manifest (see {@link ensureAntigravityVersion}) with that subclient's pinned
 * release as the offline fallback. os_type/arch name the native build for the
 * host OS; see {@link getAntigravityPlatform}. The language server assembles the
 * header from the format literals `%s/%s/%s (%s)` and `cl=%d`, the `cl` being
 * the build changelist the host client supplies at runtime; the offline
 * fallback cannot know it, so it sends each subclient's capture (see
 * {@link getAntigravityUserAgent}).
 * Overrides: PI_AI_ANTIGRAVITY_VERSION / _CL / _OS / _ARCH / _AUTH_METHOD / _PURPOSE.
 *
 * Deliberate divergence: the real client sets `request_type` on
 * `google.internal.cloud.code.v1internal.GenerateContentRequest` (field and
 * enum values such as `CHAT_MESSAGE_REQUEST_TYPE_CASCADE` / `..._GENERAL` are
 * in the binary's protobuf descriptor), but omp omits it because tagging
 * requests with it drew false 429 quota errors (f1fb41a968).
 */
export type AntigravitySubclient = "hub" | "cli";

/** Pinned hub (IDE) release: the 2.41.3 build whose language server embeds changelist 1047239238. */
export const DEFAULT_ANTIGRAVITY_VERSION = "2.41.3";

/**
 * Pinned agy CLI release: 1.6.0, whose binary embeds changelist 1046865824 and
 * keeps the `auth_method=%s` / `cl=%d` format of the captured 1.5.26 header.
 */
export const DEFAULT_ANTIGRAVITY_CLI_VERSION = "1.6.0";

const ANTIGRAVITY_HUB_MANIFEST_URL =
	"https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml";

/** agy's auto-updater: `/<key>.json` answers `{version, url, sha512}` (sha512 in hex). */
const ANTIGRAVITY_CLI_MANIFEST_BASE_URL =
	"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * Native client omp identifies as: `hub` (the IDE app) when
 * PI_AI_ANTIGRAVITY_SUBCLIENT is `hub`, else the `agy` CLI.
 */
export function getAntigravitySubclient(): AntigravitySubclient {
	return process.env.PI_AI_ANTIGRAVITY_SUBCLIENT === "hub" ? "hub" : "cli";
}

/**
 * Current Antigravity client version for the selected subclient: env override
 * → manifest-discovered → pinned fallback. The fork's `pinned` client-version
 * channel reports the pin.
 */
export function getAntigravityVersion(): string {
	const profile = ANTIGRAVITY_SUBCLIENTS[getAntigravitySubclient()];
	return (
		process.env.PI_AI_ANTIGRAVITY_VERSION ||
		(getClientVersionChannel() === "pinned" ? undefined : profile.lookup.current()) ||
		profile.defaultVersion
	);
}

/**
 * Extracts the client version from an electron-builder update manifest.
 * Returns null when no well-formed `version:` line is present.
 */
export function parseAntigravityManifestVersion(yamlText: string): string | null {
	for (const line of yamlText.split(/\r?\n/)) {
		const match = /^\s*version\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/.exec(line);
		if (!match) continue;
		const version = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		return RELEASE_VERSION.test(version) ? version : null;
	}
	return null;
}

/**
 * Extracts the release from an agy CLI update manifest (`{version, url, sha512}`).
 * Returns null when `version` is not a plain `MAJOR.MINOR.PATCH` string.
 */
export function parseAntigravityCliManifestVersion(manifest: unknown): string | null {
	if (typeof manifest !== "object" || manifest === null || !("version" in manifest)) return null;
	const { version } = manifest;
	return typeof version === "string" && RELEASE_VERSION.test(version) ? version : null;
}

let muslRuntime: boolean | undefined;

/**
 * Whether this Linux process runs on musl libc: the process report names the
 * glibc runtime only on glibc. A runtime that offers no report header counts
 * as glibc, the common case, rather than guessing musl. Memoized: building
 * the report is not free and libc cannot change mid-process.
 */
function isMuslRuntime(): boolean {
	if (muslRuntime === undefined) {
		let header: { glibcVersionRuntime?: unknown } | undefined;
		try {
			const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
			header = report?.header;
		} catch {
			header = undefined;
		}
		muslRuntime = header !== undefined && !header.glibcVersionRuntime;
	}
	return muslRuntime;
}

/**
 * Update-manifest key of the agy build the host would run: `<os>_<arch>`, with
 * `_musl` on a musl Linux. Musl selects the download only; the User-Agent arch
 * stays the plain Go target. Verified keys: `linux_amd64`, `linux_arm64`,
 * `linux_amd64_musl`, `linux_arm64_musl`, `darwin_arm64`, `windows_amd64`,
 * `windows_arm64` (plus `android_arm64`, which no omp host selects); the naming
 * is Go's amd64/arm64, never x64.
 */
export function getAntigravityCliManifestKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	musl: boolean = platform === "linux" && isMuslRuntime(),
): string {
	const build = getAntigravityPlatform(platform, "cli", arch);
	return `${build.os}_${build.arch}${build.os === "linux" && musl ? "_musl" : ""}`;
}

/**
 * Fetch the update manifest only when the user opts into version discovery.
 */
const antigravityUpdaterFetch: FetchImpl = (input, init) => antigravityFetch(input, { ...init, client: "updater" });

/**
 * Release lookups, one per subclient. A discovered version is re-checked in
 * the background once it is an hour old: sessions run for days, and a release
 * that lands mid-session is what these lookups exist for. Failures keep the
 * last discovered (or pinned) version and back off for 10 minutes.
 */
const antigravityHubVersionLookup = createVersionLookup({
	ttlMs: 60 * 60_000,
	resolve: async (fetcher, signal) => {
		const response = await fetcher(ANTIGRAVITY_HUB_MANIFEST_URL, { signal });
		return response.ok ? parseAntigravityManifestVersion(await response.text()) : null;
	},
});

const antigravityCliVersionLookup = createVersionLookup({
	ttlMs: 60 * 60_000,
	resolve: async (fetcher, signal) => {
		const response = await fetcher(`${ANTIGRAVITY_CLI_MANIFEST_BASE_URL}/${getAntigravityCliManifestKey()}.json`, {
			signal,
		});
		return response.ok ? parseAntigravityCliManifestVersion(await response.json()) : null;
	},
});

interface AntigravitySubclientProfile {
	/** `User-Agent` product token. */
	token: string;
	/** Offline fallback release. */
	defaultVersion: string;
	/** Changelist of the captured build; see {@link getAntigravityUserAgent}. */
	defaultCl: string;
	/** Tracks the subclient's update manifest. */
	lookup: VersionLookup;
}

const ANTIGRAVITY_SUBCLIENTS: Readonly<Record<AntigravitySubclient, AntigravitySubclientProfile>> = {
	hub: {
		token: "antigravity/hub",
		defaultVersion: DEFAULT_ANTIGRAVITY_VERSION,
		defaultCl: "1047239238",
		lookup: antigravityHubVersionLookup,
	},
	cli: {
		token: "antigravity/cli",
		defaultVersion: DEFAULT_ANTIGRAVITY_CLI_VERSION,
		defaultCl: "1046865824",
		lookup: antigravityCliVersionLookup,
	},
};

/**
 * Resolves the selected subclient's latest release from its official update
 * manifest. Skipped entirely
 * when PI_AI_ANTIGRAVITY_VERSION is set or the fork's
 * `providers.clientVersionChannel` is `pinned`; see {@link createVersionLookup}
 * for back-off and `signal` semantics.
 */
export function ensureAntigravityVersion(signal?: AbortSignal): Promise<void> {
	if (process.env.PI_AI_ANTIGRAVITY_VERSION || getClientVersionChannel() === "pinned") return Promise.resolve();
	return ANTIGRAVITY_SUBCLIENTS[getAntigravitySubclient()].lookup.ensure(antigravityUpdaterFetch, signal);
}

/** Like {@link ensureAntigravityVersion}, but waits for a stale version's re-check. */
export function refreshAntigravityVersion(signal?: AbortSignal): Promise<void> {
	if (process.env.PI_AI_ANTIGRAVITY_VERSION || getClientVersionChannel() === "pinned") return Promise.resolve();
	return ANTIGRAVITY_SUBCLIENTS[getAntigravitySubclient()].lookup.refresh(antigravityUpdaterFetch, signal);
}

/** Drops every subclient's discovered version and back-off; tests only. */
export function resetAntigravityVersionForTest(): void {
	antigravityHubVersionLookup.resetForTest();
	antigravityCliVersionLookup.resetForTest();
}

/**
 * Native hub builds, keyed by host OS, as their language server reports itself
 * (`GOOS`/`GOARCH`). The hub's macOS installer ships arm64 only and its Linux
 * and Windows installers x64 only, so the reported arch is the build's, not
 * the host's: advertising e.g. darwin/amd64 would name a hub client that does
 * not exist.
 */
const ANTIGRAVITY_HUB_BUILDS: Partial<Record<NodeJS.Platform, { os: string; arch: string }>> = {
	darwin: { os: "darwin", arch: "arm64" },
	linux: { os: "linux", arch: "amd64" },
	win32: { os: "windows", arch: "amd64" },
};

/**
 * Native build the host would run for `subclient`. The hub has one build per
 * OS (see `ANTIGRAVITY_HUB_BUILDS`). agy ships Linux and Windows on both amd64
 * and arm64 but macOS on arm64 only (its updater's verified manifest keys), so
 * its arch follows the host's except on macOS. OSes without a native build
 * report the Linux build, the closest client that exists.
 */
export function getAntigravityPlatform(
	platform: NodeJS.Platform = process.platform,
	subclient: AntigravitySubclient = getAntigravitySubclient(),
	arch: string = process.arch,
): { os: string; arch: string } {
	if (subclient === "hub") return ANTIGRAVITY_HUB_BUILDS[platform] ?? { os: "linux", arch: "amd64" };
	const goArch = arch === "arm64" ? "arm64" : "amd64";
	if (platform === "darwin") return { os: "darwin", arch: "arm64" };
	if (platform === "win32") return { os: "windows", arch: goArch };
	return { os: "linux", arch: goArch };
}

/** Antigravity `User-Agent` header value; rebuilt when the discovered version changes. */
export function getAntigravityUserAgent(): string {
	const subclient = getAntigravitySubclient();
	const profile = ANTIGRAVITY_SUBCLIENTS[subclient];
	const version = getAntigravityVersion();
	// The backend does not validate `cl` (verified live on the hub: stale,
	// zero, and absent cl all pass model gating on daily-cloudcode-pa; only the
	// version gates). Neither update manifest carries a changelist (the shipped
	// client fills `cl=%d` from its own build at runtime), so each subclient's
	// capture stays.
	const cl = process.env.PI_AI_ANTIGRAVITY_CL || profile.defaultCl;
	const host = getAntigravityPlatform(process.platform, subclient);
	const os = process.env.PI_AI_ANTIGRAVITY_OS || host.os;
	const arch = process.env.PI_AI_ANTIGRAVITY_ARCH || host.arch;
	// The CLI's consumer sign-in reports `auth_method=consumer` (live capture of
	// agy 1.5.26); the hub's value is unverified, so it sends none by default.
	// The order follows the captured CLI header.
	const authMethod = process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD || (subclient === "cli" ? "consumer" : undefined);
	const purpose = process.env.PI_AI_ANTIGRAVITY_PURPOSE;
	const tail = `${authMethod ? `; auth_method=${authMethod}` : ""}${purpose ? `; purpose=${purpose}` : ""}`;
	return `${profile.token}/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl}${tail})`;
}

/**
 * Client headers for Cloud Code Assist requests.
 */
export function getAntigravityHeaders(userAgent: string = getAntigravityUserAgent()): { "User-Agent": string } {
	return { "User-Agent": userAgent };
}

/**
 * Whether Cloud Code Assist requests carry the per-request correlation headers
 * (`X-Aicode-Request-Id` / `-Prompt-Id` / `-Trajectory-Id`,
 * `x-cloudaicompanion-trace-id`) and the envelope's `userPromptId`: only the
 * hub, whose header names come from static analysis; the captured CLI sends
 * none of them.
 */
export function sendsAntigravityCorrelationHeaders(): boolean {
	return getAntigravitySubclient() === "hub";
}

/**
 * Correlation headers for one Antigravity generate request (hub only, else
 * empty): a fresh trace id plus the request, prompt and trajectory ids
 * mirroring the envelope.
 */
export function getAntigravityCorrelationHeaders(ids: {
	requestId?: string;
	userPromptId?: string;
	trajectoryId?: string;
}): Record<string, string> {
	if (!sendsAntigravityCorrelationHeaders()) return {};
	return {
		"x-cloudaicompanion-trace-id": newAntigravityTraceId(),
		...(ids.requestId ? { "X-Aicode-Request-Id": ids.requestId } : {}),
		...(ids.userPromptId ? { "X-Aicode-Prompt-Id": ids.userPromptId } : {}),
		...(ids.trajectoryId ? { "X-Aicode-Trajectory-Id": ids.trajectoryId } : {}),
	};
}

/**
 * Envelope `userAgent` field: the captured CLI sends the bare product token
 * `antigravity`; the hub keeps the full User-Agent value.
 */
export function getAntigravityEnvelopeUserAgent(): string {
	return getAntigravitySubclient() === "cli" ? "antigravity" : getAntigravityUserAgent();
}

/** `labels.trajectory_source` the captured CLI sends; the hub sends none (unverified). */
export function getAntigravityTrajectorySource(): string | undefined {
	return getAntigravitySubclient() === "cli" ? "CORTEX_TRAJECTORY_SOURCE_CLI" : undefined;
}

/**
 * Fresh `x-cloudaicompanion-trace-id` value for one Antigravity generate
 * request: 32 lowercase hex chars, the shape Google trace ids take. The header
 * is inferred from the shipped 2.32.1 language server, whose `codeassistclient`
 * package holds the literal; the exact value format the native client sends is
 * unverified. Call once per request so no two requests share an id.
 */
export function newAntigravityTraceId(): string {
	return crypto.randomUUID().replaceAll("-", "");
}

/**
 * `X-Goog-Ext-525006001-Bin` value for a service-tier proto path such as
 * `antigravity.<subclient>.env_<env>.tier_paid`: base64 of a message whose
 * field 1 is the path (`0x0a`, varint length, UTF-8 bytes). The header and the
 * path shape are in the 2.34.0 language server and agy 1.5.15, but whether the
 * native client sends it on user-OAuth requests, and with which path, is
 * unverified; callers send it only when PI_AI_ANTIGRAVITY_SERVICE_TIER names
 * the full path.
 */
export function encodeAntigravityServiceTierHeader(protoPath: string): string {
	const path = Buffer.from(protoPath, "utf8");
	const prefix = [0x0a];
	let length = path.length;
	while (length >= 0x80) {
		prefix.push((length & 0x7f) | 0x80);
		length >>>= 7;
	}
	prefix.push(length);
	return Buffer.concat([Buffer.from(prefix), path]).toString("base64");
}

/**
 * Offline fallback for {@link Model.antigravityWireProfiles}: per-SKU request
 * constants for rows that carry no discovered profile. Keyed by the routed
 * upstream wire id (post effort-routing), not the collapsed logical id.
 * `modelEnum` is the opaque `labels.model_enum` token; the backend accepts
 * requests without it. Discovery (and the bundled snapshot baked from it)
 * owns current SKUs; do not extend this table.
 */
export const ANTIGRAVITY_MODEL_WIRE_PROFILES: Readonly<Record<string, AntigravityModelWireProfile>> = {
	"gemini-3.5-flash-extra-low": { modelEnum: "MODEL_PLACEHOLDER_M187", maxOutputTokens: 65536 },
	"gemini-3.5-flash-low": { modelEnum: "MODEL_PLACEHOLDER_M20", maxOutputTokens: 65536 },
	"gemini-3-flash-agent": { modelEnum: "MODEL_PLACEHOLDER_M132", maxOutputTokens: 65536 },
	"gemini-3.1-pro-low": { modelEnum: "MODEL_PLACEHOLDER_M36", maxOutputTokens: 65535 },
	"gemini-pro-agent": { modelEnum: "MODEL_PLACEHOLDER_M16", maxOutputTokens: 65535 },
	// Claude on `daily-cloudcode-pa` rejects `maxOutputTokens > 64000` with a
	// 400 (`Request contains an invalid argument`). The model_enum label is
	// untracked for these ids; the backend does not require it.
	"claude-sonnet-4-6": { maxOutputTokens: 64000 },
	"claude-opus-4-6-thinking": { maxOutputTokens: 64000 },
};

/**
 * Request constants for `wireModelId`: the first discovered profile map that
 * lists it (callers pass the serving account's before the row's), else the
 * offline fallback table.
 */
export function getAntigravityModelWireProfile(
	wireModelId: string,
	...discovered: (Readonly<Record<string, AntigravityModelWireProfile>> | undefined)[]
): AntigravityModelWireProfile | undefined {
	for (const profiles of discovered) {
		const profile = profiles?.[wireModelId];
		if (profile !== undefined) return profile;
	}
	return ANTIGRAVITY_MODEL_WIRE_PROFILES[wireModelId];
}
