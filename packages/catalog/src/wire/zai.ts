/**
 * Z.AI / ZCode wire metadata: structured OAuth credential envelope shared by
 * catalog discovery and the pi-ai OAuth flow.
 *
 * Official ZCode 3.7.7 keeps the token-exchange JWT (`data.token`) and sends
 * Coding Plan / Start Plan traffic to `zcode.z.ai/api/v1/zcode-plan/anthropic`.
 * Pasted `id.secret` keys stay on the public `api.z.ai/api/anthropic` endpoint.
 */

export const ZAI_ZCODE_PLAN_ANTHROPIC_URL = "https://zcode.z.ai/api/v1/zcode-plan/anthropic";
export const ZAI_PUBLIC_ANTHROPIC_URL = "https://api.z.ai/api/anthropic";

export interface ParsedZaiApiKey {
	token: string;
	apiEndpoint?: string;
}

export function parseZaiApiKey(value: string): ParsedZaiApiKey {
	const trimmed = value.trim();
	if (!trimmed.startsWith("{")) return { token: trimmed };
	try {
		const parsed = JSON.parse(trimmed) as { token?: unknown; apiEndpoint?: unknown };
		if (typeof parsed.token !== "string" || parsed.token.trim().length === 0) {
			return { token: trimmed };
		}
		const apiEndpoint =
			typeof parsed.apiEndpoint === "string" && parsed.apiEndpoint.trim().startsWith("https://")
				? parsed.apiEndpoint.trim().replace(/\/+$/, "")
				: undefined;
		return { token: parsed.token.trim(), ...(apiEndpoint ? { apiEndpoint } : {}) };
	} catch {
		return { token: trimmed };
	}
}

/** Client version reported to the ZCode plan gateway (ZCode 3.7.7 contract). */
export const ZAI_ZCODE_CLIENT_VERSION = "3.7.7";

/**
 * True when an endpoint is the ZCode plan gateway (zcode.z.ai, or any URL
 * whose path contains a zcode-plan segment) rather than the public api.z.ai
 * host.
 */
export function isZaiZcodePlanUrl(url: string | undefined): boolean {
	if (!url?.trim()) return false;
	try {
		const parsed = new URL(url.trim());
		return parsed.hostname === "zcode.z.ai" || parsed.pathname.includes("/zcode-plan");
	} catch {
		return url.includes("zcode.z.ai") || url.includes("/zcode-plan");
	}
}

/**
 * Client fingerprint ZCode 3.7.7 sends to the plan gateway. Without a
 * plausible client identity the gateway's Aliyun risk control answers every
 * request with `400 {"code":3007,"msg":"captcha verify failed"}`.
 */
export function buildZaiZcodePlanHeaders(): Record<string, string> {
	return {
		"User-Agent": `ZCode/${ZAI_ZCODE_CLIENT_VERSION}`,
		"HTTP-Referer": "https://zcode.z.ai",
		"X-Title": "Z Code@electron",
		"X-ZCode-App-Version": ZAI_ZCODE_CLIENT_VERSION,
		"X-Platform": `${process.platform}-${process.arch}`,
		"X-Release-Channel": "production",
		"X-Client-Language": "en-US",
		"X-Client-Timezone": "UTC",
		"X-Os-Category": process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
	};
}
