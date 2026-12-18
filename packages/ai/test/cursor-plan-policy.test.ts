import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";

/** Real Cursor gRPC refusal bodies, trimmed to the fields omp classifies on. */
const FREE_PLAN =
	'Connect error resource_exhausted: Error [details: aiserver.v1.ErrorDetails: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Named models unavailable","detail":"Free plans can only use Auto. Switch to Auto or upgrade plans to continue.","isRetryable":false}}]';
const START_PLAN =
	'Connect error resource_exhausted: Error [details: aiserver.v1.ErrorDetails: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Model unavailable on Start","detail":"Start includes Composer 2.5, Cursor Grok 4.6, and Cursor Grok 4.5 with fixed settings. Switch to an included model to continue.","isRetryable":false}}]';
/** Genuine transient capacity — no plan gate, must stay rotatable-but-transient. */
const BARE_CAPACITY = "Connect error resource_exhausted: Error";

function classify(message: string, provider: string): number {
	return AIError.classifyMessage({ errorMessage: message, provider, model: "cursor/cursor-grok-4.6" });
}

describe("cursor plan-gate refusals classify as account policy", () => {
	it("flags the Free-plan named-model refusal", () => {
		expect(AIError.is(classify(FREE_PLAN, "cursor"), AIError.Flag.AccountPolicy)).toBe(true);
	});

	it("flags the Start-plan fixed-settings refusal", () => {
		expect(AIError.is(classify(START_PLAN, "cursor"), AIError.Flag.AccountPolicy)).toBe(true);
	});

	it("leaves a bare capacity resource_exhausted alone", () => {
		expect(AIError.is(classify(BARE_CAPACITY, "cursor"), AIError.Flag.AccountPolicy)).toBe(false);
	});

	it("classifies the same body forwarded by a gateway provider as a terminal model rejection", () => {
		const flags = classify(START_PLAN, "bifrost");
		expect(AIError.is(flags, AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.is(flags, AIError.Flag.AccountPolicy)).toBe(false);
		expect(AIError.retriable(flags)).toBe(false);
	});

	it("recognizes intermittent gateway DNS lookup errors as transient", () => {
		for (const message of ["getaddrinfo ENOTFOUND gateway.example.test", "lookup gateway.example.test: EAI_AGAIN"]) {
			const flags = AIError.classifyMessage({ errorMessage: message, provider: "bifrost" });
			expect(AIError.is(flags, AIError.Flag.Transient)).toBe(true);
			expect(AIError.retriable(flags)).toBe(true);
		}
	});

	it("classifies a native Cursor plan refusal as credential policy", () => {
		expect(AIError.is(classify(START_PLAN, "cursor"), AIError.Flag.AccountPolicy)).toBe(true);
	});

	it("keeps provider-less plan text out of generic account credential rotation", () => {
		expect(AIError.isAccountPolicyError(new Error(START_PLAN))).toBe(false);
		expect(AIError.isAccountPolicyError(new Error(FREE_PLAN))).toBe(false);
		expect(AIError.isAccountPolicyError(new Error(BARE_CAPACITY))).toBe(false);
	});
});
