import { ProviderHttpError } from "../error";
import type {
	UsageAmount,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, DAY_MS, parseIsoTimestamp, toNumber, usageStatus } from "./shared";

const PROVIDER = "opera-neon";
/** Default opera-shim endpoint (`OPERA_NEON_BASE_URL` overrides it). */
export const OPERA_NEON_DEFAULT_BASE_URL = "http://127.0.0.1:8787/v1";

function positiveNumber(value: unknown): number | undefined {
	const number = toNumber(value);
	return number !== undefined && Number.isFinite(number) && number > 0 ? number : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The opera-shim `/v1` base: an explicit URL, else `OPERA_NEON_BASE_URL`, else the local default. */
export function resolveOperaNeonBaseUrl(baseUrl?: string): string {
	return (baseUrl?.trim() || Bun.env.OPERA_NEON_BASE_URL?.trim() || OPERA_NEON_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function buildAmount(limit: number, usage: unknown): { amount: UsageAmount; status: UsageStatus; known: boolean } {
	const record = isRecord(usage) ? usage : undefined;
	const usageMax = positiveNumber(record?.chat_requests_max);
	const available = record?.known === true ? toNumber(record.chat_requests_available) : undefined;
	const max = usageMax ?? limit;
	if (available === undefined || max <= 0 || !Number.isFinite(available)) {
		return {
			amount: { limit: max, unit: "requests" },
			status: "unknown",
			known: false,
		};
	}
	const remaining = Math.max(0, Math.min(max, available));
	const used = max - remaining;
	const usedFraction = used / max;
	return {
		amount: {
			used,
			remaining,
			limit: max,
			usedFraction,
			remainingFraction: remaining / max,
			unit: "requests",
		},
		status: usageStatus(usedFraction),
		known: true,
	};
}

/** Display names for shim count keys, with the period suffix stripped. */
const SHIM_COUNT_NAMES: Record<string, string> = {
	operator: "Do runs",
	one_minute_research: "Research (minute)",
	study: "Study",
	image_gen: "Image generation",
	video_gen: "Video generation",
	file_uploads: "File uploads",
	stt: "Speech-to-text",
	realtime_voice: "Realtime voice",
};

/** `claude_opus_4_8` → `Claude Opus 4.8`: words title-cased, adjacent numbers joined as a version. */
function humanizeKey(base: string): string {
	const words: string[] = [];
	for (const token of base.split("_").filter(Boolean)) {
		const previous = words.at(-1);
		if (/^\d+$/.test(token) && previous !== undefined && /\d$/.test(previous)) {
			words[words.length - 1] = `${previous}.${token}`;
		} else {
			words.push(/^\d/.test(token) ? token : token[0].toUpperCase() + token.slice(1));
		}
	}
	return words.join(" ");
}

/** Calendar window (UTC) for a shim count; the shim resets daily counts at midnight and monthly ones on the 1st. */
function shimCountWindow(period: string | undefined, resetsAt: number | undefined, fetchedAt: number): UsageWindow {
	const now = new Date(fetchedAt);
	if (period === "daily") {
		const reset = resetsAt ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
		return { id: "daily", label: "Daily", durationMs: DAY_MS, resetsAt: reset };
	}
	if (period === "monthly") {
		const reset = resetsAt ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
		const end = new Date(reset);
		const start = Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, end.getUTCDate());
		return { id: "monthly", label: "Monthly", durationMs: reset - start, resetsAt: reset };
	}
	const label = period ?? "total";
	return { id: label, label: label[0].toUpperCase() + label.slice(1), ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * The shim's own per-limit counters (`/v1/usage` `shim_counts`), one limit
 * each. Capped entries carry Opera's published `limit`; `model:<id>` entries
 * have none, so their amount is `used` with an unknown limit.
 */
function parseShimCounts(value: unknown, accountId: string | undefined, fetchedAt: number): UsageLimit[] {
	if (!Array.isArray(value)) return [];
	const limits: UsageLimit[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) continue;
		const key = stringValue(entry.key);
		const used = toNumber(entry.used);
		if (!key || used === undefined || !Number.isFinite(used) || used < 0) continue;
		const period = stringValue(entry.period);
		const cap = positiveNumber(entry.limit);
		const models = Array.isArray(entry.models)
			? entry.models.filter((model): model is string => typeof model === "string" && model.length > 0)
			: [];
		const window = shimCountWindow(period, parseIsoTimestamp(entry.resets_at), fetchedAt);
		const periodLabel = period ?? "";

		let label: string;
		let modelId: string | undefined;
		if (key.startsWith("model:")) {
			modelId = key.slice("model:".length);
			label = `${modelId} ${periodLabel}`.trim();
		} else {
			const base = key.replace(/_(daily|monthly)$/, "");
			const name = SHIM_COUNT_NAMES[base] ?? humanizeKey(base);
			modelId = models[0];
			label = `${name} ${periodLabel}${models.length > 0 ? ` (${models.join(", ")})` : ""}`.replace(/\s+/g, " ");
		}

		const amount = buildUsageAmount({
			used,
			limit: cap,
			remaining: cap !== undefined ? Math.max(0, cap - used) : undefined,
			unit: "requests",
		});
		limits.push({
			id: `${PROVIDER}:shim:${key}`,
			label: label.trim(),
			scope: {
				provider: PROVIDER,
				...(accountId ? { accountId } : {}),
				...(modelId ? { modelId } : {}),
				windowId: window.id,
			},
			window,
			amount,
			status: usageStatus(amount.usedFraction),
			...(entry.match === "prefix" ? { notes: ["Model mapping inferred from a key prefix match."] } : {}),
		});
	}
	return limits;
}

/** Normalize the Opera shim's capability and last-observed usage payloads. */
export function parseOperaUsageReport(
	capabilities: unknown,
	usage: unknown,
	fetchedAt = Date.now(),
): UsageReport | null {
	if (!isRecord(capabilities) || !isRecord(capabilities.limits)) return null;
	const ariaChat = isRecord(capabilities.limits.aria_chat) ? capabilities.limits.aria_chat : undefined;
	const capabilityLimit = positiveNumber(ariaChat?.value);
	const usageRecord = isRecord(usage) ? usage : undefined;
	const usageLimit = positiveNumber(usageRecord?.chat_requests_max);
	const limit = usageLimit ?? capabilityLimit;
	if (limit === undefined) return null;

	const built = buildAmount(limit, usage);
	const window: UsageWindow = {
		id: "daily",
		label: "Daily",
		durationMs: DAY_MS,
	};
	const access = isRecord(capabilities.access) ? capabilities.access : undefined;
	const accountType = stringValue(capabilities.account_type);
	const packageName = stringValue(access?.package);
	const subscriptionId = stringValue(access?.subscription_id);
	const notes = ["Opera chat usage is the last-observed a-chat throttling snapshot."];
	if (!built.known) notes.push("Current usage is unavailable until the shim observes an a-chat response.");
	const shimLimits = parseShimCounts(usageRecord?.shim_counts, subscriptionId, fetchedAt);
	if (shimLimits.length > 0) {
		notes.push("Per-limit counts are shim-side: only requests this shim sent; Neon browser usage is not included.");
	}

	return {
		provider: PROVIDER,
		fetchedAt,
		limits: [
			{
				id: `${PROVIDER}:aria_chat`,
				label: "Daily chat requests",
				scope: {
					provider: PROVIDER,
					...(subscriptionId ? { accountId: subscriptionId } : {}),
					windowId: window.id,
				},
				window,
				amount: built.amount,
				status: built.status,
			},
			...shimLimits,
		],
		notes,
		metadata: {
			source: "opera-shim",
			limitsEndpoint: "/v1/limits",
			usageEndpoint: "/v1/usage",
			...(accountType ? { accountType } : {}),
			...(packageName ? { package: packageName } : {}),
			...(subscriptionId ? { accountId: subscriptionId } : {}),
		},
		raw: { capabilities, usage },
	};
}

async function fetchJson(
	path: string,
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	baseUrl: string,
	apiKey: string,
): Promise<unknown | null> {
	try {
		const response = await ctx.fetch(`${baseUrl}${path}`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
			signal: params.signal,
		});
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				throw new ProviderHttpError(
					`Opera Neon ${path} returned ${response.status} ${response.statusText}`.trim(),
					response.status,
				);
			}
			ctx.logger?.warn("Opera Neon usage request failed", {
				provider: PROVIDER,
				path,
				status: response.status,
			});
			return null;
		}
		return await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Opera Neon usage request error", { provider: PROVIDER, path, error: String(error) });
		return null;
	}
}

export const operaNeonUsageProvider: UsageProvider = {
	id: PROVIDER,
	validatesCredentials: true,
	retainLastGoodOnFailure: true,
	supports: params =>
		params.provider === PROVIDER && params.credential.type === "api_key" && Boolean(params.credential.apiKey),
	async fetchUsage(params, ctx) {
		if (!operaNeonUsageProvider.supports?.(params)) return null;
		const apiKey = params.credential.apiKey?.trim();
		if (!apiKey) return null;
		const baseUrl = resolveOperaNeonBaseUrl(params.baseUrl ?? params.credential.apiEndpoint);
		const capabilities = await fetchJson("/limits", params, ctx, baseUrl, apiKey);
		if (!capabilities) return null;
		const usage = await fetchJson("/usage", params, ctx, baseUrl, apiKey);
		return parseOperaUsageReport(capabilities, usage, Date.now());
	},
};
