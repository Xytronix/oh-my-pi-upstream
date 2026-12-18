/**
 * CodexBar-style linear usage pace / projection.
 *
 * Port of steipete/CodexBar `UsagePace.weekly` (Sources/CodexBarCore/UsagePace.swift):
 *   expectedUsed% = elapsed/duration * 100
 *   burn rate     = actualUsed% / elapsed
 *   eta           = remaining% / rate   (null if lasts until reset)
 *
 * Pure functions — no I/O. Safe to call from CLI, TUI, or AgentsView feeders.
 */
import type { UsageLimit, UsageWindow } from "../usage";
import { resolveUsedFraction } from "../usage";

export type UsagePaceStage =
	| "on_track"
	| "slightly_ahead"
	| "ahead"
	| "far_ahead"
	| "slightly_behind"
	| "behind"
	| "far_behind";

export interface UsagePace {
	stage: UsagePaceStage;
	/** actualUsedPercent - expectedUsedPercent (positive = burning faster than linear). */
	deltaPercent: number;
	expectedUsedPercent: number;
	actualUsedPercent: number;
	/** Seconds until 100% at current rate; 0 if already exhausted; undefined if lasts to reset / unknown. */
	etaSeconds?: number;
	willLastToReset: boolean;
	/** Short human line for CLI / dashboard. */
	summary: string;
}

function clamp(v: number, lo: number, hi: number): number {
	if (v < lo) return lo;
	if (v > hi) return hi;
	return v;
}

function stageFor(delta: number): UsagePaceStage {
	const ad = Math.abs(delta);
	if (ad <= 2) return "on_track";
	if (ad <= 6) return delta >= 0 ? "slightly_ahead" : "slightly_behind";
	if (ad <= 12) return delta >= 0 ? "ahead" : "behind";
	return delta >= 0 ? "far_ahead" : "far_behind";
}

function formatDurationShort(sec: number): string {
	if (sec < 60) return "<1m";
	if (sec < 3600) return `${Math.round(sec / 60)}m`;
	if (sec < 48 * 3600) {
		const h = sec / 3600;
		return h < 10 ? `${h.toFixed(1)}h` : `${Math.round(h)}h`;
	}
	const d = sec / 86400;
	return d < 10 ? `${d.toFixed(1)}d` : `${Math.round(d)}d`;
}

/**
 * Resolve window duration in ms from UsageWindow + limit id/label heuristics.
 * Prefers explicit durationMs; falls back to id/label tokens (5h, 7d, daily, monthly).
 */
export function resolveWindowDurationMs(limit: UsageLimit): number | undefined {
	const explicit = limit.window?.durationMs;
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return explicit;
	}
	const id = `${limit.window?.id ?? ""} ${limit.window?.label ?? ""} ${limit.id} ${limit.label}`.toLowerCase();
	if (/\b5h\b|5 hour|five hour|session/.test(id)) return 5 * 60 * 60 * 1000;
	if (/\b7d\b|7 day|weekly|\bweek\b/.test(id)) return 7 * 24 * 60 * 60 * 1000;
	if (/\bdaily\b|24h|1 day/.test(id)) return 24 * 60 * 60 * 1000;
	if (/month/.test(id)) return 30 * 24 * 60 * 60 * 1000;
	return undefined;
}

/**
 * Compute linear pace for a single limit. Returns undefined when projection is
 * not meaningful (no reset, no duration, no used fraction, or elapsed==0 with burn).
 */
export function computeUsagePace(limit: UsageLimit, nowMs: number = Date.now()): UsagePace | undefined {
	const resetsAt = limit.window?.resetsAt;
	if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= nowMs) {
		return undefined;
	}
	const durationMs = resolveWindowDurationMs(limit);
	if (durationMs === undefined || durationMs <= 0) return undefined;

	const timeUntilResetMs = resetsAt - nowMs;
	if (timeUntilResetMs <= 0 || timeUntilResetMs > durationMs) return undefined;

	const elapsedMs = durationMs - timeUntilResetMs;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return undefined;
	const actual = clamp(fraction * 100, 0, 100);

	// CodexBar: if elapsed==0 and actual>0, pace is undefined.
	if (elapsedMs <= 0 && actual > 0) return undefined;

	const expected = clamp((Math.max(0, elapsedMs) / durationMs) * 100, 0, 100);
	const delta = actual - expected;
	const stage = stageFor(delta);

	let etaSeconds: number | undefined;
	let willLastToReset = false;

	if (actual >= 100) {
		etaSeconds = 0;
	} else if (elapsedMs > 0 && actual > 0) {
		const ratePerMs = actual / elapsedMs; // percent per ms
		if (ratePerMs > 0) {
			const remaining = 100 - actual;
			const candidateMs = remaining / ratePerMs;
			if (candidateMs >= timeUntilResetMs) {
				willLastToReset = true;
			} else {
				etaSeconds = candidateMs / 1000;
			}
		}
	} else if (elapsedMs > 0 && actual === 0) {
		willLastToReset = true;
	}

	const summary = buildPaceSummary({ stage, delta, expected, actual, etaSeconds, willLastToReset });
	return {
		stage,
		deltaPercent: delta,
		expectedUsedPercent: expected,
		actualUsedPercent: actual,
		etaSeconds,
		willLastToReset,
		summary,
	};
}

function buildPaceSummary(args: {
	stage: UsagePaceStage;
	delta: number;
	expected: number;
	actual: number;
	etaSeconds?: number;
	willLastToReset: boolean;
}): string {
	const { delta, expected, actual, etaSeconds, willLastToReset } = args;
	if (actual >= 100) return "exhausted";
	const overUnder =
		delta > 2 ? `${delta.toFixed(0)}% over linear` : delta < -2 ? `${(-delta).toFixed(0)}% under linear` : "on pace";
	if (willLastToReset) {
		return `${overUnder} · expected ${expected.toFixed(0)}% · lasts to reset`;
	}
	if (etaSeconds !== undefined) {
		return `${overUnder} · expected ${expected.toFixed(0)}% · empty in ${formatDurationShort(etaSeconds)}`;
	}
	return `expected ${expected.toFixed(0)}% used by now`;
}

/** Attach pace onto a limit (non-mutating copy). */
export function withUsagePace(limit: UsageLimit, nowMs: number = Date.now()): UsageLimit & { pace?: UsagePace } {
	const pace = computeUsagePace(limit, nowMs);
	if (!pace) return limit;
	return { ...limit, pace };
}

/** Enrich every limit on a report. */
export function enrichReportWithPace<T extends { limits: UsageLimit[] }>(
	report: T,
	nowMs: number = Date.now(),
): T & { limits: Array<UsageLimit & { pace?: UsagePace }> } {
	return {
		...report,
		limits: report.limits.map(limit => withUsagePace(limit, nowMs)),
	};
}

/** Dual-bar fill fractions: used (0..1) and expected linear (0..1). */
export function dualBarFractions(limit: UsageLimit, nowMs: number = Date.now()): { used?: number; expected?: number } {
	const used = resolveUsedFraction(limit);
	const pace = computeUsagePace(limit, nowMs);
	return {
		used: used === undefined ? undefined : clamp(used, 0, 1),
		expected: pace ? clamp(pace.expectedUsedPercent / 100, 0, 1) : undefined,
	};
}

// Re-export window type for callers that only import pace.
export type { UsageWindow };
