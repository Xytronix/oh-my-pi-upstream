import { describe, expect, test } from "bun:test";
import { fetchTypeSafeModels } from "../src/discovery/typesafe";
import { resolveProviderModels } from "../src/model-manager";
import { typesafeModelManagerOptions } from "../src/provider-models/special";
import type { FetchImpl, ModelSpec } from "../src/types";
import { jsonFetch } from "./helpers/ucatalog2";

/** Discovery-owned fields shared by every judge row; cost is not pinned here. */
type Judge = Partial<ModelSpec<"typesafe">>;
const judge = (id: string, name: string, overrides: Judge = {}): Judge => ({
	id,
	name,
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "https://typesafe.test",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	supportsTools: false,
	contextWindow: null,
	maxTokens: null,
	...overrides,
});

describe("TypeSafe model discovery", () => {
	test("authenticates GET /v1/models and maps the official envelope", async () => {
		const { fetch, calls } = jsonFetch({
			models: [
				{ name: "jev-latest", description: "TypeSafe jev", release_date: "2026-09-01" },
				{ name: "jev-fast", description: "TypeSafe jev Fast", release_date: "2026-09-12" },
			],
		});
		const models = await fetchTypeSafeModels({ apiKey: "ts-secret", baseUrl: "https://typesafe.test/", fetch });
		expect(calls.map(call => [call.url, call.init?.method, call.init?.headers])).toEqual([
			["https://typesafe.test/v1/models", "GET", { Accept: "application/json", Authorization: "Bearer ts-secret" }],
		]);
		// Documented JEV models accept image assets within their 64K window; undocumented ones stay unknown.
		expect(models).toMatchObject([
			judge("jev-latest", "TypeSafe jev", { input: ["text", "image"], contextWindow: 64000 }),
			judge("jev-fast", "TypeSafe jev Fast"),
		]);
	});

	test.each<[string, FetchImpl]>([
		["unauthorized", async () => new Response("unauthorized", { status: 401 })],
		["malformed envelope", async () => Response.json({ data: [] })],
		["malformed JSON", async () => new Response("not json")],
		["malformed card", async () => Response.json({ models: [{ name: "jev-broken" }] })],
		["transport failure", async () => Promise.reject(new Error("offline"))],
	])("rejects a %s response without inventing models", async (_label, fetch) => {
		expect(await fetchTypeSafeModels({ apiKey: "k", fetch })).toBeNull();
	});

	test("manager keeps the offline seed and enables authoritative live discovery with credentials", async () => {
		const { fetch } = jsonFetch({
			models: [{ name: "jev-enterprise", description: "Jev Enterprise", release_date: "2026-09-10" }],
		});
		const options = typesafeModelManagerOptions({ apiKey: "ts-key", baseUrl: "https://typesafe.internal/", fetch });
		expect(options.providerId).toBe("typesafe");
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const offline = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "offline");
		expect(offline.models.map(model => [model.id, model.baseUrl])).toEqual([
			["jev-latest", "https://typesafe.internal"],
			["jev-preview", "https://typesafe.internal"],
			["jev-1.13.0", "https://typesafe.internal"],
			["jev-1.14.0", "https://typesafe.internal"],
			["jev-1.16.0", "https://typesafe.internal"],
		]);
		// The listing names aliases only; versioned seeds stay routable beside it.
		expect((await options.fetchDynamicModels?.())?.map(model => model.id)).toEqual([
			"jev-enterprise",
			"jev-latest",
			"jev-preview",
			"jev-1.13.0",
			"jev-1.14.0",
			"jev-1.16.0",
		]);
	});
});
