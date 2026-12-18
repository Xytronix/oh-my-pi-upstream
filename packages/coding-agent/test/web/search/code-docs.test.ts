import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import {
	DeepWikiProvider,
	extractRepo,
	GrepAppProvider,
	parseGrepAppQuery,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/code-docs";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";

const auth = { keys: { source: () => undefined } } as unknown as AuthStorage;

type Params = Parameters<DeepWikiProvider["search"]>[0];

function gatewayReply(value: unknown): Response {
	const transcript = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n\nEnvironment:\n  Note: Starlark.`;
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: transcript }] } }),
		{ headers: { "content-type": "application/json" } },
	);
}

function recordingFetch(value: unknown): { fetch: typeof globalThis.fetch; codes: string[] } {
	const codes: string[] = [];
	const fetch = (async (_url: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as { params?: { arguments?: { code?: string } } };
		codes.push(body.params?.arguments?.code ?? "");
		return gatewayReply(value);
	}) as unknown as typeof globalThis.fetch;
	return { fetch, codes };
}

function params(query: string, fetch: typeof globalThis.fetch): Params {
	return { query, authStorage: auth, fetch } as unknown as Params;
}

beforeEach(() => {
	process.env.BIFROST_MCP_ENDPOINT = "https://gateway.test/mcp";
	process.env.BIFROST_MCP_API_KEY = "sk-bf-test";
});

afterEach(() => {
	delete process.env.BIFROST_MCP_ENDPOINT;
	delete process.env.BIFROST_MCP_API_KEY;
});

describe("DeepWiki provider", () => {
	it("reads the repository from site:, repo:, a GitHub URL or a leading owner/repo", () => {
		expect(extractRepo("how does the scheduler work site:github.com/tokio-rs/tokio")).toEqual({
			repo: "tokio-rs/tokio",
			rest: "how does the scheduler work",
		});
		expect(extractRepo("repo:oven-sh/bun how are lockfiles written")).toEqual({
			repo: "oven-sh/bun",
			rest: "how are lockfiles written",
		});
		expect(extractRepo("explain https://github.com/denoland/deno.git/tree/main permissions")?.repo).toBe(
			"denoland/deno",
		);
		expect(extractRepo("facebook/react where is the fiber reconciler")).toEqual({
			repo: "facebook/react",
			rest: "where is the fiber reconciler",
		});
		expect(extractRepo("how does tokio schedule tasks")).toBeUndefined();
	});

	it("fails with a clear provider error before calling the gateway when no repository is named", async () => {
		const { fetch, codes } = recordingFetch({ result: "unused" });
		const failure = await new DeepWikiProvider()
			.search(params("how does tokio schedule tasks", fetch))
			.catch((cause: unknown) => cause);

		expect(failure).toBeInstanceOf(SearchProviderError);
		expect((failure as SearchProviderError).status).toBe(400);
		expect((failure as SearchProviderError).message).toContain("owner/repo");
		expect(codes).toEqual([]);
	});

	it("returns the wiki answer as prose with the repository as its source", async () => {
		// Live shape, 2026-12-06.
		const { fetch, codes } = recordingFetch({
			result:
				"## Answer\n\nThe scheduler prefers local work.\n\nView this search on DeepWiki: https://deepwiki.com/search/b87f",
		});

		const response = await new DeepWikiProvider().search(
			params("how does the scheduler pick the next task site:github.com/tokio-rs/tokio", fetch),
		);

		expect(codes[0]).toContain("DeepWiki.ask_wiki_question(");
		expect(codes[0]).toContain('repoName="tokio-rs/tokio"');
		expect(codes[0]).toContain('question="how does the scheduler pick the next task"');
		expect(response).toMatchObject({
			provider: "deepwiki",
			answer:
				"## Answer\n\nThe scheduler prefers local work.\n\nView this search on DeepWiki: https://deepwiki.com/search/b87f",
			sources: [{ title: "tokio-rs/tokio on GitHub", url: "https://github.com/tokio-rs/tokio" }],
		});
	});

	it("turns an upstream error payload into a provider failure", async () => {
		const { fetch } = recordingFetch({ error: "Repository not found: nobody/nothing" });
		await expect(new DeepWikiProvider().search(params("nobody/nothing what is it", fetch))).rejects.toThrow(
			/Repository not found/,
		);
	});
});

describe("grep.app provider", () => {
	it("splits repo:, path:, lang: and site: filters off the literal pattern", () => {
		expect(parseGrepAppQuery('"useEffectEvent(" repo:react/react path:packages/ lang:ts')).toEqual({
			query: "useEffectEvent(",
			repo: "react/react",
			path: "packages/",
			language: ["TypeScript"],
		});
		expect(parseGrepAppQuery("catch ( site:github.com/oven-sh/bun language:Zig")).toEqual({
			query: "catch (",
			repo: "oven-sh/bun",
			language: ["Zig"],
		});
	});

	it("keeps one source per file hit with its code snippets", async () => {
		// Live shape, 2026-12-06: one text block per file.
		const text = [
			"Repository: react/react",
			"Path: packages/eslint-plugin-react-hooks/src/rules/RulesOfHooks.ts",
			"URL: https://github.com/react/react/blob/main/packages/eslint-plugin-react-hooks/src/rules/RulesOfHooks.ts",
			"License: MIT",
			"",
			"Snippets:",
			"--- Snippet 1 (Line 165) ---",
			"function isUseEffectEventIdentifier(node: Node): boolean {",
			"  return node.name === 'useEffectEvent';",
			"}",
			"",
			"Repository: oxc-project/oxc",
			"Path: crates/oxc_linter/src/rules/react/rules_of_hooks.rs",
			"URL: https://github.com/oxc-project/oxc/blob/main/crates/oxc_linter/src/rules/react/rules_of_hooks.rs",
			"License: MIT",
			"",
			"Snippets:",
			"--- Snippet 1 (Line 167) ---",
			'    let message = format!("useEffectEvent");',
			"",
			"--- Snippet 2 (Line 181) ---",
			"    pub(super) fn use_effect_event_inline_escape(span: Span) {",
		].join("\n");
		const { fetch, codes } = recordingFetch(text);

		const response = await new GrepAppProvider().search(params("useEffectEvent lang:typescript", fetch));

		expect(codes[0]).toContain("GrepApp.searchgithub(");
		expect(codes[0]).toContain('language=["TypeScript"]');
		expect(response.provider).toBe("grepapp");
		expect(response.sources.map(source => source.title)).toEqual([
			"react/react/packages/eslint-plugin-react-hooks/src/rules/RulesOfHooks.ts",
			"oxc-project/oxc/crates/oxc_linter/src/rules/react/rules_of_hooks.rs",
		]);
		expect(response.sources[0].url).toBe(
			"https://github.com/react/react/blob/main/packages/eslint-plugin-react-hooks/src/rules/RulesOfHooks.ts",
		);
		expect(response.sources[0].snippet).toBe(
			"Line 165:\nfunction isUseEffectEventIdentifier(node: Node): boolean {\n  return node.name === 'useEffectEvent';\n}",
		);
		expect(response.sources[1].snippet).toContain("Line 181:");
	});

	it("answers a no-match search with no sources instead of failing", async () => {
		// Live: the upstream reports an empty search as an error payload.
		const { fetch } = recordingFetch({ error: "No results found for your query.\n\nIMPORTANT: literal patterns." });
		const response = await new GrepAppProvider().search(params("function useEffectEvent repo:react/react", fetch));
		expect(response.sources).toEqual([]);
	});
});
