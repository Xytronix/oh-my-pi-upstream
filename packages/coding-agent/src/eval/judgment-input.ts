import type { JudgmentContent, JudgmentImageAsset, JsonValue } from "@oh-my-pi/pi-ai";

/** Eval tool calls cross JSON, so binary assets must be supplied as base64. */
export type EvalJudgmentAssets = Record<string, Extract<JudgmentImageAsset, { data_base64: string }>>;

function isJsonRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (depth >= 64) return false;
	if (Array.isArray(value)) return value.every(entry => isJsonValue(entry, depth + 1));
	return isJsonRecord(value) && Object.values(value).every(entry => isJsonValue(entry, depth + 1));
}

export function isJudgmentContent(value: unknown): value is JudgmentContent {
	return (
		(typeof value === "string" || value === null || Array.isArray(value) || isJsonRecord(value)) && isJsonValue(value)
	);
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isEvalJudgmentAssets(value: unknown): value is EvalJudgmentAssets {
	return (
		isJsonRecord(value) &&
		Object.entries(value).every(
			([reference, asset]) =>
				reference.trim().length > 0 &&
				isJsonRecord(asset) &&
				(asset.type === undefined || asset.type === "image") &&
				(asset.format === "png" || asset.format === "jpg" || asset.format === "jpeg") &&
				typeof asset.data_base64 === "string" &&
				asset.data_base64.length > 0 &&
				BASE64.test(asset.data_base64) &&
				asset.data === undefined &&
				asset.part === undefined,
		)
	);
}

export function isJudgmentHeaders(value: unknown): value is Record<string, string> {
	return isJsonRecord(value) && Object.values(value).every(header => typeof header === "string");
}
