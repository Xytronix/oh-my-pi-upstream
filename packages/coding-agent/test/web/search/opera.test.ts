import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Api, AuthStorage, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import {
	extractOperaSources,
	normalizeOperaSearchResponse,
	OPERA_GROUNDED_MODEL,
	searchOpera,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/opera";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";

const PINNED_ENV = ["BIFROST_RESEARCH_PROVIDER", "BIFROST_OPERA_SEARCH_MODEL"] as const;
const saved: Partial<Record<(typeof PINNED_ENV)[number], string>> = {};

beforeEach(() => {
	for (const key of PINNED_ENV) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of PINNED_ENV) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

/** Stands in for ModelRegistry: only the provider-scoped lookups are used. */
function registry(configured = true): ModelRegistry {
	return {
		getProviderBaseUrl: (provider: string) =>
			configured && provider === "bifrost" ? "https://gw.test/v1/" : undefined,
		getApiKeyForProvider: async () => "sk-bf-inference",
		getProviderHeaders: async () => undefined,
	} as unknown as ModelRegistry;
}

function params(fetch: FetchImpl, modelRegistry = registry()): SearchParams {
	return {
		query: "bun 1.4 release",
		systemPrompt: "Web research assistant.",
		fetch,
		authStorage: {} as AuthStorage,
		model: {} as Model<Api>,
		modelRegistry,
	};
}

function completion(content: string, status = 200): Response {
	const body = status === 200 ? { model: "claude-opus-5-5", choices: [{ message: { content } }] } : "quota exceeded";
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("opera search provider", () => {
	it("asks the grounded Opera model for linked sources and parses them", async () => {
		const seen: { url: string; body: Record<string, unknown> }[] = [];
		const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			seen.push({ url: String(input), body: JSON.parse(String(init?.body)) });
			return completion("Bun 1.4 shipped.\n\nSources:\n- [Bun 1.4 | Bun Blog](https://bun.com/blog/bun-v1.4)");
		}) as FetchImpl;

		const response = await searchOpera(params(fetch));

		expect(seen[0].url).toBe("https://gw.test/v1/chat/completions");
		expect(seen[0].body.model).toBe(OPERA_GROUNDED_MODEL);
		const [system, user] = seen[0].body.messages as { role: string; content: string }[];
		expect(system.content).toContain("Web research assistant.");
		expect(system.content).toContain("markdown link");
		expect(user).toEqual({ role: "user", content: "bun 1.4 release" });
		expect(response).toMatchObject({
			provider: "opera",
			model: "claude-opus-5-5",
			sources: [{ title: "Bun 1.4 | Bun Blog", url: "https://bun.com/blog/bun-v1.4" }],
		});
	});

	it("recovers scheme-less references from the Sources section", () => {
		// Shape Opera answers with when it ignores the link format (observed live).
		const answer = [
			"Rust 1.95 adds cfg_select! and Node.js-style tooling.",
			"",
			"### Sources",
			"- Official announcement: blog.rust-lang.org/2026/04/16/Rust-1.95.0/",
			"- Detailed changelog: releases.rs/docs/1.95.0/",
			'- Coverage: Phoronix, "Rust 1.95 Released"',
		].join("\n");

		expect(extractOperaSources(answer, 10)).toEqual([
			{ title: "Official announcement", url: "https://blog.rust-lang.org/2026/04/16/Rust-1.95.0/" },
			{ title: "Detailed changelog", url: "https://releases.rs/docs/1.95.0/" },
		]);
	});

	it("dedupes links cited both inline and in the list, honouring the limit", () => {
		const answer =
			"See [docs](https://a.test/x) and https://a.test/x, plus https://b.test/y.\n\nSources:\n[c](https://c.test/z)";
		const sources = extractOperaSources(answer, 2);
		expect(sources.map(source => source.url)).toEqual(["https://a.test/x", "https://c.test/z"]);
	});

	it("treats an empty answer as a sourceless failure", () => {
		expect(() => normalizeOperaSearchResponse({ choices: [{ message: { content: "" } }] }, 10)).toThrow(
			SearchProviderError,
		);
	});

	it("classifies quota failures and a missing gateway provider", async () => {
		const quota = (async () => completion("", 429)) as unknown as FetchImpl;
		await expect(searchOpera(params(quota))).rejects.toThrow("opera: credits exhausted");

		const unused = (async () => completion("unused")) as unknown as FetchImpl;
		await expect(searchOpera(params(unused, registry(false)))).rejects.toThrow(
			'Opera search needs a "bifrost" gateway provider',
		);
	});
});
