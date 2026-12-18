/**
 * Devin (Codeium Cascade) wire constants shared by catalog discovery, the pi-ai
 * provider, and account usage. This module deliberately stays free of the
 * generated protobuf runtime so the synchronous model seed can import it
 * without pulling devin-gen into the boot path.
 */
import { isRecord } from "@oh-my-pi/pi-utils";

/** Base host for Codeium/Windsurf's Cascade API (Connect protocol over HTTP/1.1). */
export const DEVIN_DEFAULT_BASE_URL = "https://server.codeium.com";

/**
 * Released Devin CLI build omp identifies as: the `version` of
 * `https://static.devin.ai/cli/current/manifest.json`. `PI_AI_DEVIN_VERSION`
 * overrides it.
 */
export const DEVIN_CLI_VERSION = "3000.14.30821";

const DEVIN_SESSION_TOKEN_PREFIX = "devin-session-token$";

/** `Metadata.os` vocabulary; `process.platform` is fixed for the process lifetime. */
const DEVIN_OS = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
const DEVIN_LOCALE = "en";

/**
 * Domains Codeium, Windsurf and Devin serve their hosts from. A stored host
 * outside them never receives a credential, so a tampered credentials file or
 * an unexpected login response cannot redirect the key.
 */
export const DEVIN_OWNED_DOMAINS: readonly string[] = [
	"codeium.com",
	"windsurf.com",
	"windsurf.ai",
	"devin.ai",
	"devinenterprise.com",
];

/**
 * The native Rust client sends no User-Agent. An explicit empty value keeps
 * Bun's default and the inference transport's OpenCode default off Devin RPCs.
 */
export const DEVIN_USER_AGENT_HEADER = { "user-agent": "" } as const;

/** Version on the wire: `PI_AI_DEVIN_VERSION`, else the pinned release. */
export function devinCliVersion(): string {
	return process.env.PI_AI_DEVIN_VERSION || DEVIN_CLI_VERSION;
}

/**
 * `value` as an https URL on a Codeium, Windsurf or Devin domain, without a
 * trailing slash; a bare host gets `https://`. Anything else is `undefined`.
 */
export function parseDevinHostUrl(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const url = URL.parse(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
	if (!url || url.protocol !== "https:" || url.username || url.password) return undefined;
	const host = url.hostname.toLowerCase();
	if (!DEVIN_OWNED_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))) return undefined;
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Hosts a Windsurf or adopted-CLI login resolved for its seat key. */
export interface DevinCredentialHosts {
	/** Cascade API server (`api_server_url`); every RPC for this key goes here. */
	apiServerUrl?: string;
	/** Devin web app (`devin_webapp_host`). */
	webappUrl?: string;
	/** Devin REST API (`devin_api_url`). */
	devinApiUrl?: string;
}

/**
 * The stored form of a seat key: the bare key, or, when the login resolved
 * hosts, a JSON envelope carrying the key as `token` beside them. The envelope
 * keeps the credential an API-key row, so a repeated login still replaces it.
 */
export function formatDevinCredential(token: string, hosts: DevinCredentialHosts): string {
	const { apiServerUrl, webappUrl, devinApiUrl } = hosts;
	if (!apiServerUrl && !webappUrl && !devinApiUrl) return token;
	return JSON.stringify({ token, apiEndpoint: apiServerUrl, enterpriseUrl: webappUrl, devinApiUrl });
}

/**
 * A stored credential as RPCs receive it: a bare key or session token, or the
 * {@link formatDevinCredential} envelope. A malformed envelope yields an empty
 * token, never a bearer value.
 */
export function parseDevinCredential(apiKey: string | undefined): { token: string; apiServerUrl?: string } {
	const raw = apiKey?.trim() ?? "";
	if (!raw.startsWith("{")) return { token: raw };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { token: "" };
	}
	if (!isRecord(parsed)) return { token: "" };
	const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
	const apiServerUrl = typeof parsed.apiEndpoint === "string" ? parsed.apiEndpoint : undefined;
	return apiServerUrl ? { token, apiServerUrl } : { token };
}

/**
 * Host for a Devin RPC. A configured non-default host (a proxy or a pinned
 * deployment) wins; otherwise the credential's own Cascade server when it is
 * a valid Codeium/Windsurf/Devin URL; otherwise the default host.
 */
export function resolveDevinBaseUrl(configuredBaseUrl: string | undefined, apiServerUrl: string | undefined): string {
	const configured = configuredBaseUrl?.trim().replace(/\/+$/, "");
	if (configured && configured !== DEVIN_DEFAULT_BASE_URL) return configured;
	return parseDevinHostUrl(apiServerUrl) ?? DEVIN_DEFAULT_BASE_URL;
}

/** Prefixes bare JWT-shaped session tokens; every other key, legacy `sk-ws-` ones included, goes out as stored. */
function encodeDevinCredential(apiKey: string | undefined): string {
	const key = parseDevinCredential(apiKey).token;
	if (!key) return "";
	if (key.startsWith(DEVIN_SESSION_TOKEN_PREFIX)) return key;
	return key.split(".").length === 3 ? `${DEVIN_SESSION_TOKEN_PREFIX}${key}` : key;
}

/**
 * Fields for `Metadata` on released-CLI calls (`AssignModel`, `GetChatMessage`,
 * `GetUserStatus`). The backend gates behavior on this tuple: `ideType:
 * "chisel"` is what unlocks router assignment (`AssignModel`) and the CLI model
 * surface.
 */
export function devinCliMetadata(apiKey: string | undefined) {
	const version = devinCliVersion();
	return {
		apiKey: encodeDevinCredential(apiKey),
		ideName: "devin-cli",
		ideType: "chisel",
		ideVersion: version,
		extensionName: "chisel",
		extensionVersion: version,
		locale: DEVIN_LOCALE,
		os: DEVIN_OS,
	};
}

/**
 * Fields for `Metadata` on `GetCliModelConfigs`: the CLI announces itself as
 * the `chisel` client, at the same released version as chat.
 */
export function devinDiscoveryMetadata(apiKey: string | undefined) {
	const version = devinCliVersion();
	return {
		apiKey: encodeDevinCredential(apiKey),
		ideName: "chisel",
		ideVersion: version,
		extensionName: "chisel",
		extensionVersion: version,
		locale: DEVIN_LOCALE,
		os: DEVIN_OS,
	};
}
