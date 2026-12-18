import { getEnvApiKey } from "@oh-my-pi/pi-ai";
import type { AgentStorageApi } from "../session/agent-storage";
import { findCredential } from "./search/providers/utils";

export interface ParallelSearchSource {
	title: string;
	url: string;
	snippet?: string;
	publishedDate?: string;
}

export interface ParallelSearchResult {
	requestId: string;
	sources: ParallelSearchSource[];
}

export class ParallelApiError extends Error {
	readonly statusCode?: number;

	constructor(message: string, statusCode?: number) {
		super(message);
		this.name = "ParallelApiError";
		this.statusCode = statusCode;
	}
}

function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

function getOwnValue(value: object, key: string): unknown {
	return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function getString(value: object, key: string): string | undefined {
	const candidate = getOwnValue(value, key);
	return typeof candidate === "string" ? candidate : undefined;
}

function getObjectArray(value: object, key: string): object[] {
	const candidate = getOwnValue(value, key);
	if (!Array.isArray(candidate)) return [];
	return candidate.filter(isObject);
}

function getStringArray(value: object, key: string): string[] {
	const candidate = getOwnValue(value, key);
	if (!Array.isArray(candidate)) return [];
	return candidate.filter(item => typeof item === "string");
}

function extractParallelErrorMessage(payload: unknown): string | null {
	if (!isObject(payload)) return null;

	const directMessage = getString(payload, "message") ?? getString(payload, "detail") ?? getString(payload, "error");
	if (directMessage && directMessage.trim().length > 0) {
		return directMessage.trim();
	}

	const errorObject = getOwnValue(payload, "error");
	if (isObject(errorObject)) {
		const nestedMessage = getString(errorObject, "message") ?? getString(errorObject, "detail");
		if (nestedMessage && nestedMessage.trim().length > 0) {
			return nestedMessage.trim();
		}
	}

	return null;
}

function createParallelApiError(statusCode: number, detail?: string): ParallelApiError {
	return new ParallelApiError(
		detail ? `Parallel API error (${statusCode}): ${detail}` : `Parallel API error (${statusCode})`,
		statusCode,
	);
}

export function parseParallelErrorResponse(statusCode: number, responseText: string): ParallelApiError {
	const trimmedResponseText = responseText.trim();
	if (trimmedResponseText.length === 0) {
		return createParallelApiError(statusCode);
	}

	try {
		const payload: unknown = JSON.parse(trimmedResponseText);
		return createParallelApiError(statusCode, extractParallelErrorMessage(payload) ?? trimmedResponseText);
	} catch {
		return createParallelApiError(statusCode, trimmedResponseText);
	}
}

export async function parseParallelJsonResponse(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new ParallelApiError(`Parallel search returned invalid JSON: ${detail}`);
	}
}

/** Parse a Parallel search payload (REST `/v1/search` reply or public MCP structured content). */
export function parseParallelSearchPayload(payload: unknown): ParallelSearchResult {
	if (!isObject(payload)) {
		throw new ParallelApiError("Parallel search returned an invalid response payload.");
	}

	const sources: ParallelSearchSource[] = [];
	for (const item of getObjectArray(payload, "results")) {
		const url = getString(item, "url");
		if (!url) continue;

		const excerpts = getStringArray(item, "excerpts");
		sources.push({
			title: getString(item, "title") ?? url,
			url,
			snippet: excerpts.length > 0 ? excerpts.join("\n\n") : undefined,
			publishedDate: getString(item, "publish_date"),
		});
	}

	return { requestId: getString(payload, "search_id") ?? "", sources };
}

export function findParallelApiKey(storage: AgentStorageApi | null | undefined): Promise<string | null> {
	return findCredential(storage, getEnvApiKey("parallel"), "parallel");
}
