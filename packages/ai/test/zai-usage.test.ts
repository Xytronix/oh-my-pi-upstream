import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchContext, UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { zaiRankingStrategy, zaiUsageProvider } from "@oh-my-pi/pi-ai/usage/zai";

const API_KEY: UsageFetchParams["credential"] = { type: "api_key", apiKey: "zai-test-key" };
const OAUTH: UsageFetchParams["credential"] = {
	type: "oauth",
	accessToken: "minted-id.minted-secret",
	accountId: "acc-1",
	email: "user@example.com",
};
const HOUR = 60 * 60 * 1000;

type Sink = { authorization?: string; urls?: string[] };

/** Fetch serving `payload` for the quota route; records the last Authorization header and every URL. */
function makeCtx(payload: unknown, sink: Sink = {}): UsageFetchContext {
	const fetch: FetchImpl = async (input, init) => {
		sink.urls?.push(String(input));
		sink.authorization = new Headers(init?.headers).get("Authorization") ?? undefined;
		const modelUsage = String(input).includes("/api/monitor/usage/model-usage");
		return Response.json(modelUsage ? { success: true, data: {} } : payload);
	};
	return { fetch };
}

async function fetchLimits(
	limits: unknown[],
	extra: Record<string, unknown> = {},
	credential = API_KEY,
	sink?: Sink,
): Promise<UsageReport> {
	const report = await zaiUsageProvider.fetchUsage!(
		{ provider: "zai", credential, signal: undefined },
		makeCtx({ success: true, data: { limits, ...extra } }, sink),
	);
	if (!report) throw new Error("expected a usage report");
	return report;
}

const pick = <K extends keyof UsageReport["limits"][number]["amount"]>(report: UsageReport, key: K) =>
	report.limits.map(limit => limit.amount[key]);

describe("zai usage provider", () => {
	it("preserves Z.AI token quota windows instead of treating them as separate accounts", async () => {
		const report = await fetchLimits([
			{
				type: "TIME_LIMIT",
				usage: 100,
				currentValue: 0,
				percentage: 0,
				unit: 5,
				number: 1,
				usageDetails: ["search-prime", "web-reader", "zread"].map(modelCode => ({ modelCode, usage: 0 })),
			},
			{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 },
			{ type: "TOKENS_LIMIT", percentage: 38, nextResetTime: 1783165208993, unit: 6, number: 7 },
		]);
		expect(report.limits.map(limit => [limit.id, limit.label, limit.scope.windowId, limit.scope.shared])).toEqual([
			["zai:features:zread:1mo", "ZAI Zread Quota", "1mo", false],
			["zai:tokens:5h", "ZAI 5 Hours Token Quota", "5h", true],
			["zai:tokens:1w", "ZAI Weekly Token Quota", "1w", true],
		]);
		expect(report.limits[0]?.scope.tier).toBe("zread");
		expect(report.limits.map(limit => limit.window?.durationMs)).toEqual([30 * 24 * HOUR, 5 * HOUR, 7 * 24 * HOUR]);
	});

	it("keeps distinct Z.AI quota windows without known durations", async () => {
		const report = await fetchLimits([
			{ type: "TOKENS_LIMIT", percentage: 30, unit: 7, number: 1 },
			{ type: "TOKENS_LIMIT", percentage: 40, unit: 8, number: 1 },
		]);
		const ranked = zaiRankingStrategy.findWindowLimits(report);
		expect([ranked.primary?.id, ranked.secondary?.id]).toEqual(["zai:tokens:1u7", "zai:tokens:1u8"]);
	});

	it("supports both api-key and oauth credentials, rejecting oauth rows with no access token", () => {
		const supports = (credential: UsageFetchParams["credential"]) =>
			zaiUsageProvider.supports!({ provider: "zai", credential, signal: undefined });
		expect([supports(API_KEY), supports(OAUTH), supports({ type: "oauth" })]).toEqual([true, true, false]);
	});

	it("fetches quota for an oauth sign-in credential using the minted key as the auth header", async () => {
		const sink: Sink & { urls: string[] } = { urls: [] };
		const report = await fetchLimits(
			[{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 }],
			{},
			OAUTH,
			sink,
		);
		expect(report.limits[0]?.id).toBe("zai:tokens:5h");
		expect(report.metadata?.accountId).toBe("acc-1");
		// Minted id.secret on api.z.ai accepts both auth schemes; Bearer is required
		// by the zcode-plan gateway, so it is sent uniformly.
		expect(sink.authorization).toBe("Bearer minted-id.minted-secret");
		expect(sink.urls[0]).toBe("https://api.z.ai/api/monitor/usage/quota/limit");
	});

	it("routes ZCode JWT credentials to the zcode-plan balance endpoint with a Bearer header", async () => {
		const sink: Sink & { urls: string[] } = { urls: [] };
		const credential: UsageFetchParams["credential"] = {
			type: "oauth",
			accessToken: "zcode-jwt",
			apiEndpoint: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
			accountId: "acc-1",
			email: "user@example.com",
		};
		const report = await zaiUsageProvider.fetchUsage!(
			// catalog baseUrl must NOT pull the request back to api.z.ai
			{ provider: "zai", credential, baseUrl: "https://api.z.ai/api/anthropic", signal: undefined },
			makeCtx(
				{
					code: 0,
					success: true,
					data: {
						plans: [{ name: "Start Plan", plan_id: "start-plan", status: "active" }],
						balances: [
							{
								entitlement_id: "prompts-5h",
								show_name: "Start Plan Prompts",
								total_units: 100,
								used_units: 25,
								remaining_units: 75,
								period_end: 1782656863,
								capabilities: ["model:glm-5.3"],
							},
						],
					},
				},
				sink,
			),
		);

		expect(sink.urls).toEqual(["https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=3.7.7"]);
		expect(sink.authorization).toBe("Bearer zcode-jwt");
		expect(report).not.toBeNull();
		expect(report!.limits).toHaveLength(1);
		expect(report!.limits[0]?.id).toBe("zai:requests:start-plan");
		expect(report!.limits[0]?.label).toBe("ZAI Start Plan Prompts");
		expect(report!.limits[0]?.amount.usedFraction).toBe(0.25);
		expect(report!.limits[0]?.window?.resetsAt).toBe(1782656863 * 1000);
		expect(report!.metadata?.plans).toEqual([{ name: "Start Plan", plan_id: "start-plan", status: "active" }]);
	});

	it("sends a stable UUID device id, without which the zcode-plan balance endpoint answers 400", async () => {
		const mids: string[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const mid = new Headers(init?.headers).get("X-Device-Mid") ?? "";
			mids.push(mid);
			if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(mid)) {
				return Response.json({ code: 3001, msg: "Invalid request parameters." }, { status: 400 });
			}
			return Response.json({
				code: 0,
				data: {
					plans: [],
					balances: [{ entitlement_id: "daily", show_name: "Start Plan", total_units: 10, used_units: 1 }],
				},
			});
		};
		const credential: UsageFetchParams["credential"] = {
			type: "oauth",
			accessToken: "zcode-jwt",
			apiEndpoint: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
		};
		const params = { provider: "zai", credential, signal: undefined } as const;
		const first = await zaiUsageProvider.fetchUsage!(params, { fetch });
		await zaiUsageProvider.fetchUsage!(params, { fetch });

		expect(first?.limits).toHaveLength(1);
		expect(mids[0]).toBe(mids[1]);
	});

	it("reads the zcode-plan endpoint out of a JSON-wrapped oauth access token", async () => {
		const sink: Sink & { urls: string[] } = { urls: [] };
		const credential: UsageFetchParams["credential"] = {
			type: "oauth",
			accessToken: JSON.stringify({
				token: "zcode-jwt",
				apiEndpoint: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
			}),
		};
		await zaiUsageProvider.fetchUsage!(
			{ provider: "zai", credential, signal: undefined },
			makeCtx({ code: 0, success: true, data: { plans: [], balances: [] } }, sink),
		);

		expect(sink.urls[0]).toContain("https://zcode.z.ai/api/v1/zcode-plan/billing/balance");
		expect(sink.authorization).toBe("Bearer zcode-jwt");
	});

	it("parses GLM Coding Plan credit windows (5h + weekly) and the plan tier", async () => {
		// Shape captured from a live `GET /api/monitor/usage/quota/limit` response (2026-08).
		const report = await fetchLimits(
			[
				{
					type: "CREDIT_LIMIT",
					unit: 3,
					number: 5,
					usage: 12000,
					currentValue: 1438,
					remaining: 10561,
					percentage: 11,
				},
				{
					type: "CREDIT_LIMIT",
					unit: 6,
					number: 1,
					usage: 60000,
					currentValue: 2254,
					remaining: 57745,
					percentage: 3,
				},
			],
			{ level: "pro" },
		);
		expect(report.limits.map(limit => [limit.id, limit.label, limit.amount.unit, limit.status])).toEqual([
			["zai:credits:5h", "ZAI 5 Hours Credit Quota", "credits", "ok"],
			["zai:credits:1w", "ZAI Weekly Credit Quota", "credits", "ok"],
		]);
		expect(report.limits[0]?.amount).toMatchObject({ used: 1438, limit: 12000 });
		// Exact ratio wins over the server-rounded integer percentage (11).
		expect(report.limits[0]?.amount.usedFraction).toBeCloseTo(1438 / 12000, 5);
		expect(report.metadata?.planType).toBe("pro");
		expect(report.limits.map(limit => limit.window?.durationMs)).toEqual([5 * HOUR, 7 * 24 * HOUR]);
		// Ranking treats the credit windows as primary (5h) and secondary (weekly), matching `windowDefaults`.
		const windows = zaiRankingStrategy.findWindowLimits(report);
		expect([windows.primary?.id, windows.secondary?.id]).toEqual(["zai:credits:5h", "zai:credits:1w"]);
	});

	it("falls back to the rounded percentage when the credit meter omits absolutes", async () => {
		const report = await fetchLimits([
			{ type: "CREDIT_LIMIT", percentage: 97, nextResetTime: 1787804173065, unit: 3, number: 5 },
		]);
		const limit = report.limits[0]!;
		expect(limit).toMatchObject({ id: "zai:credits:5h", status: "warning", amount: { unit: "percent" } });
		expect(limit.amount.used).toBeUndefined();
		expect(limit.amount.usedFraction).toBeCloseTo(0.97, 5);
	});

	it("keeps credit units when only remaining is available", async () => {
		const { amount } = (await fetchLimits([{ type: "CREDIT_LIMIT", remaining: 1234, unit: 3, number: 5 }]))
			.limits[0]!;
		expect(amount).toMatchObject({ unit: "credits", remaining: 1234 });
		expect(amount.usedFraction).toBeUndefined();
	});

	it("keeps the server percentage for partial absolute meters", async () => {
		const report = await fetchLimits([
			{ type: "CREDIT_LIMIT", currentValue: 1200, percentage: 12, unit: 3, number: 5 },
			{ type: "CREDIT_LIMIT", usage: 10000, percentage: 12, unit: 6, number: 1 },
			{ type: "CREDIT_LIMIT", remaining: 1234, percentage: 42, unit: 3, number: 5 },
		]);
		expect(pick(report, "unit")).toEqual(["credits", "credits", "credits"]);
		expect(pick(report, "used")).toEqual([1200, undefined, undefined]);
		expect(pick(report, "limit")).toEqual([undefined, 10000, undefined]);
		expect(pick(report, "remaining")).toEqual([undefined, undefined, 1234]);
		expect(pick(report, "usedFraction")).toEqual([0.12, 0.12, 0.42]);
		expect(report.limits.map(limit => limit.status)).toEqual(["ok", "ok", "ok"]);
	});

	it("reports a remaining-only row at 100% as exhausted and ranks it above a lighter row in its window", async () => {
		const report = await fetchLimits([
			{ type: "TOKENS_LIMIT", percentage: 10, unit: 3, number: 5 },
			{ type: "CREDIT_LIMIT", remaining: 0, percentage: 100, unit: 3, number: 5 },
			{ type: "CREDIT_LIMIT", currentValue: 5, usage: 0, percentage: 100, unit: 6, number: 1 },
		]);
		const credits = report.limits.filter(limit => limit.id.startsWith("zai:credits:"));
		expect(credits.map(limit => [limit.amount.usedFraction, limit.status])).toEqual([
			[1, "exhausted"],
			[1, "exhausted"],
		]);
		expect(zaiRankingStrategy.findWindowLimits(report).primary?.id).toBe("zai:credits:5h");
	});

	it("keeps one ranked limit per window when tokens and credits meters coexist", async () => {
		const report = await fetchLimits([
			{ type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1787804173065, unit: 3, number: 5 },
			{ type: "CREDIT_LIMIT", usage: 12000, currentValue: 1438, percentage: 11, unit: 3, number: 5 },
			{ type: "TOKENS_LIMIT", percentage: 38, nextResetTime: 1788223121997, unit: 6 },
			{ type: "CREDIT_LIMIT", usage: 60000, currentValue: 2254, percentage: 3, unit: 6 },
		]);
		// Most-binding meter per window: tokens 82% for 5h, tokens 38% for the week — not two 5h rows.
		const ranked = zaiRankingStrategy.findWindowLimits(report);
		expect([ranked.primary?.id, ranked.secondary?.id]).toEqual(["zai:tokens:5h", "zai:tokens:1w"]);
	});

	it("treats an account without a GLM Coding Plan as nothing to meter, not an invalid response", async () => {
		const warnings: string[] = [];
		const logger = { debug() {}, warn: (message: string) => warnings.push(message) };
		const fetchUsage = (msg: string) =>
			zaiUsageProvider.fetchUsage!(
				{ provider: "zai", credential: API_KEY, signal: undefined },
				{ ...makeCtx({ code: 500, msg, success: false }), logger },
			);

		expect(await fetchUsage("当前用户不存在coding plan")).toBeNull();
		expect(warnings).toEqual([]);
		expect(await fetchUsage("您的coding plan已过期")).toBeNull();
		expect(await fetchUsage("internal error")).toBeNull();
		expect(warnings).toEqual(["ZAI usage response invalid", "ZAI usage response invalid"]);
	});
});
