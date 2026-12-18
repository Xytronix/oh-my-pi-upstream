import { describe, expect, it } from "bun:test";
import type { AuthCredentialStore } from "../src/auth-storage";
import { AuthStorage } from "../src/auth-storage";
import type { FetchImpl } from "../src/types";
import { buildXAICliBillingUrl } from "../src/registry/oauth/xai-oauth";
import { xaiGrokBuildUsageProvider } from "../src/usage/xai-oauth";

const ACCESS_TOKEN = "header.eyJzdWIiOiJhY2NvdW50LWdyb2stYnVpbGQifQ.signature";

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

describe("xAI Grok Build usage provider", () => {
	it("reports Grok Build billing under the xai-grok-build provider identity", async () => {
		const payload = {
			config: {
				creditUsagePercent: 37,
				currentPeriod: {
					start: "2026-09-01T00:00:00.000Z",
					end: "2026-09-08T00:00:00.000Z",
					type: "USAGE_PERIOD_TYPE_WEEKLY",
				},
				productUsage: [{ product: "GrokBuild", usagePercent: 31 }],
			},
		};
		const calls: string[] = [];
		const fetch: FetchImpl = async input => {
			calls.push(String(input));
			return new Response(JSON.stringify(payload), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		const report = await xaiGrokBuildUsageProvider.fetchUsage(
			{
				provider: "xai-grok-build",
				credential: {
					type: "oauth",
					accessToken: ACCESS_TOKEN,
					refreshToken: "refresh-token",
					expiresAt: Date.now() + 60 * 60_000,
					accountId: "account-grok-build",
					email: "grok-build@example.com",
				},
			},
			{ fetch },
		);

		expect(report?.provider).toBe("xai-grok-build");
		expect(report?.limits.map(limit => limit.id)).toEqual([
			"xai-grok-build:credits:1w",
			"xai-grok-build:product:grokbuild:1w",
		]);
		expect(report?.limits.every(limit => limit.scope.provider === "xai-grok-build")).toBe(true);
		expect(report?.limits[1]?.amount.usedFraction).toBeCloseTo(0.31, 5);
		expect(calls).toEqual([buildXAICliBillingUrl()]);
	});

	it("is registered for AuthStorage usage collection", () => {
		const storage = new AuthStorage(makeStore());
		try {
			expect(storage.usage.providerFor("xai-grok-build")).toBe(xaiGrokBuildUsageProvider);
		} finally {
			storage.close();
		}
	});
});
