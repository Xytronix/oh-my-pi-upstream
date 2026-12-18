/**
 * MCP tool name minting: Codex-style `mcp__{server}__{tool}` format (fork).
 *
 * Double-underscore separator (unambiguous parse) with Codex hyphen
 * flattening: distribution models emit underscored names and the bifrost
 * gateway normalizes the same way, so hyphenated names caused
 * toolNotFound-class misses. Flattening can collide distinct origins
 * (foo-bar vs foo_bar); `deduplicateMCPToolsByName` picks a deterministic
 * winner. (Supersedes the hyphen-preserving rule from issue #1/#2,
 * which fixed the old single-underscore scheme — the separator stays double.)
 */
import { describe, expect, it } from "bun:test";
import { createMCPToolName, parseMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";

describe("createMCPToolName", () => {
	it("uses the double-underscore separator", () => {
		expect(createMCPToolName("github", "create_issue")).toBe("mcp__github__create_issue");
	});

	it("preserves case and flattens hyphens Codex-style (fork)", () => {
		expect(createMCPToolName("context7", "resolve-library-id")).toBe("mcp__context7__resolve_library_id");
		expect(createMCPToolName("svc", "getUser")).toBe("mcp__svc__getUser");
	});

	it("sanitizes disallowed characters but stays unambiguous", () => {
		expect(createMCPToolName("atlassian:atlassian", "search")).toBe("mcp__atlassian_atlassian__search");
	});

	it("strips a redundant server prefix from the tool name", () => {
		expect(createMCPToolName("puppeteer", "puppeteer_screenshot")).toBe("mcp__puppeteer__screenshot");
	});

	it("caps minted names at 64 chars with a deterministic hash suffix", () => {
		const long = createMCPToolName("a-very-long-server-name", `tool_${"x".repeat(80)}`);
		expect(long.length).toBeLessThanOrEqual(64);
		expect(long).toBe(createMCPToolName("a-very-long-server-name", `tool_${"x".repeat(80)}`));
		expect(long).not.toBe(createMCPToolName("a-very-long-server-name", `tool_${"y".repeat(80)}`));
	});
});

describe("parseMCPToolName", () => {
	it("round-trips servers containing underscores", () => {
		expect(parseMCPToolName("mcp__foo_bar__baz")).toEqual({ serverName: "foo_bar", toolName: "baz" });
	});

	it("round-trips minted names", () => {
		const name = createMCPToolName("atlassian:atlassian", "resolve-library-id");
		expect(parseMCPToolName(name)).toEqual({ serverName: "atlassian_atlassian", toolName: "resolve_library_id" });
	});

	it("rejects non-mcp and separator-less names", () => {
		expect(parseMCPToolName("read")).toBeNull();
		expect(parseMCPToolName("mcp__noseparator")).toBeNull();
	});
});
