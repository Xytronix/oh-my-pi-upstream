/**
 * Server side of TypeSafe's System One wire format (`POST /v1/systemone`),
 * served by the auth-gateway so TypeSafe SDKs and omp's own `NativeJudge`
 * can point `TYPESAFE_BASE_URL` at the gateway and never hold the real key.
 *
 * JSON base64, optional inline images, and multipart image requests are normalized
 * to the same typed request. Validation failures answer `422` like TypeSafe;
 * credential and feature-header policy remains in the gateway route.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { isJudgmentImageContentType, validateJudgmentRequest } from "../judgment/request";
import type { JudgmentRequest, JudgmentResult } from "../judgment/types";

/** Malformed multipart framing/assets use the vendor's 400 response, not schema validation's 422. */
export class SystemOneRequestError extends Error {
	readonly status = 400;
}

export interface SystemOneParsedRequest {
	modelId: string;
	request: JudgmentRequest;
}

/** `POST /v1/systemone` response body; `cost` (USD) appears only when the route billed one. */
export interface SystemOneResponseBody {
	model: string;
	answers: JudgmentResult["answers"];
	usage: { input_tokens: number; output_tokens: number; cost?: number };
}

/**
 * Validate the canonical System One request after JSON or multipart parsing.
 * @throws {AIError.ValidationError} when routing fields, questions, or image assets are malformed.
 */
export function parseRequest(body: unknown): SystemOneParsedRequest {
	if (!isRecord(body) || typeof body.model !== "string" || body.model.length === 0) {
		throw new AIError.ValidationError("systemone: model must be a non-empty string");
	}
	const request = {
		state: body.state,
		questions: body.questions,
		...(body.assets === undefined ? {} : { assets: body.assets }),
		...(body.images === undefined ? {} : { images: body.images }),
	};
	validateJudgmentRequest(request);
	return { modelId: body.model, request };
}

const HEADER_TOKEN_CHARACTER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]$/;

function invalidMultipart(detail: string): never {
	throw new SystemOneRequestError(`systemone: ${detail}`);
}

/** MIME parameters may contain escaped quotes and semicolons inside quoted strings. */
function parseParameterizedHeader(header: string): { value: string; parameters: Map<string, string> } {
	if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(header)) invalidMultipart("invalid multipart header");
	const separator = header.indexOf(";");
	const value = (separator < 0 ? header : header.slice(0, separator)).replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase();
	if (!value) invalidMultipart("empty multipart header value");
	const parameters = new Map<string, string>();
	let cursor = separator < 0 ? header.length : separator;
	while (cursor < header.length) {
		cursor++;
		while (header[cursor] === " " || header[cursor] === "\t") cursor++;
		const nameStart = cursor;
		while (cursor < header.length && HEADER_TOKEN_CHARACTER.test(header[cursor])) cursor++;
		const name = header.slice(nameStart, cursor).toLowerCase();
		while (header[cursor] === " " || header[cursor] === "\t") cursor++;
		if (!name || header[cursor++] !== "=") invalidMultipart("invalid multipart header parameter");
		while (header[cursor] === " " || header[cursor] === "\t") cursor++;
		let parameter = "";
		if (header[cursor] === '"') {
			cursor++;
			let closed = false;
			while (cursor < header.length) {
				let character = header[cursor++];
				if (character === '"') {
					closed = true;
					break;
				}
				if (character === "\\") {
					if (cursor === header.length) invalidMultipart("invalid quoted multipart parameter");
					character = header[cursor++];
				}
				parameter += character;
			}
			if (!closed) invalidMultipart("unterminated quoted multipart parameter");
		} else {
			const start = cursor;
			while (cursor < header.length && HEADER_TOKEN_CHARACTER.test(header[cursor])) cursor++;
			if (start === cursor) invalidMultipart("empty multipart parameter");
			parameter = header.slice(start, cursor);
		}
		while (header[cursor] === " " || header[cursor] === "\t") cursor++;
		if (cursor < header.length && header[cursor] !== ";") invalidMultipart("invalid multipart header parameter");
		if (parameters.has(name)) invalidMultipart("duplicate multipart header parameter");
		parameters.set(name, parameter);
	}
	return { value, parameters };
}

interface MultipartBoundaryLine {
	next: number;
	closing: boolean;
}

/** A boundary prefix inside image bytes is not a delimiter unless it ends a valid boundary line. */
function readBoundaryLine(bytes: Buffer, cursor: number): MultipartBoundaryLine | undefined {
	const closing = bytes[cursor] === 45 && bytes[cursor + 1] === 45;
	if (closing) cursor += 2;
	while (bytes[cursor] === 32 || bytes[cursor] === 9) cursor++;
	if (closing && cursor === bytes.length) return { next: cursor, closing };
	if (bytes[cursor] !== 13 || bytes[cursor + 1] !== 10) return undefined;
	return { next: cursor + 2, closing };
}

interface MultipartPart {
	data: Buffer;
	contentType: string;
}

/**
 * Read original part headers and bytes together. Native FormData decoders can infer
 * File.type from filename, so their output is not an authoritative MIME boundary.
 */
function readMultipartParts(bytes: Buffer, contentType: string): Map<string, MultipartPart> {
	const boundary = parseParameterizedHeader(contentType).parameters.get("boundary");
	if (!boundary || !/^[0-9A-Za-z'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(" ")) {
		invalidMultipart("invalid multipart boundary");
	}
	const marker = Buffer.from(`--${boundary}`);
	const delimiter = Buffer.from(`\r\n--${boundary}`);
	if (!bytes.subarray(0, marker.length).equals(marker))
		invalidMultipart("multipart body must start with its boundary");
	let line = readBoundaryLine(bytes, marker.length);
	if (!line) invalidMultipart("malformed multipart boundary line");
	const parts = new Map<string, MultipartPart>();
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	while (!line.closing) {
		const headerEnd = bytes.indexOf("\r\n\r\n", line.next);
		if (headerEnd < 0) invalidMultipart("malformed multipart headers");
		let headerText: string;
		try {
			headerText = decoder.decode(bytes.subarray(line.next, headerEnd));
		} catch {
			invalidMultipart("multipart headers must be UTF-8");
		}
		const headers = new Map<string, string>();
		for (const headerLine of headerText.split("\r\n")) {
			const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*)$/.exec(headerLine);
			if (!match || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(match[2]))
				invalidMultipart("invalid multipart header");
			const name = match[1].toLowerCase();
			if (headers.has(name)) invalidMultipart("duplicate multipart header");
			headers.set(name, match[2].replace(/[ \t]+$/g, ""));
		}
		const disposition = parseParameterizedHeader(headers.get("content-disposition") ?? "");
		const name = disposition.parameters.get("name");
		if (disposition.value !== "form-data" || !name || parts.has(name)) {
			invalidMultipart("multipart part names must be unique and non-empty");
		}
		const mediaHeader = headers.get("content-type");
		const mediaType = mediaHeader ? parseParameterizedHeader(mediaHeader).value : "";
		if (parts.size === 0) {
			if (name !== "request") invalidMultipart("first multipart part must be named request");
			if (mediaType !== "application/json")
				invalidMultipart("first request part must have content type application/json");
		} else if (!isJudgmentImageContentType(mediaType)) {
			invalidMultipart("unsupported image part content type");
		}
		const bodyStart = headerEnd + 4;
		let boundaryStart = bytes.indexOf(delimiter, bodyStart);
		let next: MultipartBoundaryLine | undefined;
		while (boundaryStart >= 0) {
			next = readBoundaryLine(bytes, boundaryStart + delimiter.length);
			if (next) break;
			boundaryStart = bytes.indexOf(delimiter, boundaryStart + delimiter.length);
		}
		if (boundaryStart < 0 || !next) invalidMultipart("multipart closing boundary is missing");
		parts.set(name, { data: bytes.subarray(bodyStart, boundaryStart), contentType: mediaType });
		line = next;
	}
	if (line.next !== bytes.length) invalidMultipart("unexpected data after multipart closing boundary");
	return parts;
}

/**
 * Read the actual HTTP wire. Multipart requires an application/json `request`
 * first, unique non-empty part names, and a one-to-one mapping of files to assets.
 */
export async function readRequestBody(req: Request): Promise<unknown> {
	const contentType = req.headers.get("content-type") ?? "";
	if (!/^multipart\/form-data[ \t]*(?:;|$)/i.test(contentType)) return req.json();
	const parts = readMultipartParts(Buffer.from(await req.arrayBuffer()), contentType);
	const first = parts.get("request");
	if (!first) invalidMultipart("multipart request part is missing");
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(first.data));
	} catch {
		invalidMultipart("request part must contain valid UTF-8 JSON");
	}
	if (!isRecord(body)) invalidMultipart("request part must contain an object");
	if (body.assets !== undefined && !isRecord(body.assets)) invalidMultipart("assets must be a map");
	const used = new Set<string>(["request"]);
	const assets = Object.fromEntries(
		Object.entries(body.assets ?? {}).map(([reference, asset]) => {
			if (!isRecord(asset) || asset.part === undefined) return [reference, asset];
			const name = asset.part;
			if (typeof name !== "string" || !name || used.has(name)) {
				invalidMultipart("each image part must belong to exactly one asset");
			}
			const file = parts.get(name);
			if (!file) invalidMultipart("an asset image part is missing");
			used.add(name);
			// System One explicitly gives part precedence when data_base64 is also supplied.
			const { part: _part, data_base64: _base64, ...fields } = asset;
			return [reference, { ...fields, data: new Blob([file.data], { type: file.contentType }) }];
		}),
	);
	if (used.size !== parts.size) invalidMultipart("every file part must belong to an asset");
	return { ...body, ...(body.assets === undefined ? {} : { assets }) };
}

/** Re-encode a judgment result in TypeSafe's response shape. */
export function encodeResponse(result: JudgmentResult): SystemOneResponseBody {
	const usage: SystemOneResponseBody["usage"] = {
		input_tokens: result.usage.input,
		output_tokens: result.usage.output,
	};
	if (result.billedCostUsd !== undefined) usage.cost = result.billedCostUsd;
	return { model: result.model, answers: result.answers, usage };
}

/** @deprecated Use `noStoreErrorResponse` from `auth-gateway/http`. */
export { noStoreErrorResponse as formatError } from "../auth-gateway/http";
