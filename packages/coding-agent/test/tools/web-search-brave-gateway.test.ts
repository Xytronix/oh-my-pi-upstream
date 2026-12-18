import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BraveNewsProvider, BraveProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/brave";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// Gateway resolution falls back to the user mcp.json; keep the developer's own out of these tests.
const isolatedAgentDir = TempDir.createSync("@pi-brave-gateway-");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => setAgentDir(isolatedAgentDir.path()));
afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	await isolatedAgentDir.remove();
});

/** A caller with no Brave API key and no stored `brave` credential. */
const keylessAuth = { keys: { source: () => undefined } } as unknown as AuthStorage;

type BraveSearchParams = Parameters<BraveProvider["search"]>[0];

/** One gateway response carrying a Starlark return value. */
function gatewayReply(value: unknown): Response {
	const transcript = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n\nEnvironment:\n  Note: Starlark.`;
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: transcript }] } }),
		{ headers: { "content-type": "application/json" } },
	);
}

/** Answers every gateway call with `value` and records the Starlark code sent. */
function recordingFetch(value: unknown): { fetch: typeof globalThis.fetch; codes: string[] } {
	const codes: string[] = [];
	const fetch = (async (_url: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as { params?: { arguments?: { code?: string } } };
		codes.push(body.params?.arguments?.code ?? "");
		return gatewayReply(value);
	}) as unknown as typeof globalThis.fetch;
	return { fetch, codes };
}

function braveParams(fetch: typeof globalThis.fetch, extra: Partial<BraveSearchParams> = {}): BraveSearchParams {
	return {
		query: "bun 1.4",
		authStorage: keylessAuth,
		numSearchResults: 5,
		fetch,
		...extra,
	} as unknown as BraveSearchParams;
}

/** How the gateway's Brave_Search relays an HTTP failure (observed live, 2026-12-06). */
function relayedError(status: string, body: Record<string, unknown>): { error: string } {
	return { error: `${status}\n${JSON.stringify({ type: "ErrorResponse", error: body, time: 1 }, null, 2)}` };
}

async function initSettings(mode?: "web" | "llm-context"): Promise<void> {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: mode ? { "brave.searchMode": mode } : {} });
}

describe("Brave search without an API key, through the Bifrost gateway", () => {
	beforeEach(async () => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
		delete process.env.BRAVE_API_KEY;
		await initSettings();
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
		delete process.env.BRAVE_API_KEY;
		resetSettingsForTest();
	});

	it("joins the automatic chain when the gateway is configured", () => {
		const brave = new BraveProvider();
		expect(brave.isAvailable(keylessAuth)).toBe(true);
		// The gateway is the user's own endpoint, so providers.webKeyless does not gate it.
		expect(brave.isKeyless(keylessAuth)).toBe(false);
		delete process.env.BIFROST_MCP_ENDPOINT;
		expect(brave.isAvailable(keylessAuth)).toBe(false);
		expect(brave.isExplicitlyAvailable(keylessAuth)).toBe(false);
	});

	it("calls brave_web_search by default and keeps only results that carry a URL", async () => {
		const { fetch, codes } = recordingFetch([
			{
				title: "Bun 1.4",
				url: "https://bun.com/blog/bun-v1.4",
				description: "Isolated installs.",
				extra_snippets: ["Catalogs."],
			},
			{ title: "No URL", description: "dropped" },
		]);

		const response = await new BraveProvider().search(braveParams(fetch, { recency: "week" }));

		expect(codes[0]).toContain("Brave_Search.brave_web_search(");
		expect(codes[0]).toContain('freshness="pw"');
		expect(response.provider).toBe("brave");
		expect(response.sources).toEqual([
			{
				title: "Bun 1.4",
				url: "https://bun.com/blog/bun-v1.4",
				snippet: "Isolated installs.\nCatalogs.",
			},
		]);
	});

	it("reads brave_llm_context grounding chunks as each URL's snippet when that mode is set", async () => {
		await initSettings("llm-context");
		// Shape of the official Brave Search MCP server's brave_llm_context output schema.
		const { fetch, codes } = recordingFetch({
			grounding: {
				generic: [
					{
						url: "https://bun.com/docs/install/isolated",
						title: "Isolated installs",
						snippets: ["Isolated installs keep each package's dependencies apart.", 'Set linker = "isolated".'],
					},
					{ url: "not a url", title: "dropped", snippets: ["x"] },
					{ url: "https://bun.com/blog/bun-v1.3", title: "Bun 1.3", snippets: [] },
				],
				map: [],
			},
			sources: {
				"https://bun.com/docs/install/isolated": {
					title: "Isolated installs",
					hostname: "bun.com",
					age: ["Monday, October 13, 2025", "2025-10-13", "2 months ago"],
				},
			},
		});

		const response = await new BraveProvider().search(braveParams(fetch, { recency: "month", numSearchResults: 3 }));

		expect(codes[0]).toContain("Brave_Search.brave_llm_context(");
		expect(codes[0]).toContain('freshness="pm"');
		expect(codes[0]).toContain("count=3");
		expect(codes[0]).toContain("maximum_number_of_urls=3");
		expect(response.sources.map(source => source.url)).toEqual([
			"https://bun.com/docs/install/isolated",
			"https://bun.com/blog/bun-v1.3",
		]);
		expect(response.sources[0]).toMatchObject({
			title: "Isolated installs",
			snippet: 'Isolated installs keep each package\'s dependencies apart.\nSet linker = "isolated".',
			publishedDate: "2025-10-13",
		});
		expect(response.sources[1].snippet).toBeUndefined();
	});

	it("names the plan and the setting when the gateway's Brave plan lacks LLM Context", async () => {
		await initSettings("llm-context");
		const { fetch } = recordingFetch(
			relayedError("400 Bad Request", {
				status: 400,
				detail: "Your plan does not include this endpoint or feature.",
				code: "OPTION_NOT_IN_PLAN",
			}),
		);

		const failure = await new BraveProvider().search(braveParams(fetch)).catch((cause: unknown) => cause);

		expect(failure).toBeInstanceOf(SearchProviderError);
		expect((failure as SearchProviderError).status).toBe(400);
		expect((failure as SearchProviderError).message).toContain("Your plan does not include this endpoint");
		expect((failure as SearchProviderError).message).toContain("brave.searchMode");
	});

	it("keeps a relayed rate limit a 429 instead of reading its quota fields as exhausted credits", async () => {
		const { fetch } = recordingFetch(
			relayedError("429 Too Many Requests", {
				status: 429,
				detail: "Request rate limit exceeded for plan",
				meta: { plan: "Free AI", rate_limit: 1, quota_limit: 2000, quota_current: 10 },
				code: "RATE_LIMITED",
			}),
		);

		const failure = (await new BraveProvider()
			.search(braveParams(fetch))
			.catch((cause: unknown) => cause)) as SearchProviderError;

		expect(failure).toBeInstanceOf(SearchProviderError);
		expect(failure.status).toBe(429);
		expect(failure.message).toBe("brave: 429 Request rate limit exceeded for plan");
	});

	it("classifies an upstream error the gateway returned as a successful value", async () => {
		const { fetch } = recordingFetch({ error: "Brave monthly quota exhausted", status: 402 });

		const failure = await new BraveProvider().search(braveParams(fetch)).catch((cause: unknown) => cause);

		expect(failure).toBeInstanceOf(SearchProviderError);
		expect((failure as SearchProviderError).status).toBe(402);
	});
});

describe("Brave News through the Bifrost gateway", () => {
	beforeEach(() => {
		process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
		process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
	});

	afterEach(() => {
		delete process.env.BIFROST_MCP_ENDPOINT;
		delete process.env.BIFROST_MCP_API_KEY;
	});

	it("answers only when named", () => {
		expect(new BraveNewsProvider().isAvailable(keylessAuth)).toBe(false);
		expect(new BraveNewsProvider().isExplicitlyAvailable(keylessAuth)).toBe(true);
	});

	it("maps news articles with their publication time", async () => {
		// Live shape, 2026-12-06.
		const { fetch, codes } = recordingFetch([
			{
				age: "2 days ago",
				breaking: false,
				description: "The NSA advises an immediate transition to post-quantum cryptography.",
				page_age: "2026-12-04T20:53:27",
				thumbnail: "https://imgs.search.brave.com/x",
				title: "Rust, Post-Quantum Cryptography, and You - The Rust Foundation",
				url: "https://rustfoundation.org/media/rust-post-quantum-cryptography-and-you/",
			},
		]);

		const response = await new BraveNewsProvider().search(
			braveParams(fetch, { query: "rust programming language", recency: "day" }),
		);

		expect(codes[0]).toContain("Brave_Search.brave_news_search(");
		expect(codes[0]).toContain('freshness="pd"');
		expect(codes[0]).toContain("count=5");
		expect(response.provider).toBe("brave-news");
		expect(response.sources).toHaveLength(1);
		expect(response.sources[0]).toMatchObject({
			title: "Rust, Post-Quantum Cryptography, and You - The Rust Foundation",
			url: "https://rustfoundation.org/media/rust-post-quantum-cryptography-and-you/",
			snippet: "The NSA advises an immediate transition to post-quantum cryptography.",
			publishedDate: "2026-12-04T20:53:27",
		});
		expect(response.sources[0].ageSeconds).toBeGreaterThan(0);
	});
});
