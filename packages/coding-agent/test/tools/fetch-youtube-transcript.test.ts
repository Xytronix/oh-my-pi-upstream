import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { artifactSession, resultText } from "../helpers/Ucodingagen5";
import { mockFetch } from "../helpers/fetch-mock";

function gatewayReply(value: unknown): Response {
	const text = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}`;
	return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
}

describe("read tool YouTube URLs", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `fetch-youtube-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		vi.restoreAllMocks();
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
		removeSyncWithRetries(testDir);
	});

	it("reads the timestamped SerpApi transcript through the gateway instead of the watch page", async () => {
		const session = artifactSession(testDir, { "fetch.enabled": true });
		const hosts: string[] = [];
		session.fetch = mockFetch(input => {
			const url = new URL(String(input instanceof Request ? input.url : input));
			hosts.push(url.host);
			if (url.host === "gateway.test") {
				return gatewayReply({ total: 2, lines: ["0:00 hello", "0:05 world"], chapters: [] });
			}
			if (url.pathname === "/oembed") return Response.json({ title: "Demo", author_name: "Chan" });
			return new Response("watch page chrome", { headers: { "content-type": "text/html" } });
		});

		const result = await new ReadTool(session).execute("yt", { path: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });

		expect(result.details?.method).toBe("serpapi");
		expect(resultText(result)).toContain("## Transcript\n\n0:00 hello\n0:05 world");
		expect(hosts.filter(host => host === "gateway.test")).toHaveLength(1);
	});
});
