/**
 * Cursor wire constants and CLI client identity.
 *
 * Cursor ships no version pointer and no public package: the only authoritative
 * statement of "current CLI build" is the download URL inside the official
 * install script at `https://cursor.com/install`, which names the build it is
 * about to fetch. api2.cursor.sh's update endpoints cover the editor, not the
 * agent CLI, and the `lab/` bucket itself refuses listing.
 *
 * `x-cursor-client-version` is what Cursor's API routes model availability on,
 * so a pin left behind by a couple of release trains hides newer models. The
 * service also gates protocol features on the announced build.
 */
import type { FetchImpl } from "@oh-my-pi/pi-utils";
import { type ClientVersionChannel, resolveTextClientVersion } from "./client-version";

/** Default host for Cursor's Connect RPCs and account API. */
export const CURSOR_DEFAULT_BASE_URL = "https://api2.cursor.sh";

/**
 * Offline fallback, read from the install script. The header value carries a
 * `cli-` prefix that the download path does not.
 */
export const CURSOR_CLIENT_VERSION = "cli-2026.12.15-99da7c2";

export const CURSOR_RUN_PATH = "/agent.v1.AgentService/Run";
export const CURSOR_RUN_SSE_PATH = "/agent.v1.AgentService/RunSSE";
export const CURSOR_BIDI_APPEND_PATH = "/aiserver.v1.BidiService/BidiAppend";
export const CURSOR_GET_USABLE_MODELS_PATH = "/agent.v1.AgentService/GetUsableModels";
export const CURSOR_GET_DEFAULT_MODEL_PATH = "/agent.v1.AgentService/GetDefaultModelForCli";
export const CURSOR_AVAILABLE_MODELS_PATH = "/aiserver.v1.AiService/AvailableModels";

const CURSOR_INSTALL_URL = "https://cursor.com/install";
/** `\u2026/lab/2026.12.15-99da7c2/${OS}/${ARCH}/agent-cli-package.tar.gz` */
const CURSOR_LAB_BUILD = /downloads\.cursor\.com\/lab\/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]{6,40})\//;

let discoveredCursorVersion: string | undefined;

/** Extracts the CLI build the install script would download, in header form. */
export function parseCursorInstallVersion(script: string): string | undefined {
	const build = CURSOR_LAB_BUILD.exec(script)?.[1];
	return build ? `cli-${build}` : undefined;
}

/** Version omp sends as `x-cursor-client-version`: env override → discovered → fallback. */
export function getCursorClientVersion(): string {
	return process.env.PI_AI_CURSOR_VERSION || discoveredCursorVersion || CURSOR_CLIENT_VERSION;
}

/**
 * Resolve the current Cursor CLI build from the official install script.
 *
 * Cursor publishes a single train, so `stable` and `newest` resolve the same
 * build; the channel only decides whether to look at all.
 */
export async function ensureCursorClientVersion(
	channel: ClientVersionChannel = "newest",
	options?: { fetcher?: FetchImpl; signal?: AbortSignal; now?: () => number },
): Promise<void> {
	if (channel === "pinned" || process.env.PI_AI_CURSOR_VERSION) return;
	const resolved = await resolveTextClientVersion(
		"cursor:install",
		[CURSOR_INSTALL_URL],
		parseCursorInstallVersion,
		options,
	);
	if (resolved) discoveredCursorVersion = resolved;
}

/** Test seam: forget the discovered version so the next call re-resolves. */
export function resetCursorClientVersionForTest(): void {
	discoveredCursorVersion = undefined;
}

/** Headers shared by Cursor's authenticated CLI RPCs. */
export function cursorClientHeaders(
	apiKey: string,
	options: {
		clientVersion?: string;
		contentType?: "application/proto" | "application/connect+proto" | "application/json";
	} = {},
): Record<string, string> {
	return {
		"content-type": options.contentType ?? "application/proto",
		authorization: `Bearer ${apiKey}`,
		"x-cursor-client-type": "cli",
		"x-cursor-client-version": options.clientVersion ?? getCursorClientVersion(),
		"x-ghost-mode": "true",
	};
}
