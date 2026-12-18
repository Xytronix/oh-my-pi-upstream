import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import {
	buildZaiZcodePlanHeaders,
	isZaiZcodePlanUrl,
	parseZaiApiKey,
	ZAI_ZCODE_CLIENT_VERSION,
} from "@oh-my-pi/pi-catalog/wire/zai";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import type {
	CredentialRankingStrategy,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, DAY_MS, HOUR_MS, usageStatus, WEEK_MS } from "./shared";

const DEFAULT_ENDPOINT = "https://api.z.ai";
const QUOTA_PATH = "/api/monitor/usage/quota/limit";
const MODEL_USAGE_PATH = "/api/monitor/usage/model-usage";
/**
 * ZCode plan gateway (Start Plan / Coding Plan) balance probe. OAuth sign-in
 * credentials carry a ZCode JWT whose usage only exists on zcode.z.ai — the
 * public api.z.ai quota endpoints reject it with 401 "token expired or
 * incorrect". Mirrors the ZCode 3.7.7 client contract.
 */
const ZCODE_PLAN_BALANCE_PATH = "/api/v1/zcode-plan/billing/balance";
const MONTH_MS = 30 * DAY_MS;

interface ZaiUsageDetail {
	modelCode?: string;
	usage?: number;
}

function normalizeZaiBaseUrl(baseUrl?: string): string {
	if (!baseUrl?.trim()) return DEFAULT_ENDPOINT;
	try {
		return new URL(baseUrl.trim()).origin;
	} catch {
		return DEFAULT_ENDPOINT;
	}
}

interface ZaiUsageLimitItem {
	type?: string;
	usage?: number;
	currentValue?: number;
	percentage?: number;
	remaining?: number;
	nextResetTime?: number;
	unit?: number;
	number?: number;
	usageDetails?: ZaiUsageDetail[];
}

interface ZaiQuotaPayload {
	success?: boolean;
	code?: number;
	msg?: string;
	data?: {
		limits?: ZaiUsageLimitItem[];
		/** Coding-plan tier (e.g. "lite", "pro", "max") surfaced as the plan label. */
		level?: string;
	};
}

function parseMillis(value: unknown): number | undefined {
	const parsed = toNumber(value);
	if (parsed === undefined) return undefined;
	return parsed > 1_000_000_000_000 ? parsed : parsed * 1000;
}

function parseUsageDetails(value: unknown): ZaiUsageDetail[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const details: ZaiUsageDetail[] = [];
	for (const item of value) {
		if (!isRecord(item)) continue;
		const modelCode = typeof item.modelCode === "string" && item.modelCode ? item.modelCode : undefined;
		const usage = toNumber(item.usage);
		details.push({
			...(modelCode !== undefined ? { modelCode } : {}),
			...(usage !== undefined ? { usage } : {}),
		});
	}
	return details.length > 0 ? details : undefined;
}

function parseLimitItem(value: unknown): ZaiUsageLimitItem | null {
	if (!isRecord(value)) return null;
	const type = typeof value.type === "string" ? value.type : undefined;
	if (!type) return null;
	return {
		type,
		usage: toNumber(value.usage),
		currentValue: toNumber(value.currentValue),
		percentage: toNumber(value.percentage),
		remaining: toNumber(value.remaining),
		nextResetTime: parseMillis(value.nextResetTime),
		unit: toNumber(value.unit),
		number: toNumber(value.number),
		usageDetails: parseUsageDetails(value.usageDetails),
	};
}

/** Z.AI `percentage` is 0-100 and may overshoot; clamp it to a used fraction. */
function percentageFraction(percentage: number | undefined): number | undefined {
	return percentage === undefined ? undefined : Math.min(Math.max(percentage / 100, 0), 1);
}

function formatDate(value: Date): string {
	const pad = (input: number) => String(input).padStart(2, "0");
	return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}+${pad(value.getHours())}:${pad(
		value.getMinutes(),
	)}:${pad(value.getSeconds())}`;
}

function formatCountedUnit(count: number, singular: string): string {
	const suffix = count === 1 ? "" : "s";
	return `${count} ${singular}${suffix}`;
}

function buildZaiWindow(parsed: ZaiUsageLimitItem): UsageWindow {
	const count = parsed.number !== undefined && parsed.number > 0 ? parsed.number : 1;
	let id: string;
	let label: string;
	let durationMs: number | undefined;
	switch (parsed.unit) {
		case 3:
			id = `${count}h`;
			label = formatCountedUnit(count, "Hour");
			durationMs = count * HOUR_MS;
			break;
		case 4:
			id = `${count}d`;
			label = formatCountedUnit(count, "Day");
			durationMs = count * DAY_MS;
			break;
		case 5:
			id = `${count}mo`;
			label = count === 1 ? "Monthly" : formatCountedUnit(count, "Month");
			durationMs = count * MONTH_MS;
			break;
		case 6:
			id = "1w";
			label = "Weekly";
			durationMs = WEEK_MS;
			break;
		default:
			id = parsed.unit !== undefined ? `${count}u${parsed.unit}` : "quota";
			label = "Quota";
			break;
	}
	return {
		id,
		label,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(parsed.nextResetTime !== undefined ? { resetsAt: parsed.nextResetTime } : {}),
	};
}

function isZaiFeatureRequestLimit(parsed: ZaiUsageLimitItem): boolean {
	const detailCodes =
		parsed.usageDetails?.map(detail => detail.modelCode).filter((code): code is string => !!code) ?? [];
	return detailCodes.includes("search-prime") && detailCodes.includes("web-reader") && detailCodes.includes("zread");
}

function requestQuotaLabel(parsed: ZaiUsageLimitItem): string {
	if (isZaiFeatureRequestLimit(parsed)) return "ZAI Zread Quota";
	return "ZAI Request Quota";
}

function buildModelUsageUrl(baseUrl: string, now: Date): string {
	const start = new Date(now.getTime() - WEEK_MS);
	const startTime = formatDate(start);
	const endTime = formatDate(now);
	return `${baseUrl}${MODEL_USAGE_PATH}?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`;
}

function getZaiCredentialLimits(report: UsageReport): UsageLimit[] {
	return report.limits.filter(
		limit =>
			limit.id.startsWith("zai:requests:") ||
			limit.id.startsWith("zai:tokens:") ||
			limit.id.startsWith("zai:credits:"),
	);
}

function zaiLimitPressure(limit: UsageLimit): number {
	const fraction = limit.amount.usedFraction;
	return typeof fraction === "number" && Number.isFinite(fraction) ? fraction : -1;
}

function rankZaiRequestLimits(report: UsageReport): UsageLimit[] {
	const requestLimits = report.limits.filter(limit => limit.id.startsWith("zai:requests:"));
	const credentialLimits = getZaiCredentialLimits(report);
	const limits = requestLimits.length > 0 ? requestLimits : credentialLimits;
	// Mixed-meter payloads (tokens + credits on the same plan) can repeat a
	// window; keep the most-binding limit per window so a second 5h row never
	// displaces the weekly window when primary/secondary are picked positionally.
	const byWindow = new Map<string, UsageLimit>();
	for (const limit of limits) {
		const windowKey = limit.window?.id ?? limit.scope.windowId ?? limit.id;
		const current = byWindow.get(windowKey);
		if (!current || zaiLimitPressure(limit) > zaiLimitPressure(current)) byWindow.set(windowKey, limit);
	}
	const ranked = [...byWindow.values()];
	ranked.sort((left, right) => {
		const leftDuration = left.window?.durationMs ?? Number.POSITIVE_INFINITY;
		const rightDuration = right.window?.durationMs ?? Number.POSITIVE_INFINITY;
		if (leftDuration !== rightDuration) return leftDuration - rightDuration;
		const leftReset = left.window?.resetsAt ?? Number.POSITIVE_INFINITY;
		const rightReset = right.window?.resetsAt ?? Number.POSITIVE_INFINITY;
		return leftReset - rightReset;
	});
	return ranked;
}

/**
 * Stable UUID standing in for ZCode's per-install `X-Device-Mid`. The balance
 * endpoint parses it as a UUID and answers `400 {"code":3001,"msg":"Invalid
 * request parameters."}` without one; deriving it from the token keeps one
 * device identity per account without persisting state.
 */
function zcodeDeviceMid(token: string): string {
	const bytes = new Bun.CryptoHasher("sha256").update(`omp-zcode-device:${token}`).digest().subarray(0, 16);
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * ZCode plan gateway requests carry the shared client fingerprint, the device
 * id and auth — without a plausible ZCode client identity the gateway's Aliyun
 * risk control answers every request with `400 captcha verify failed`.
 */
function zcodePlanHeaders(token: string): Record<string, string> {
	return {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"X-Device-Mid": zcodeDeviceMid(token),
		...buildZaiZcodePlanHeaders(),
	};
}

interface ZaiPlanSummary {
	name?: string;
	plan_id?: string;
	status?: string;
}

interface ZaiPlanBalanceEntry {
	entitlement_id?: string;
	meter?: string;
	show_name?: string;
	total_units?: number;
	used_units?: number;
	remaining_units?: number;
	/** Unix seconds. */
	period_end?: number;
	/** Unix seconds. */
	expires_at?: number;
	capabilities?: string[];
}

interface ZaiPlanBalancePayload {
	success?: boolean;
	code?: number;
	msg?: string;
	data?: {
		plans?: ZaiPlanSummary[];
		balances?: ZaiPlanBalanceEntry[];
	};
}

/** Z.ai business envelopes signal success with `code: 0|200` / absent `success`. */
function isZaiEnvelopeSuccess(payload: ZaiPlanBalancePayload): boolean {
	if (payload.success === false) return false;
	return payload.code === undefined || payload.code === 0 || payload.code === 200;
}

function buildStartPlanLimit(entry: ZaiPlanBalanceEntry, index: number): UsageLimit | null {
	const total = toNumber(entry.total_units);
	const used = toNumber(entry.used_units);
	const remaining = toNumber(entry.remaining_units);
	if (total === undefined && used === undefined && remaining === undefined) return null;
	const resetsAtSec = toNumber(entry.period_end) ?? toNumber(entry.expires_at);
	const name =
		(typeof entry.show_name === "string" && entry.show_name.trim()) ||
		(typeof entry.entitlement_id === "string" && entry.entitlement_id.trim()) ||
		(typeof entry.meter === "string" && entry.meter.trim()) ||
		"";
	const amount = buildUsageAmount({ used, limit: total, remaining, unit: "requests" });
	return {
		id: index === 0 ? "zai:requests:start-plan" : `zai:requests:start-plan-${index}`,
		label: name ? `ZAI ${name}` : "ZAI Start Plan Quota",
		scope: { provider: "zai", windowId: "start-plan", shared: true },
		window: {
			id: "start-plan",
			label: "Start Plan",
			...(resetsAtSec !== undefined ? { resetsAt: resetsAtSec * 1000 } : {}),
		},
		amount,
		status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
	};
}

/** Start Plan / Coding Plan usage for ZCode JWT credentials (zcode-plan endpoint). */
async function fetchZaiPlanBalanceUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	token: string,
	endpoint: string | undefined,
): Promise<UsageReport | null> {
	const origin = normalizeZaiBaseUrl(endpoint);
	const url = `${origin}${ZCODE_PLAN_BALANCE_PATH}?app_version=${ZAI_ZCODE_CLIENT_VERSION}`;
	let payload: ZaiPlanBalancePayload | null = null;
	try {
		const response = await ctx.fetch(url, { headers: zcodePlanHeaders(token), signal: params.signal });
		if (!response.ok) {
			ctx.logger?.warn("ZAI plan balance fetch failed", {
				status: response.status,
				statusText: response.statusText,
			});
			return null;
		}
		payload = (await response.json()) as ZaiPlanBalancePayload;
	} catch (error) {
		ctx.logger?.warn("ZAI plan balance fetch error", { error: String(error) });
		return null;
	}
	if (!payload || !isZaiEnvelopeSuccess(payload)) {
		ctx.logger?.warn("ZAI plan balance response invalid", { code: payload?.code, message: payload?.msg });
		return null;
	}

	const balances = Array.isArray(payload.data?.balances) ? payload.data.balances : [];
	const limits = balances.map((entry, index) => buildStartPlanLimit(entry, index)).filter(limit => limit !== null);
	if (limits.length === 0) return null;

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			endpoint: url,
			accountId: params.credential.accountId,
			email: params.credential.email,
			plans: (payload.data?.plans ?? []).map(plan => ({
				name: plan.name ?? null,
				plan_id: plan.plan_id ?? null,
				status: plan.status ?? null,
			})),
		},
		raw: payload,
	};
}

/** PAYG / minted-key usage against the public api.z.ai quota endpoints. */
async function fetchZaiQuotaUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	token: string,
	endpoint: string | undefined,
): Promise<UsageReport | null> {
	const baseUrl = normalizeZaiBaseUrl(endpoint);
	const url = `${baseUrl}${QUOTA_PATH}`;
	// Both api.z.ai and the ZCode plan gateway accept (and the gateway requires)
	// the Bearer scheme — the pre-fix raw-token header 401'd JWT credentials.
	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"User-Agent": USER_AGENT,
	};

	let payload: ZaiQuotaPayload | null = null;
	try {
		const response = await ctx.fetch(url, {
			headers,
			signal: params.signal,
		});
		if (!response.ok) {
			ctx.logger?.warn("ZAI usage fetch failed", { status: response.status, statusText: response.statusText });
			return null;
		}
		payload = (await response.json()) as ZaiQuotaPayload;
	} catch (error) {
		ctx.logger?.warn("ZAI usage fetch error", { error: String(error) });
		return null;
	}

	if (!payload) return null;
	if (payload.success !== true) {
		// An account without a GLM Coding Plan (pay-as-you-go models only) answers
		// `{code: 500, msg: "当前用户不存在coding plan"}`: nothing to meter, not a failure.
		if (typeof payload.msg === "string" && /不存在\s*coding\s*plan|no\s+coding\s+plan/i.test(payload.msg)) {
			ctx.logger?.debug("ZAI account has no Coding Plan to meter", { code: payload.code });
			return null;
		}
		ctx.logger?.warn("ZAI usage response invalid", { code: payload.code, message: payload.msg });
		return null;
	}

	const limitsPayload = Array.isArray(payload.data?.limits) ? payload.data?.limits : [];
	const limits: UsageLimit[] = [];

	for (const rawLimit of limitsPayload) {
		const parsed = parseLimitItem(rawLimit);
		if (!parsed) continue;
		if (parsed.type === "TOKENS_LIMIT") {
			const amount = buildUsageAmount({
				used: parsed.currentValue,
				limit: parsed.usage,
				remaining: parsed.remaining,
				usedFraction: percentageFraction(parsed.percentage),
				unit: "tokens",
			});
			const window = buildZaiWindow(parsed);
			limits.push({
				id: `zai:tokens:${window.id}`,
				label: `ZAI ${window.label} Token Quota`,
				scope: {
					provider: params.provider,
					windowId: window.id,
					shared: true,
				},
				window,
				amount,
				status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
			});
		}
		if (parsed.type === "TIME_LIMIT") {
			const window = buildZaiWindow(parsed);
			const amount = buildUsageAmount({
				used: parsed.currentValue,
				limit: parsed.usage,
				remaining: parsed.remaining,
				usedFraction: percentageFraction(parsed.percentage),
				unit: "requests",
			});
			const featureLimit = isZaiFeatureRequestLimit(parsed);
			limits.push({
				id: featureLimit ? `zai:features:zread:${window.id}` : `zai:requests:${window.id}`,
				label: requestQuotaLabel(parsed),
				scope: {
					provider: params.provider,
					windowId: window.id,
					shared: !featureLimit,
					...(featureLimit ? { tier: "zread" } : {}),
				},
				window,
				amount,
				status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
			});
		}
		if (parsed.type === "CREDIT_LIMIT") {
			// GLM Coding Plan windows (e.g. 12k credits / 5h + 60k credits / week):
			// `usage` is the plan's credit allotment, `currentValue` the spend.
			// `percentage` is a server-rounded integer (11 for 1438/12000 ≈ 11.98%),
			// so prefer the exact ratio and fall back to `percentage` whenever none
			// exists, including rows that carry only `remaining`. The unit is `percent`
			// only when the row has no absolute fields at all.
			const window = buildZaiWindow(parsed);
			const hasExactRatio = parsed.currentValue !== undefined && parsed.usage !== undefined && parsed.usage > 0;
			const percentOnly =
				parsed.currentValue === undefined && parsed.usage === undefined && parsed.remaining === undefined;
			const amount = buildUsageAmount({
				used: parsed.currentValue,
				limit: parsed.usage,
				remaining: parsed.remaining,
				usedFraction: hasExactRatio ? undefined : percentageFraction(parsed.percentage),
				unit: percentOnly && parsed.percentage !== undefined ? "percent" : "credits",
			});
			limits.push({
				id: `zai:credits:${window.id}`,
				label: `ZAI ${window.label} Credit Quota`,
				scope: {
					provider: params.provider,
					windowId: window.id,
					shared: true,
				},
				window,
				amount,
				status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
			});
		}
	}

	if (limits.length === 0) return null;

	const report: UsageReport = {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			endpoint: url,
			accountId: params.credential.accountId,
			email: params.credential.email,
			...(typeof payload.data?.level === "string" && payload.data.level ? { planType: payload.data.level } : {}),
		},
		raw: payload,
	};

	const modelUsageUrl = buildModelUsageUrl(baseUrl, new Date());
	try {
		const response = await ctx.fetch(modelUsageUrl, {
			headers,
			signal: params.signal,
		});
		if (response.ok) {
			const modelUsagePayload = (await response.json()) as unknown;
			if (isRecord(modelUsagePayload)) {
				report.metadata = {
					...report.metadata,
					modelUsage: modelUsagePayload,
				};
			}
		}
	} catch (error) {
		ctx.logger?.debug("ZAI model usage fetch failed", { error: String(error) });
	}

	return report;
}

async function fetchZaiUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "zai") return null;
	const credential = params.credential;
	// Sign-in (oauth) stores the ZCode JWT or a project access token in
	// accessToken; the paste path stores a raw key in apiKey. Endpoints that took
	// the key accept the project token in its place (ZCode's project-token
	// migration). getOAuthApiKey may wrap oauth rows as a JSON envelope carrying
	// the token plus the login-time apiEndpoint.
	const raw = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	if (!raw) return null;
	const parsed = parseZaiApiKey(raw);
	if (!parsed.token) return null;
	// The credential's own apiEndpoint decides which usage host to talk to:
	// ZCode JWT → zcode.z.ai plan balance; minted/pasted key → api.z.ai quota.
	// params.baseUrl is the catalog model URL (always api.z.ai) and must NOT
	// override a credential that belongs to the plan gateway.
	const endpoint = credential.apiEndpoint ?? parsed.apiEndpoint ?? params.baseUrl;
	if (isZaiZcodePlanUrl(endpoint)) {
		return fetchZaiPlanBalanceUsage(params, ctx, parsed.token, endpoint);
	}
	return fetchZaiQuotaUsage(params, ctx, parsed.token, endpoint);
}

/** Fetches the account-wide quota windows for ZAI credentials. */
export const zaiUsageProvider: UsageProvider = {
	id: "zai",
	cacheVersion: 2,
	fetchUsage: fetchZaiUsage,
	supports: params =>
		params.provider === "zai" &&
		(params.credential.type === "oauth" ? Boolean(params.credential.accessToken) : Boolean(params.credential.apiKey)),
};

/** Ranks ZAI credentials and identifies quota blocks a live report can heal. */
export const zaiRankingStrategy: CredentialRankingStrategy = {
	// Pre-scoping ZAI quota blocks are unscoped; let the usage preflight probe them.
	healsGlobalBlocks: true,
	findWindowLimits(report) {
		const ranked = rankZaiRequestLimits(report);
		return { primary: ranked[0], secondary: ranked[1] };
	},
	scopeLimits(report) {
		const limits = getZaiCredentialLimits(report);
		return limits;
	},
	// All GLM requests share the account's quota pool; keep reactive blocks
	// separate from provider-wide failures that a usage report cannot heal.
	blockScope() {
		return "credits";
	},
	healableBlockScopes(report) {
		const limits = getZaiCredentialLimits(report);
		// A feature-only report cannot prove the shared credit/token pool recovered.
		if (!limits.some(limit => limit.id.startsWith("zai:credits:") || limit.id.startsWith("zai:tokens:"))) {
			return [];
		}
		return [
			{ blockScope: "credits", limits },
			{ blockScope: "", limits },
		];
	},
	windowDefaults: {
		primaryMs: 5 * HOUR_MS,
		secondaryMs: WEEK_MS,
	},
};
