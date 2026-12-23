/**
 * Constants for OpenAI Codex (ChatGPT OAuth) backend
 */

import { readFileSync } from "node:fs";
import { release } from "node:os";
import type { FetchImpl } from "@oh-my-pi/pi-utils";
import { createChannelVersionLookup } from "./client-version-lookup";

export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";

const OFFICIAL_CODEX_URL = new URL(CODEX_BASE_URL);

/** Strict official-Codex endpoint check; exact origin or a path boundary after {@link CODEX_BASE_URL}. */
export function isOfficialCodexApiUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return true;
	try {
		const candidate = new URL(baseUrl);
		const candidatePath = candidate.pathname.replace(/\/+$/, "");
		return (
			candidate.origin === OFFICIAL_CODEX_URL.origin &&
			(candidatePath === OFFICIAL_CODEX_URL.pathname || candidatePath.startsWith(`${OFFICIAL_CODEX_URL.pathname}/`))
		);
	} catch {
		return false;
	}
}

/**
 * Offline fallback for the OpenAI Codex client version (corresponds to the
 * @openai/codex package version), used until {@link ensureCodexClientVersion}
 * resolves the current npm release, in the shape codex-rs' own
 * `client_version_to_whole()` produces: `MAJOR.MINOR.PATCH` with any
 * prerelease suffix stripped. This is the `/models?client_version=` value.
 * Updated from npm by `bun run check-spoofed-versions --update`.
 *
 * The backend version-gates model availability against the client version on
 * both `/models?client_version=` and `/responses`, independently of a model's
 * declared `minimal_client_version`: GPT-6.1 Sol declares 0.153.0 yet is
 * omitted from `/models` at 0.155.1 and listed at 0.159.0. An older version
 * silently hides newer SKUs from discovery.
 */
export const CODEX_CLIENT_VERSION = "0.179.0";

/**
 * Full build version codex-rs reports in its `User-Agent`
 * (`env!("CARGO_PKG_VERSION")`), prerelease suffix included. Diverges from
 * {@link CODEX_CLIENT_VERSION} whenever the pinned build is a prerelease —
 * codex would send `client_version=0.159.0` while its agent string said
 * `0.159.0-alpha.3`. The pinned build is a stable release, so both match.
 */
export const CODEX_CLIENT_BUILD_VERSION = "0.179.0";

/**
 * Follows the fork's `providers.clientVersionChannel`: by default the newest
 * build on any dist-tag (Codex ships new model support on `alpha` first).
 */
const codexClientVersionLookup = createChannelVersionLookup("@openai/codex");

/**
 * Codex versions actually put on the wire: `PI_AI_CODEX_VERSION` → the version
 * published to npm (resolved by {@link ensureCodexClientVersion}) → the pins
 * above.
 *
 * The query parameter takes `MAJOR.MINOR.PATCH` (codex-rs
 * `client_version_to_whole()`), the User-Agent keeps the full build string, so
 * a prerelease build reports `client_version=0.157.0` while its agent says
 * `0.157.0-alpha.11`.
 */
export function getCodexClientVersion(): string {
	const override = process.env.PI_AI_CODEX_VERSION;
	if (override) return override.split("-")[0]!;
	return codexClientVersionLookup.current()?.split("-")[0] ?? CODEX_CLIENT_VERSION;
}

/** Full build version for the `User-Agent`; tracks the resolved client version. */
export function getCodexBuildVersion(): string {
	return process.env.PI_AI_CODEX_VERSION || codexClientVersionLookup.current() || CODEX_CLIENT_BUILD_VERSION;
}

/**
 * Resolves the current `@openai/codex` release from npm, so the backend lists
 * the models a current Codex client would see. Skipped entirely when
 * PI_AI_CODEX_VERSION is set; see {@link createChannelVersionLookup} for
 * caching, back-off, and `signal` semantics. Callers pass the global fetch: a
 * provider transport only carries provider requests.
 */
export function ensureCodexClientVersion(fetcher: FetchImpl = fetch, signal?: AbortSignal): Promise<void> {
	if (process.env.PI_AI_CODEX_VERSION) return Promise.resolve();
	return codexClientVersionLookup.ensure(fetcher, signal);
}

/** Like {@link ensureCodexClientVersion}, but waits for a stale version's re-check. */
export function refreshCodexClientVersion(fetcher: FetchImpl = fetch, signal?: AbortSignal): Promise<void> {
	if (process.env.PI_AI_CODEX_VERSION) return Promise.resolve();
	return codexClientVersionLookup.refresh(fetcher, signal);
}

/** Drops the resolved Codex client version and back-off; tests only. */
export function resetCodexClientVersionForTest(): void {
	codexClientVersionLookup.resetForTest();
}

export const OPENAI_HEADERS = {
	BETA: "OpenAI-Beta",
	/** Codex feature-negotiation header; values identify opt-in wire protocols. */
	CODEX_BETA_FEATURES: "x-codex-beta-features",
	ACCOUNT_ID: "chatgpt-account-id",
	ORIGINATOR: "originator",
	VERSION: "version",
	/** Session correlation header (codex-rs `SESSION_ID_HEADER`); value is the session-id string. */
	SESSION_ID: "session-id",
	THREAD_ID: "thread-id",
	INSTALLATION_ID: "x-codex-installation-id",
	WINDOW_ID: "x-codex-window-id",
	TURN_METADATA: "x-codex-turn-metadata",
	PARENT_THREAD_ID: "x-codex-parent-thread-id",
	SUBAGENT: "x-openai-subagent",
	/** Responses Lite transport marker (codex-rs `add_responses_lite_header`); value is always `"true"`. */
	RESPONSES_LITE: "x-openai-internal-codex-responses-lite",
	/** DeviceCheck attestation envelope (codex-rs `X_OAI_ATTESTATION_HEADER`); sent on ChatGPT-OAuth requests. */
	ATTESTATION: "x-oai-attestation",
	/** Client-declared data residency for region-pinned enterprise workspaces. */
	RESIDENCY: "x-openai-internal-codex-residency",
	/**
	 * Model routing hint (codex-rs `X_CODEX_ROUTING_HINT_HEADER`): `model=<slug>`
	 * or `model=<slug>;tier=<service_tier>`; sent on every ChatGPT-OAuth
	 * Responses, compaction, and WebSocket handshake request. Built by
	 * {@link codexRoutingHint}.
	 */
	ROUTING_HINT: "x-codex-routing-hint",
	/**
	 * Luna Reserve opt-in on the rate-limit-status (usage) read
	 * (codex-rs `backend-client` `get_rate_limits_with_luna_reserve`); value is
	 * always `"1"`. Declares that the client can apply reserve capacity, so the
	 * backend includes the reserve pool in `additional_rate_limits`. codex only
	 * sends it under ChatGPT auth on non-FedRAMP accounts.
	 */
	LUNA_RESERVE: "x-openai-codex-luna-reserve",
} as const;

export const OPENAI_HEADER_VALUES = {
	BETA_RESPONSES_WEBSOCKETS_V2: "responses_websockets=2026-02-06",
	REMOTE_COMPACTION_V2: "remote_compaction_v2",
	/**
	 * codex-rs `DEFAULT_ORIGINATOR` (`login/src/auth/default_client.rs`). The
	 * backend treats this, `codex-tui` and `codex_vscode` as first-party
	 * clients (`is_first_party_originator`); the value also prefixes the
	 * `User-Agent` built by {@link codexUserAgent}.
	 */
	ORIGINATOR_CODEX: "codex_cli_rs",
	/** Fixed opt-in value for {@link OPENAI_HEADERS.LUNA_RESERVE}. */
	LUNA_RESERVE: "1",
} as const;

export const URL_PATHS = {
	RESPONSES: "/responses",
	CODEX_RESPONSES: "/codex/responses",
} as const;

export const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;

/**
 * Build the `x-codex-routing-hint` value for a request (codex-rs
 * `build_routing_hint_header`): the requested model slug plus the explicit
 * service tier when one is set. Callers set it only on ChatGPT-OAuth requests
 * to the Codex backend; API-key OpenAI traffic never carries it.
 */
export function codexRoutingHint(model: string, serviceTier: string | null | undefined): string {
	return serviceTier ? `model=${model};tier=${serviceTier}` : `model=${model}`;
}

/**
 * Extract account ID from a Codex JWT access token.
 * Returns undefined if the token is not a valid Codex JWT.
 */
export function getCodexAccountId(accessToken: string): string | undefined {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return undefined;
		const decoded = Buffer.from(parts[1] ?? "", "base64").toString("utf-8");
		const payload = JSON.parse(decoded) as Record<string, unknown>;
		const auth = payload[JWT_CLAIM_PATH] as { chatgpt_account_id?: string } | undefined;
		return auth?.chatgpt_account_id ?? undefined;
	} catch {
		return undefined;
	}
}

/** Residency claim value of an account that is not region-pinned. */
const CODEX_UNCONSTRAINED_RESIDENCY = "no_constraint";

/**
 * Extract the account's data residency from a Codex JWT access token.
 *
 * Enterprise ChatGPT workspaces can be pinned to a region. Such a workspace
 * rejects a Codex request whose egress does not match it — HTTP 401
 * `Workspace is not authorized in this region.` — unless the client declares
 * the residency itself. The token already carries it, so no configuration is
 * needed: `chatgpt_data_residency` is the authoritative claim, with
 * `chatgpt_compute_residency` as the fallback for tokens that only carry that.
 *
 * Returns undefined for a non-JWT token, or for the (common) accounts that are
 * not region-pinned: their claims omit residency or carry the
 * {@link CODEX_UNCONSTRAINED_RESIDENCY} sentinel. The backend answers 404 to a
 * declared `no_constraint`, and codex-rs never sends it.
 */
export function getCodexResidency(accessToken: string): string | undefined {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return undefined;
		const decoded = Buffer.from(parts[1] ?? "", "base64").toString("utf-8");
		const payload = JSON.parse(decoded) as Record<string, unknown>;
		const auth = payload[JWT_CLAIM_PATH] as
			| { chatgpt_data_residency?: unknown; chatgpt_compute_residency?: unknown }
			| undefined;
		for (const claim of [auth?.chatgpt_data_residency, auth?.chatgpt_compute_residency]) {
			if (typeof claim !== "string") continue;
			const residency = claim.trim();
			if (residency.length === 0) continue;
			// The first present claim is authoritative, so an unconstrained data
			// residency is not overridden by a compute residency.
			return residency.toLowerCase() === CODEX_UNCONSTRAINED_RESIDENCY ? undefined : residency;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Adds the token's workspace residency to Codex request headers without
 * replacing a caller-supplied value.
 */
export function applyCodexResidencyHeader(headers: Headers | Record<string, string>, accessToken: string): void {
	const headerName = OPENAI_HEADERS.RESIDENCY;
	if (headers instanceof Headers) {
		if (headers.has(headerName)) return;
		const residency = getCodexResidency(accessToken);
		if (residency) headers.set(headerName, residency);
		return;
	}
	for (const configuredName in headers) {
		if (configuredName.toLowerCase() === headerName) return;
	}
	const residency = getCodexResidency(accessToken);
	if (residency) headers[headerName] = residency;
}

/**
 * Whether the token's ChatGPT account is a FedRAMP workspace
 * (`chatgpt_account_is_fedramp`). codex withholds client capability opt-ins
 * such as {@link OPENAI_HEADERS.LUNA_RESERVE} from these accounts, so callers
 * must gate on it rather than sending the header unconditionally.
 */
export function isCodexFedrampAccount(accessToken: string): boolean {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return false;
		const decoded = Buffer.from(parts[1] ?? "", "base64").toString("utf-8");
		const payload = JSON.parse(decoded) as Record<string, unknown>;
		const auth = payload[JWT_CLAIM_PATH] as { chatgpt_account_is_fedramp?: unknown } | undefined;
		return auth?.chatgpt_account_is_fedramp === true;
	} catch {
		return false;
	}
}

/**
 * Operating-system identity in the shape codex-rs reports through the
 * `os_info` crate: a distribution name (not the kernel) plus a three-part
 * version. Linux reads `/etc/os-release` (`ID` + `VERSION_ID`, so Ubuntu
 * 24.04 renders as `Ubuntu 24.4.0`); macOS asks `sw_vers` for the product
 * version because `os.release()` there is the Darwin kernel; Windows and
 * unknown platforms fall back to the kernel release.
 */
function codexOsInfo(): { type: string; version: string } {
	switch (process.platform) {
		case "linux": {
			const osRelease = readOsRelease();
			const id = osRelease.ID ?? "";
			return {
				type: id ? id.charAt(0).toUpperCase() + id.slice(1) : "Linux",
				version: versionTriple(osRelease.VERSION_ID ?? release()),
			};
		}
		case "darwin":
			return { type: "Mac OS", version: versionTriple(macProductVersion() ?? release()) };
		case "win32":
			return { type: "Windows", version: versionTriple(release()) };
		default:
			return {
				type: process.platform.charAt(0).toUpperCase() + process.platform.slice(1),
				version: versionTriple(release()),
			};
	}
}

function readOsRelease(): Record<string, string> {
	const fields: Record<string, string> = {};
	let content: string;
	try {
		content = readFileSync("/etc/os-release", "utf-8");
	} catch {
		return fields;
	}
	for (const line of content.split("\n")) {
		const separator = line.indexOf("=");
		if (separator <= 0) continue;
		fields[line.slice(0, separator).trim()] = line
			.slice(separator + 1)
			.trim()
			.replace(/^"|"$/g, "");
	}
	return fields;
}

function macProductVersion(): string | undefined {
	try {
		const result = Bun.spawnSync(["sw_vers", "-productVersion"]);
		const version = result.stdout.toString().trim();
		return version.length > 0 ? version : undefined;
	} catch {
		return undefined;
	}
}

/** `24.04` ⇒ `24.4.0`: numeric parts, zero-padded to three, as `os_info` renders a version. */
function versionTriple(value: string): string {
	const parts = value.split(/[.-]/);
	const numbers: number[] = [];
	for (const part of parts) {
		const parsed = Number.parseInt(part, 10);
		if (!Number.isFinite(parsed)) break;
		numbers.push(parsed);
		if (numbers.length === 3) break;
	}
	while (numbers.length < 3) numbers.push(0);
	return numbers.join(".");
}

/**
 * Terminal token codex-rs appends to its `User-Agent`
 * (`terminal-detection` `user_agent_token`): the explicit `TERM_PROGRAM`
 * (with its version when exported), else the `TERM` capability string, else
 * `unknown`.
 */
function codexTerminalToken(): string {
	const program = process.env.TERM_PROGRAM?.trim();
	if (program) {
		const version = process.env.TERM_PROGRAM_VERSION?.trim();
		return version ? `${program}/${version}` : program;
	}
	const term = process.env.TERM?.trim();
	return term && term.length > 0 ? term : "unknown";
}

let userAgent: { version: string; value: string } | undefined;

/**
 * Architecture token in the form `uname -m` reports it, which is what
 * codex-rs' `os_info` reads. Bun's `os.machine()` answers with the Node
 * `process.arch` spelling instead (`arm64` on Linux, where uname says
 * `aarch64`), so the Linux names are mapped explicitly.
 */
function codexArch(): string {
	if (process.platform === "linux") {
		switch (process.arch) {
			case "arm64":
				return "aarch64";
			case "x64":
				return "x86_64";
			case "arm":
				return "armv7l";
			default:
				return process.arch;
		}
	}
	return process.arch === "x64" ? "x86_64" : process.arch;
}

/**
 * `User-Agent` codex-rs sends on every Codex request
 * (`get_codex_user_agent`): `<originator>/<version> (<os> <os version>;
 * <arch>) <terminal>`, e.g.
 * `codex_cli_rs/0.153.2 (Ubuntu 24.4.0; aarch64) ghostty/1.3.0`.
 *
 * The Codex backend pairs this with `originator` to identify the calling
 * client, so both must agree; sending anything else marks the request as a
 * third-party client. Memoized per resolved version: the OS/arch/terminal
 * inputs are process-scoped, but the version can change once discovery lands.
 */
export function codexUserAgent(): string {
	const version = getCodexBuildVersion();
	if (userAgent?.version === version) return userAgent.value;
	const os = codexOsInfo();
	const value = `${OPENAI_HEADER_VALUES.ORIGINATOR_CODEX}/${version} (${os.type} ${os.version}; ${codexArch()}) ${codexTerminalToken()}`;
	userAgent = { version, value };
	return value;
}

function setHeader(headers: Headers | Record<string, string>, name: string, value: string): void {
	if (headers instanceof Headers) headers.set(name, value);
	else headers[name] = value;
}

function setOrDeleteHeader(headers: Headers | Record<string, string>, name: string, value: string | undefined): void {
	if (value !== undefined) setHeader(headers, name, value);
	else if (headers instanceof Headers) headers.delete(name);
	else delete headers[name];
}

/**
 * Apply the shared Codex wire headers (account id, workspace residency, attestation,
 * routing hint, originator, session correlation, beta feature, and Responses Lite)
 * onto either a `Headers` instance or a plain header record.
 */
export function applyCodexRequestHeaders(
	headers: Headers | Record<string, string>,
	options: {
		accessToken: string;
		accountId?: string;
		attestation?: string;
		sessionId?: string;
		affinitySessionId?: string;
		routing?: { model: string; serviceTier?: string | null };
		betaFeature?: string;
		responsesLite?: boolean;
	},
): void {
	const accountId = options.accountId ?? getCodexAccountId(options.accessToken);
	if (accountId) setHeader(headers, OPENAI_HEADERS.ACCOUNT_ID, accountId);
	setOrDeleteHeader(
		headers,
		OPENAI_HEADERS.ROUTING_HINT,
		options.routing ? codexRoutingHint(options.routing.model, options.routing.serviceTier) : undefined,
	);
	applyCodexResidencyHeader(headers, options.accessToken);
	setOrDeleteHeader(headers, OPENAI_HEADERS.ATTESTATION, options.attestation);
	setHeader(headers, OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	if (options.betaFeature !== undefined) {
		setHeader(headers, OPENAI_HEADERS.CODEX_BETA_FEATURES, options.betaFeature);
	}
	if ("sessionId" in options) {
		setOrDeleteHeader(
			headers,
			OPENAI_HEADERS.SESSION_ID,
			options.sessionId ? (options.affinitySessionId ?? options.sessionId) : undefined,
		);
		setOrDeleteHeader(headers, "x-client-request-id", options.sessionId);
	}
	setOrDeleteHeader(headers, OPENAI_HEADERS.RESPONSES_LITE, options.responsesLite ? "true" : undefined);
}
