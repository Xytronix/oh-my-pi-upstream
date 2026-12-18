import { describe, expect, it } from "bun:test";
import type { AuthCredentialStore } from "../src/auth-storage";
import { AuthStorage } from "../src/auth-storage";
import type { FetchImpl } from "../src/types";
import { operaNeonUsageProvider, parseOperaUsageReport } from "../src/usage/opera-neon";

const capabilities = {
	account_type: "key_original_founder",
	access: { package: "neon_kof", end_date: "2027-07-24T00:00:00Z" },
	limits: {
		aria_chat: { period: "daily", value: 300 },
		claude_opus_4_8_daily: { period: "daily", value: 20 },
		one_minute_research_monthly: { period: "monthly", value: 50 },
	},
};

function makeStore(): AuthCredentialStore {
	return {
		close() {},
		listAuthCredentials() {
			return [];
		},
		updateAuthCredential() {},
		async deleteAuthCredential() {
			return false;
		},
		tryDisableAuthCredentialIfMatches() {
			return false;
		},
		async replaceAuthCredentials() {
			return [];
		},
		async upsertAuthCredential() {
			return [];
		},
		async deleteAuthCredentials() {},
		getCache() {
			return null;
		},
		setCache() {},
		cleanExpiredCache() {},
	};
}

describe("Opera Neon usage provider", () => {
	it("normalizes the observed daily chat window", () => {
		const report = parseOperaUsageReport(
			capabilities,
			{ known: true, chat_requests_available: 257, chat_requests_max: 300 },
			1_700_000_000_000,
		);
		expect(report?.provider).toBe("opera-neon");
		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "opera-neon:aria_chat",
			label: "Daily chat requests",
			status: "ok",
			amount: {
				used: 43,
				remaining: 257,
				limit: 300,
				usedFraction: 43 / 300,
				remainingFraction: 257 / 300,
				unit: "requests",
			},
			window: { id: "daily", label: "Daily" },
		});
		expect(report?.metadata).toMatchObject({ accountType: "key_original_founder", package: "neon_kof" });
	});

	it("keeps capability-only usage unknown until a-chat reports remaining quota", () => {
		const report = parseOperaUsageReport(capabilities, { known: false }, 1_700_000_000_000);
		expect(report?.limits[0]).toMatchObject({
			id: "opera-neon:aria_chat",
			status: "unknown",
			amount: { limit: 300, unit: "requests" },
		});
		expect(report?.limits[0]?.amount.used).toBeUndefined();
		expect(report?.notes?.join(" ")).toContain("last-observed");
	});

	it("rejects a capabilities payload with no usable quota", () => {
		expect(parseOperaUsageReport({ limits: {} }, { known: false })).toBeNull();
	});

	it("adds one limit per shim count: capped, uncapped, and monthly", () => {
		const fetchedAt = Date.parse("2026-11-13T16:00:00Z");
		const report = parseOperaUsageReport(
			capabilities,
			{
				known: false,
				shim_counts: [
					{
						key: "claude_opus_5_daily",
						period: "daily",
						used: 1,
						limit: 20,
						resets_at: "2026-11-14T00:00:00Z",
						models: ["claude-opus-5-5"],
						match: "prefix",
					},
					{ key: "model:gpt-6.1-sol", period: "daily", used: 1, resets_at: "2026-11-14T00:00:00Z" },
					{ key: "operator_monthly", period: "monthly", used: 1, limit: 200, resets_at: "2026-12-01T00:00:00Z" },
					{ key: "broken" },
				],
			},
			fetchedAt,
		);
		const limits = report?.limits ?? [];
		// The real throttling row stays first and unchanged; the malformed entry is dropped.
		expect(limits.map(limit => limit.id)).toEqual([
			"opera-neon:aria_chat",
			"opera-neon:shim:claude_opus_5_daily",
			"opera-neon:shim:model:gpt-6.1-sol",
			"opera-neon:shim:operator_monthly",
		]);
		const [, opus, sol, operator] = limits;
		expect(opus).toMatchObject({
			label: "Claude Opus 5 daily (claude-opus-5-5)",
			scope: { modelId: "claude-opus-5-5", windowId: "daily" },
			window: { id: "daily", durationMs: 86_400_000, resetsAt: Date.parse("2026-11-14T00:00:00Z") },
			amount: { used: 1, limit: 20, remaining: 19, usedFraction: 0.05, unit: "requests" },
			status: "ok",
			notes: ["Model mapping inferred from a key prefix match."],
		});
		expect(sol).toMatchObject({
			label: "gpt-6.1-sol daily",
			scope: { modelId: "gpt-6.1-sol" },
			amount: { used: 1, unit: "requests" },
			status: "unknown",
		});
		expect(sol?.amount.limit).toBeUndefined();
		expect(sol?.amount.usedFraction).toBeUndefined();
		expect(sol?.notes).toBeUndefined();
		expect(operator).toMatchObject({
			label: "Do runs monthly",
			// November has 30 days; the window ends at the shim's reset.
			window: { id: "monthly", durationMs: 30 * 86_400_000, resetsAt: Date.parse("2026-12-01T00:00:00Z") },
			amount: { used: 1, limit: 200, remaining: 199 },
		});
		expect(report?.notes?.join(" ")).toContain("Neon browser usage is not included");
	});

	it("fetches both shim endpoints with the shim bearer", async () => {
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const headers = new Headers(init?.headers);
			calls.push({ url: String(input), authorization: headers.get("authorization") });
			const body = String(input).endsWith("/limits")
				? capabilities
				: { known: true, chat_requests_available: 299, chat_requests_max: 300 };
			return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		};
		const report = await operaNeonUsageProvider.fetchUsage(
			{
				provider: "opera-neon",
				credential: { type: "api_key", apiKey: "shim-secret" },
				baseUrl: "http://shim/v1",
			},
			{ fetch },
		);
		expect(report?.limits[0]?.amount.remaining).toBe(299);
		expect(calls).toEqual([
			{ url: "http://shim/v1/limits", authorization: "Bearer shim-secret" },
			{ url: "http://shim/v1/usage", authorization: "Bearer shim-secret" },
		]);
	});

	it("registers in AuthStorage", () => {
		const storage = new AuthStorage(makeStore());
		try {
			expect(storage.usage.providerFor("opera-neon")).toBe(operaNeonUsageProvider);
		} finally {
			storage.close();
		}
	});
});
