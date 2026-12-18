import { describe, expect, test } from "bun:test";
import { BUILT_IN_DISCOVERY_CACHE_TTL_MS, DISCOVERY_CACHE_TTL_MS } from "../src/config/model-provider-discovery";

describe("discovery TTL minify safety", () => {
	test("historical and built-in TTL names share the same value", () => {
		expect(DISCOVERY_CACHE_TTL_MS).toBe(2 * 60 * 60 * 1000);
		expect(BUILT_IN_DISCOVERY_CACHE_TTL_MS).toBe(DISCOVERY_CACHE_TTL_MS);
	});
});
