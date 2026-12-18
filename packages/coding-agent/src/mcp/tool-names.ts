/**
 * Sanitize one half of an MCP tool name. The current mint keeps the case and `[A-Za-z0-9]`, and
 * every other run becomes one `_` (hyphens too: distribution models emit underscored names and the
 * gateway normalizes the same way). `legacy` reproduces the half minted before the fork's
 * Codex-style names: lowercased, with everything outside `[a-z_]` collapsed. Runs of `_` collapse
 * into one and edge `_` are trimmed; `fallback` when nothing survives.
 */
export function sanitizeMCPToolNamePart(value: string, fallback: string, legacy: boolean): string {
	const sanitized = (legacy ? value.toLowerCase() : value)
		.replace(legacy ? /[^a-z_]+/g : /[^A-Za-z0-9]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");
	return sanitized.length > 0 ? sanitized : fallback;
}

/** Sanitized server and tool halves with the redundant server prefix stripped from the tool half. */
export function nameParts(serverName: string, toolName: string, legacy: boolean): { server: string; tool: string } {
	const server = sanitizeMCPToolNamePart(serverName, "server", legacy);
	const tool = sanitizeMCPToolNamePart(toolName, "tool", legacy);
	// Strip redundant server name prefix from tool name if present
	const prefix = `${server}_`;
	return { server, tool: tool.startsWith(prefix) ? tool.slice(prefix.length) : tool };
}

/**
 * Sanitized server and tool halves of `createMCPToolName`, before the
 * length cap: `mcp__<server>__<tool>`. Eval namespaces (`mcp/eval-namespaces.ts`)
 * present them as `<server>.<tool>(…)`.
 */
export function mcpToolNameParts(serverName: string, toolName: string): { server: string; tool: string } {
	return nameParts(serverName, toolName, false);
}
