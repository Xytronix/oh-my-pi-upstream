import { afterAll, afterEach, beforeEach, expect, it, vi } from "bun:test";
import { searchTavily } from "@oh-my-pi/pi-coding-agent/web/search/providers/tavily";
import type { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { captureJson, searchFixture, type SearchRequest } from "../helpers/ucodingagen7";

const authStorage = createInMemoryAuthStorage();
const params = searchFixture("tavily", authStorage);
let apiKey: string | undefined;
beforeEach(() => {
	apiKey = "test-tavily-key";
	vi.spyOn(authStorage.keys, "resolver").mockImplementation(
		provider => async () => (provider === "tavily" ? apiKey : undefined),
	);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => authStorage.close());

const publishedDate = "2026-03-01T00:00:00Z";
const first = { title: "One", url: "https://example.com/one", content: "First snippet", published_date: publishedDate };
const second = { url: "https://example.com/two", content: "Second snippet" };

it("sends fast depth without a topic or include_answer and maps request ID and results, never Tavily's answer", async () => {
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("latest ai news"),
		numSearchResults: 2,
		recency: "week",
		fetch: captureJson(requests, () =>
			Response.json({ answer: "Summary", request_id: "req-1", results: [first, second] }),
		),
	});
	expect(requests[0].body).toMatchObject({
		query: "latest ai news",
		max_results: 2,
		time_range: "week",
		search_depth: "fast",
		include_raw_content: false,
	});
	expect(requests[0].body).not.toHaveProperty("topic");
	expect(requests[0].body).not.toHaveProperty("include_answer");
	expect(response).toMatchObject({
		provider: "tavily",
		requestId: "req-1",
		authMode: "api_key",
		sources: [
			{ title: first.title, url: first.url, snippet: first.content, publishedDate, ageSeconds: expect.any(Number) },
			{ title: second.url, url: second.url, snippet: second.content },
		],
	});
	expect(response.answer).toBeUndefined();
});

it("retries an answer-only filtered response without time_range and returns only the fallback results", async () => {
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("release notes"),
		numSearchResults: 5,
		recency: "month",
		fetch: captureJson(requests, () =>
			Response.json(
				requests.length === 1
					? { answer: "Summary without sources", request_id: "initial", results: [] }
					: { answer: "Fallback", request_id: "retry", results: [first] },
			),
		),
	});
	expect(requests).toHaveLength(2);
	expect(requests[0].body).toMatchObject({ query: "release notes", max_results: 5, time_range: "month" });
	expect(requests[1].body).toMatchObject({ query: "release notes", max_results: 5 });
	expect(requests[1].body).not.toHaveProperty("time_range");
	expect(response).toMatchObject({
		requestId: "retry",
		sources: [{ title: first.title, url: first.url, snippet: first.content }],
	});
	expect(response.answer).toBeUndefined();
});

it("reports structured authentication errors", async () => {
	await expect(
		searchTavily({
			...params("bad auth"),
			fetch: async () => Response.json({ detail: { error: "invalid api key" } }, { status: 401 }),
		}),
	).rejects.toMatchObject({
		provider: "tavily",
		status: 401,
		message: "tavily: 401 unauthorized",
	} satisfies Partial<SearchProviderError>);
});

it("searches in keyless mode without a configured credential", async () => {
	apiKey = undefined;
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("keyless"),
		fetch: captureJson(requests, () => Response.json({ results: [first] })),
	});
	expect(requests[0].headers.get("X-Tavily-Access-Mode")).toBe("keyless");
	expect(requests[0].headers.has("Authorization")).toBe(false);
	expect(response).toMatchObject({ authMode: "keyless", sources: [{ url: first.url }] });
});

it("refuses keyless mode when a configured credential fails to resolve", async () => {
	apiKey = undefined;
	vi.spyOn(authStorage.keys, "source").mockReturnValue({ kind: "env", concrete: true });
	const requests: SearchRequest[] = [];
	await expect(
		searchTavily({ ...params("broken helper"), fetch: captureJson(requests, () => Response.json({})) }),
	).rejects.toThrow("Tavily credentials could not be resolved");
	expect(requests).toHaveLength(0);
});
