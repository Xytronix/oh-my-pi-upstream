import * as AIError from "../error";
import { isEmbeddedImageContent, validateImageInput } from "../images/shared";
import type { JudgmentImageAsset, JudgmentRequest, Questions } from "./types";

const IMAGE_FORMATS: Record<string, true> = { png: true, jpg: true, jpeg: true };
const IMAGE_CONTENT_TYPES: Record<string, true> = {
	"": true,
	"image/png": true,
	"image/jpeg": true,
	"image/jpg": true,
	"application/octet-stream": true,
};
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UTF8 = new TextEncoder();

function invalid(detail: string): never {
	throw new AIError.JudgmentRequestError(`judgment: ${detail}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function validateJson(value: unknown, field: string, depth = 0): void {
	if (value === null || typeof value === "string" || typeof value === "boolean") return;
	if (typeof value === "number" && Number.isFinite(value)) return;
	if (depth >= 64) invalid(`${field} exceeds 64 nested levels`);
	if (Array.isArray(value)) {
		for (const entry of value) validateJson(entry, field, depth + 1);
		return;
	}
	if (isObject(value)) {
		for (const entry of Object.values(value)) validateJson(entry, field, depth + 1);
		return;
	}
	invalid(`${field} must contain only finite JSON values; put images in assets, not content`);
}

function validateContent(value: unknown, field: string, allowNull = true): void {
	if (typeof value !== "string" && !(allowNull && value === null) && !Array.isArray(value) && !isObject(value)) {
		invalid(`${field} must be a string, object, array${allowNull ? ", or null" : ""}`);
	}
	validateJson(value, field);
}

/** Multipart accepts only the image media types documented by System One. */
export function isJudgmentImageContentType(contentType: string): boolean {
	return Object.hasOwn(IMAGE_CONTENT_TYPES, contentType.toLowerCase());
}

function validateAsset(asset: unknown): asserts asset is JudgmentImageAsset {
	if (!isObject(asset) || (asset.type !== undefined && asset.type !== "image")) invalid("assets must be images");
	if (
		asset.format !== undefined &&
		(typeof asset.format !== "string" || !Object.hasOwn(IMAGE_FORMATS, asset.format))
	) {
		invalid("unsupported image format");
	}
	if (asset.data instanceof Blob) {
		if (asset.data.size === 0) invalid("image assets must contain non-empty data");
		if (asset.data_base64 !== undefined || asset.part !== undefined) invalid("send each asset only once");
		if (!isJudgmentImageContentType(asset.data.type)) invalid("unsupported image content type");
		return;
	}
	if (
		asset.data !== undefined ||
		asset.part !== undefined ||
		typeof asset.format !== "string" ||
		typeof asset.data_base64 !== "string" ||
		asset.data_base64.length === 0 ||
		!BASE64.test(asset.data_base64)
	) {
		invalid("image assets need a Blob or padded standard data_base64 with png/jpg/jpeg format");
	}
	validateImageInput({ data: asset.data_base64, mimeType: asset.format === "png" ? "image/png" : "image/jpeg" });
}

/** Asset replacement examines values, never object keys. Whole values win before substring matches. */
function collectReferences(value: unknown, references: ReadonlySet<string>, used: Set<string>): void {
	if (typeof value === "string") {
		if (references.has(value)) {
			used.add(value);
			return;
		}
		let from = 0;
		while (from < value.length) {
			let first: string | undefined;
			let firstAt = value.length;
			for (const reference of references) {
				const at = value.indexOf(reference, from);
				if (at >= 0 && (at < firstAt || (at === firstAt && reference.length > (first?.length ?? 0)))) {
					first = reference;
					firstAt = at;
				}
			}
			if (first === undefined) break;
			used.add(first);
			from = firstAt + first.length;
		}
	} else if (Array.isArray(value)) {
		for (const entry of value) collectReferences(entry, references, used);
	} else if (isObject(value)) {
		for (const entry of Object.values(value)) collectReferences(entry, references, used);
	}
}

export function judgmentAssetReferencesFor(
	request: JudgmentRequest,
	questions: Questions,
	references: ReadonlySet<string>,
): Set<string> {
	const used = new Set<string>();
	collectReferences(request.state, references, used);
	for (const question of Object.values(questions)) {
		collectReferences(question.instructions, references, used);
		collectReferences(question.criteria, references, used);
	}
	return used;
}

/** Keep every state/chunk image, but omit assets belonging only to other questions. */
export function judgmentAssetsFor(request: JudgmentRequest, questions: Questions): JudgmentRequest["assets"] {
	if (!request.assets) return undefined;
	const references = new Set(Object.keys(request.assets));
	const used = judgmentAssetReferencesFor(request, questions, references);
	return used.size === 0
		? undefined
		: Object.fromEntries([...used].map(reference => [reference, request.assets![reference]]));
}

/** Validate the canonical JSON/Blob boundary before any request can lose data in serialization. */
export function validateJudgmentRequest(value: unknown): asserts value is JudgmentRequest {
	if (!isObject(value)) invalid("request must be an object");
	validateContent(value.state, "state", false);
	if (!isObject(value.questions) || Object.keys(value.questions).length === 0)
		invalid("questions must be a non-empty map");
	for (const [id, question] of Object.entries(value.questions)) {
		if (!isObject(question)) invalid(`question ${JSON.stringify(id)} must be an object`);
		validateContent(question.instructions, "instructions");
		switch (question.type) {
			case "noul":
				if (question.criteria !== undefined) {
					if (!isObject(question.criteria)) invalid("Noul criteria must be a true/false map");
					for (const [label, content] of Object.entries(question.criteria)) {
						if (label !== "true" && label !== "false") invalid("Noul criteria supports only true and false");
						validateContent(content, "criteria");
					}
				}
				break;
			case "choice":
				if (!isObject(question.criteria)) invalid("Choice criteria must be an option map");
				if (Object.keys(question.criteria).length > 255) invalid("Choice accepts at most 255 options");
				for (const content of Object.values(question.criteria)) validateContent(content, "criteria");
				break;
			case "score":
				if (!Array.isArray(question.criteria) || question.criteria.length < 2 || question.criteria.length > 10) {
					invalid("Score requires two to ten levels");
				}
				for (const content of question.criteria) validateContent(content, "criteria");
				break;
			case "box":
				if (question.criteria !== undefined) invalid("Box does not accept criteria");
				break;
			default:
				invalid("unsupported question type");
		}
	}
	if (value.images !== undefined) {
		if (!Array.isArray(value.images)) invalid("images must be an array");
		for (const [index, image] of value.images.entries()) {
			if (!isEmbeddedImageContent(image)) {
				invalid(
					`images[${index}] must contain non-empty canonical base64 data, an image MIME type, and valid detail`,
				);
			}
		}
	}
	if (value.assets !== undefined && !isObject(value.assets)) invalid("assets must be a reference map");
	const assets = (value.assets ?? {}) as Record<string, unknown>;
	let referenceBytes = 0;
	for (const [reference, asset] of Object.entries(assets)) {
		const length = UTF8.encode(reference).byteLength;
		if (!reference.trim() || length > 1024)
			invalid("asset references must be non-blank and at most 1024 UTF-8 bytes");
		referenceBytes += length;
		validateAsset(asset);
	}
	if (referenceBytes > 65_536) invalid("asset references exceed 65536 UTF-8 bytes in total");
	const request = value as unknown as JudgmentRequest;
	const references = new Set(Object.keys(assets));
	const used = judgmentAssetReferencesFor(request, request.questions, references);
	if (used.size !== references.size)
		invalid("every asset must be referenced in state, instructions, or criteria values");
	for (const [id, question] of Object.entries(request.questions)) {
		if (question.type !== "box") continue;
		if (question.image !== undefined) {
			const count = request.images?.length ?? 0;
			if (!Number.isInteger(question.image) || question.image < 0 || question.image >= count) {
				invalid(`box question "${id}" names image ${question.image}, but the request has ${count} images`);
			}
			continue;
		}
		const visible = new Set<string>();
		collectReferences(request.state, references, visible);
		collectReferences(question.instructions, references, visible);
		if (visible.size === 0) invalid("Box requires an image in its state or instructions");
	}
}
