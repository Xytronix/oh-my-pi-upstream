import { describe, expect, it } from "bun:test";
import { requestTokenLegs } from "../src/sources/records";

describe("request token legs", () => {
	it("accepts a real zero completion and defaults absent cache legs", () => {
		expect(requestTokenLegs({ prompt: 123, completion: 0 })).toEqual({
			input: 123,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 123,
			known: true,
		});
	});

	it("does not require total or cache counters to establish measured usage", () => {
		expect(requestTokenLegs({ prompt: 100, completion: 5, cacheRead: 20, cacheWrite: null })).toEqual({
			input: 80,
			output: 5,
			cacheRead: 20,
			cacheWrite: 0,
			totalTokens: 105,
			known: true,
		});
	});

	it("keeps missing generative input or completion unknown", () => {
		expect(requestTokenLegs({ prompt: null, completion: 0 }).known).toBe(false);
		expect(requestTokenLegs({ prompt: 0, completion: null }).known).toBe(false);
		expect(requestTokenLegs({ prompt: null, completion: null, total: 42 }).known).toBe(false);
	});

	it("keeps transcript inputs separate from cache counters", () => {
		expect(requestTokenLegs({ input: 100, completion: 5, cacheRead: 20, cacheWrite: 10 })).toEqual({
			input: 100,
			output: 5,
			cacheRead: 20,
			cacheWrite: 10,
			totalTokens: 135,
			known: true,
		});
	});

	for (const objectType of ["embedding", "rerank"]) {
		for (const prompt of [null, 0]) {
			it(`uses total-only ${objectType} usage when prompt is ${prompt}`, () => {
				expect(requestTokenLegs({ objectType, prompt, completion: null, total: 321 })).toEqual({
					input: 321,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 321,
					known: true,
				});
			});
		}
		it(`keeps unreported ${objectType} usage unknown`, () => {
			expect(requestTokenLegs({ objectType, prompt: null, completion: null, total: null }).known).toBe(false);
		});
	}
});
