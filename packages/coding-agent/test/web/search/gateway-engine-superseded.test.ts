import { describe, expect, it } from "bun:test";
import { parseGatewaySearchEngines } from "@oh-my-pi/pi-coding-agent/web/search/gateway-engines";

describe("configured gateway engines whose id a built-in provider took", () => {
	it("keeps the setting loadable and lets the built-in answer the id", () => {
		// The documented example config declared grep.app as `grepapp` before it became built in.
		const engines = parseGatewaySearchEngines({
			grepapp: { label: "grep.app", server: "GrepApp", tool: "searchgithub", args: { query: "{query}" } },
			deepwiki: { server: "DeepWiki", tool: "ask_wiki_question", args: { question: "{query}" } },
			hexdocs: { server: "Hexdocs", tool: "search", args: { q: "{query}" } },
		});

		expect(engines.map(engine => engine.id as string)).toEqual(["hexdocs"]);
	});

	it("still rejects an engine that takes any other built-in id", () => {
		expect(() =>
			parseGatewaySearchEngines({ brave: { server: "Other", tool: "search", args: { q: "{query}" } } }),
		).toThrow(/id is taken by a built-in web search provider/);
	});
});
