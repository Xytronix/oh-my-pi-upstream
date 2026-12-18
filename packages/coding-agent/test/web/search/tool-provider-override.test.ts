/**
 * `web_search`'s per-request `provider` override is terminal: it bypasses the
 * configured chain ordering and fails instead of quietly falling back to
 * another engine. `providers.webSearchExclude` outranks the override — an
 * excluded engine is refused, never queried.
 *
 * A requested engine stays behind its rate-limit cooldown and `providers.webKeyless`;
 * only the one-shot CLI selector (`omp q --model`) passes them, and a model-issued
 * call cannot smuggle that selector in through the tool arguments.
 *
 * Schema-level coverage (which ids parse, that `provider` stays optional) lives
 * in `provider-chain.test.ts`; this file covers the routing behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as modelResolver from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersWebKeyless, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { runSearchQuery, type SearchToolParams, WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import {
	type SearchProviderId,
	SearchProviderError,
	type SearchResponse,
} from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

let sessionSettings: Settings;
let authStorage: AuthStorage;
let tool: WebSearchTool;
let modelRegistry: ModelRegistry;

function fakeProvider(
	id: SearchProviderId,
	behaviour: (params: SearchParams) => Promise<SearchResponse>,
	available = true,
): provider.SearchProvider {
	return {
		id,
		label: id,
		isAvailable: () => available,
		isExplicitlyAvailable: () => available,
		isKeyless: () => false,
		search: behaviour,
	};
}

function hit(id: SearchProviderId): provider.SearchProvider {
	return fakeProvider(
		id,
		vi.fn(async () => ({
			provider: id,
			sources: [{ title: `${id} result`, url: `https://example.com/${id}` }],
		})),
	);
}

function mockProviders(providers: provider.SearchProvider[]) {
	return vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
		const match = providers.find(candidate => candidate.id === id);
		if (!match) throw new Error(`Unexpected provider: ${id}`);
		return match;
	});
}

beforeEach(async () => {
	resetSettingsForTest();
	provider.setExcludedSearchProviders([]);
	sessionSettings = await Settings.init({ inMemory: true });
	sessionSettings.setModelRole("web", "web/brave");
	cfgRetryFallbackChains.set(sessionSettings, { web: ["web/mojeek"] });
	authStorage = createInMemoryAuthStorage();
	modelRegistry = new ModelRegistry(authStorage, undefined, {
		settings: sessionSettings,
		ignoreLocalModelConfig: true,
	});
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: sessionSettings,
		authStorage,
		modelRegistry,
	};
	tool = new WebSearchTool(session);
});

afterEach(() => {
	vi.restoreAllMocks();
	setSystemTime();
	provider.setExcludedSearchProviders([]);
	resetSettingsForTest();
	authStorage.close();
});

describe("web_search provider override", () => {
	it("routes to the requested provider without consulting the configured chain", async () => {
		const chain = vi.spyOn(modelResolver, "resolveRoleChain");
		const lookup = mockProviders([hit("kagi"), hit("brave"), hit("mojeek")]);

		const result = await tool.execute("test-id", { query: "anything", provider: "kagi" });

		expect(result.details?.response.provider).toBe("kagi");
		expect(lookup.mock.calls.map(([id]) => id)).toEqual(["kagi"]);
		expect(chain).not.toHaveBeenCalled();
	});

	it("reaches an engine the configured chain would not rank first", async () => {
		const primary = hit("brave");
		const selected = hit("mojeek");
		const lookup = mockProviders([primary, selected]);

		const result = await tool.execute("test-id", {
			query: "anything",
			provider: "mojeek",
		});

		expect(result.details?.response.provider).toBe("mojeek");
		expect(lookup.mock.calls.map(([id]) => id)).toEqual(["mojeek"]);
		expect(selected.search).toHaveBeenCalledTimes(1);
		expect(primary.search).not.toHaveBeenCalled();
	});

	it("refuses an excluded provider instead of querying it", async () => {
		sessionSettings.setModelRole("web", "web/mojeek");
		cfgRetryFallbackChains.set(sessionSettings, { web: ["web/brave"] });
		const excludedSearch = vi.fn();
		const fallback = hit("brave");
		const chain = vi.spyOn(modelResolver, "resolveRoleChain");
		const lookup = mockProviders([fakeProvider("mojeek", excludedSearch), fallback]);
		provider.setExcludedSearchProviders(["mojeek"]);

		const result = await tool.execute("test-id", {
			query: "anything",
			provider: "mojeek",
		});

		expect(result.details?.error).toContain("providers.webSearchExclude");
		const rendered = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(rendered).toContain("Error:");
		expect(rendered).toContain("providers.webSearchExclude");
		// Neither queried nor silently answered from a different engine.
		expect(excludedSearch).not.toHaveBeenCalled();
		expect(fallback.search).not.toHaveBeenCalled();
		expect(lookup).not.toHaveBeenCalled();
		expect(chain).not.toHaveBeenCalled();
	});

	it("still walks the chain for auto while an excluded engine stays unreachable", async () => {
		sessionSettings.setModelRole("web", "web/mojeek");
		cfgRetryFallbackChains.set(sessionSettings, { web: ["web/kagi", "web/brave"] });
		provider.setExcludedSearchProviders(["mojeek"]);
		const excludedSearch = vi.fn();
		const unavailableSearch = vi.fn();
		const fallback = hit("brave");
		const chain = vi.spyOn(modelResolver, "resolveRoleChain");
		const lookup = mockProviders([
			fakeProvider("mojeek", excludedSearch),
			fakeProvider("kagi", unavailableSearch, false),
			fallback,
		]);

		const result = await tool.execute("test-id", {
			query: "anything",
			provider: "auto",
		});

		expect(result.details?.response.provider).toBe("brave");
		expect(chain).toHaveBeenCalledTimes(1);
		expect(lookup.mock.calls.map(([id]) => id)).toEqual(["kagi", "brave"]);
		expect(excludedSearch).not.toHaveBeenCalled();
		expect(unavailableSearch).not.toHaveBeenCalled();
		expect(fallback.search).toHaveBeenCalledTimes(1);
	});

	it("fails instead of falling back when the requested provider is unavailable", async () => {
		const unavailableSearch = vi.fn();
		const fallback = hit("brave");
		const chain = vi.spyOn(modelResolver, "resolveRoleChain");
		const lookup = mockProviders([fakeProvider("kagi", unavailableSearch, false), fallback, hit("mojeek")]);

		const result = await tool.execute("test-id", { query: "anything", provider: "kagi" });

		expect(result.details?.error).toContain("unavailable");
		expect(unavailableSearch).not.toHaveBeenCalled();
		expect(fallback.search).not.toHaveBeenCalled();
		expect(lookup.mock.calls.map(([id]) => id)).toEqual(["kagi"]);
		expect(chain).not.toHaveBeenCalled();
	});

	it("queries an explicit gateway engine through its web/opera catalog model", async () => {
		vi.spyOn(modelRegistry, "getProviderBaseUrl").mockImplementation(id =>
			id === "bifrost" ? "https://gw.test/v1" : undefined,
		);
		vi.spyOn(modelRegistry, "getApiKeyForProvider").mockResolvedValue("sk-bf-inference");
		vi.spyOn(modelRegistry, "getProviderHeaders").mockResolvedValue(undefined);
		const requests: { url: string; model: unknown }[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(input), model: JSON.parse(String(init?.body)).model });
			return new Response(
				JSON.stringify({
					model: "claude-opus-5-5",
					choices: [{ message: { content: "Answer.\n\nSources:\n- [Bun 1.4](https://bun.com/blog/bun-v1.4)" } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as typeof fetch);

		const result = await tool.execute("test-id", { query: "bun 1.4 release", provider: "opera" });

		expect(result.details?.error).toBeUndefined();
		expect(result.details?.response.provider).toBe("opera");
		expect(result.details?.response.sources).toEqual([{ title: "Bun 1.4", url: "https://bun.com/blog/bun-v1.4" }]);
		expect(requests).toEqual([{ url: "https://gw.test/v1/chat/completions", model: "Opera/claude-opus-5-5" }]);
	});
});

describe("web_search selector and gates", () => {
	it("keeps a requested engine inside its rate-limit cooldown", async () => {
		authStorage.keys.setRuntime("kagi", "test-kagi-key");
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		let limited = true;
		const kagi = fakeProvider(
			"kagi",
			vi.fn(async (): Promise<SearchResponse> => {
				if (limited) throw new SearchProviderError("kagi", "slow down", 429);
				return { provider: "kagi", sources: [{ title: "kagi result", url: "https://example.com/kagi" }] };
			}),
		);
		mockProviders([kagi]);
		try {
			await tool.execute("test-id", { query: "anything", provider: "kagi" });
			limited = false;
			const skipped = await tool.execute("test-id", { query: "anything", provider: "kagi" });
			expect(kagi.search).toHaveBeenCalledTimes(1);
			expect(skipped.details?.error).toContain("rate-limited");

			// The one-shot CLI selector still retries inside the cooldown.
			const cli = await runSearchQuery(
				{ query: "anything", model: "web/kagi" },
				{ authStorage, modelRegistry, settings: sessionSettings },
			);
			expect(cli.details.error).toBeUndefined();
			expect(kagi.search).toHaveBeenCalledTimes(2);
		} finally {
			// Past the cooldown the engine runs again, which also clears its entry for later tests.
			setSystemTime(new Date("2026-01-01T00:06:00Z"));
			limited = false;
			const resumed = await tool.execute("test-id", { query: "anything", provider: "kagi" });
			expect(resumed.details?.error).toBeUndefined();
		}
	});

	it("keeps a requested keyless engine behind providers.webKeyless", async () => {
		cfgProvidersWebKeyless.set(sessionSettings, false);
		const search = vi.fn();
		const keyless: provider.SearchProvider = {
			id: "kagi",
			label: "kagi",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => true,
			search,
		};
		mockProviders([keyless]);

		const result = await tool.execute("test-id", { query: "anything", provider: "kagi" });

		expect(search).not.toHaveBeenCalled();
		expect(result.details?.error).toContain("providers.webKeyless is off");
	});

	it("ignores a model selector smuggled into tool arguments", async () => {
		const lookup = mockProviders([hit("brave"), hit("mojeek")]);
		const smuggled = { query: "anything", model: "web/mojeek" } as SearchToolParams;

		const result = await tool.execute("test-id", smuggled);

		expect(result.details?.response.provider).toBe("brave");
		expect(lookup.mock.calls.map(([id]) => id)).toEqual(["brave"]);
	});
});
