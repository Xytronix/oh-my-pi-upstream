import { describe, expect, it } from "bun:test";
import {
	candidateCatalogueDigest,
	DecisionCache,
	DECISION_CACHE_TTL_MS,
	decisionCacheKey,
	isCacheable,
	questionsDigest,
} from "@oh-my-pi/pi-coding-agent/decision/cache";
import { choiceQuestion, testRequest, testResult } from "./fixtures";

function key(overrides: Partial<Parameters<typeof decisionCacheKey>[0]> = {}): string {
	return decisionCacheKey({
		feature: "skills",
		policyVersion: 1,
		backendId: "typesafe",
		modelVersion: "jev-1.12",
		requestedModel: "jev-1.12",
		privacyMode: "full-context",
		request: testRequest(),
		...overrides,
	});
}

describe("decision cache key (report §5.8)", () => {
	it("changes when the candidate catalogue is merely REORDERED", () => {
		const reordered = testRequest({
			questions: [
				choiceQuestion({
					candidates: [
						{ id: "cand-b", label: "b", text: "beta" },
						{ id: "cand-a", label: "a", text: "alpha" },
					],
				}),
			],
		});
		expect(key({ request: reordered })).not.toBe(key());
		expect(candidateCatalogueDigest(reordered.questions)).not.toBe(candidateCatalogueDigest(testRequest().questions));
	});

	it("changes when a candidate's text changes", () => {
		const edited = testRequest({
			questions: [
				choiceQuestion({
					candidates: [
						{ id: "cand-a", label: "a", text: "alpha prime" },
						{ id: "cand-b", label: "b", text: "beta" },
					],
				}),
			],
		});
		expect(key({ request: edited })).not.toBe(key());
	});

	it("changes on a skill or tool catalogue digest change", () => {
		expect(key({ skillCatalogueDigest: "skills-1" })).not.toBe(key());
		expect(key({ toolCatalogueDigest: "tools-1" })).not.toBe(key());
		expect(key({ skillCatalogueDigest: "skills-1" })).not.toBe(key({ skillCatalogueDigest: "skills-2" }));
	});

	it("changes on a policy version bump", () => {
		expect(key({ policyVersion: 2 })).not.toBe(key());
	});

	it("changes on model, requested model, backend and privacy mode", () => {
		expect(key({ modelVersion: "jev-1.13" })).not.toBe(key());
		expect(key({ requestedModel: "@smol|smol=x" })).not.toBe(key());
		expect(key({ backendId: "completion" })).not.toBe(key());
		expect(key({ privacyMode: "metadata" })).not.toBe(key());
	});

	it("changes on workspace, permission scope and state payload", () => {
		const request = testRequest();
		expect(key({ request: { ...request, state: { ...request.state, workspaceId: "dirty:abc" } } })).not.toBe(key());
		expect(key({ request: { ...request, state: { ...request.state, permissionScopeId: "perm-2" } } })).not.toBe(
			key(),
		);
		expect(key({ request: { ...request, state: { ...request.state, payload: { query: "beta" } } } })).not.toBe(key());
	});

	it("changes when a question's instructions or version change", () => {
		expect(key({ request: testRequest({ questions: [choiceQuestion({ instructions: "pick two" })] }) })).not.toBe(
			key(),
		);
		expect(key({ request: testRequest({ questions: [choiceQuestion({ version: 2 })] }) })).not.toBe(key());
		expect(questionsDigest([choiceQuestion()])).toBe(questionsDigest([choiceQuestion()]));
	});
	it("distinguishes a remapped label from its old local candidate id", () => {
		const remapped = testRequest({
			questions: [
				choiceQuestion({
					candidates: [
						{ id: "cand-b", label: "a", text: "alpha" },
						{ id: "cand-a", label: "b", text: "beta" },
					],
				}),
			],
		});
		expect(key({ request: remapped })).not.toBe(key());
	});

	it("canonicalizes object key order without conflating text with JSON objects", () => {
		const first = testRequest();
		first.state.payload = { query: "alpha", metadata: { a: 1, b: 2 } };
		const second = testRequest();
		second.state.payload = { metadata: { b: 2, a: 1 }, query: "alpha" };
		expect(key({ request: first })).toBe(key({ request: second }));
		second.state.payload = JSON.stringify(first.state.payload);
		expect(key({ request: first })).not.toBe(key({ request: second }));
	});
});

describe("cacheability", () => {
	it("is false when any question opts out", () => {
		expect(isCacheable(testRequest())).toBe(true);
		expect(isCacheable(testRequest({ questions: [choiceQuestion({ cacheable: false })] }))).toBe(false);
		expect(isCacheable(testRequest({ questions: [] }))).toBe(false);
	});
});

describe("DecisionCache", () => {
	it("serves an exact hit and counts hits/misses", () => {
		const cache = new DecisionCache();
		const result = testResult({});
		expect(cache.get("k")).toBeUndefined();
		cache.set("k", result);
		expect(cache.get("k")).toEqual(result);
		expect(cache.stats).toEqual({ size: 1, hits: 1, misses: 1 });
	});

	it("expires entries after the TTL", () => {
		let now = 1_000;
		const cache = new DecisionCache(DECISION_CACHE_TTL_MS, () => now);
		cache.set("k", testResult({}));
		now += DECISION_CACHE_TTL_MS - 1;
		expect(cache.get("k")).toBeDefined();
		now += 1;
		expect(cache.get("k")).toBeUndefined();
		expect(cache.stats.size).toBe(0);
	});

	it("drops everything on session switch / compaction", () => {
		const cache = new DecisionCache();
		cache.set("k", testResult({}));
		cache.invalidateAll();
		expect(cache.get("k")).toBeUndefined();
	});
});
