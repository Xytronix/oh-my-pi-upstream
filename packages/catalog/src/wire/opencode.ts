/** Provider aliases cover configured endpoints; custom providers qualify only at the official host. */
export function isOpenCodeRequest(provider: string, baseUrl?: string): boolean {
	if (provider === "opencode" || provider === "opencode-go" || provider === "opencode-zen") return true;
	if (!baseUrl) return false;
	try {
		return new URL(baseUrl).hostname === "opencode.ai";
	} catch {
		return false;
	}
}
