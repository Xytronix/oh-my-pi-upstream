import { hostname } from "node:os";
import { VERSION } from "@oh-my-pi/pi-utils";

/** Gateway identity comes from provider configuration, never a deployment hostname. */
export interface GatewayHeaderOptions {
	provider: string;
	providerType?: string;
	baseUrl?: string;
	gateway?: "bifrost";
	sessionId?: string;
	inferenceSession?: {
		id: string;
		parentId?: string;
		forkSessionId?: string;
		projectId?: string;
		agent?: string;
		purpose?: string;
	};
	requestPurpose?: string;
}

const GATEWAY_HOST = hostname();
const GATEWAY_HEADER_MAX_LENGTH = 256;

/** Keep correlation values printable ASCII, including non-ASCII project and agent names. */
function gatewayHeaderValue(value: string): string {
	return value
		.slice(0, GATEWAY_HEADER_MAX_LENGTH)
		.toWellFormed()
		.replace(/[^\u0020-\u007e]/gu, character => encodeURIComponent(character))
		.slice(0, GATEWAY_HEADER_MAX_LENGTH);
}

export function isBifrostGateway(options: GatewayHeaderOptions): boolean {
	return options.gateway === "bifrost" || options.provider === "bifrost" || options.providerType === "bifrost";
}

function setHeader(headers: Record<string, string>, name: string, value: string | undefined): void {
	for (const existing in headers) {
		if (existing.toLowerCase() === name) delete headers[existing];
	}
	if (value !== undefined) headers[name] = value;
}

/** Apply gateway-only correlation labels without changing OpenCode fingerprints or affinity. */
export function applyGatewayHeaders(headers: Record<string, string>, options: GatewayHeaderOptions): void {
	if (!isBifrostGateway(options)) return;
	const session = options.inferenceSession;
	const values: Record<string, string | undefined> = {
		"x-bf-session-id": session?.id ?? options.sessionId,
		"x-bf-lh-parent-session": session?.parentId,
		"x-bf-lh-project": session?.projectId,
		"x-bf-lh-host": GATEWAY_HOST,
		"x-bf-lh-purpose": options.requestPurpose ?? session?.purpose ?? (session?.parentId ? "subagent" : "main"),
		"x-bf-lh-agent": session?.agent,
		"x-bf-lh-omp-version": VERSION,
	};
	for (const [name, value] of Object.entries(values)) {
		// Sessionless discovery/usage must not retain labels from a previous requester.
		setHeader(headers, name, value ? gatewayHeaderValue(value) : undefined);
	}
}

/** Match a configured gateway root, including versioned API endpoints but not adjacent services. */
export function matchesGatewayBaseUrl(input: string | URL | Request, baseUrl: string): boolean {
	try {
		const url = new URL(input instanceof Request ? input.url : input);
		const gateway = new URL(baseUrl);
		if (url.origin !== gateway.origin) return false;
		const root = gateway.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
		return !root || url.pathname === root || url.pathname.startsWith(`${root}/`);
	} catch {
		return false;
	}
}

function isHeaderRecord(headers: RequestInit["headers"]): headers is Record<string, string> {
	return headers !== undefined && !(headers instanceof Headers) && !Array.isArray(headers);
}

/**
 * Called at the actual HTTP attempt boundary, including retries and auth rotation.
 * A configured route cannot leak labels if its final request targets another origin.
 */
export function withGatewayRequestHeaders(
	input: string | URL | Request,
	init: RequestInit | undefined,
	options: GatewayHeaderOptions,
): RequestInit | undefined {
	if (!isBifrostGateway(options)) return init;
	if (options.baseUrl && !matchesGatewayBaseUrl(input, options.baseUrl)) return init;
	const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	const headers: Record<string, string> = isHeaderRecord(source)
		? { ...source }
		: Object.fromEntries(new Headers(source));
	applyGatewayHeaders(headers, options);
	// Bifrost inserts logs ON CONFLICT DO NOTHING: caller/config IDs must never be reused.
	setHeader(headers, "x-request-id", crypto.randomUUID());
	return { ...init, headers, redirect: "error" };
}
