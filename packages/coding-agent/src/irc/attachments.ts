/**
 * IRC message attachments — sender-local files carried to an in-process peer.
 *
 * `hub send attachments:[…]` resolves each path at the send boundary: the
 * bytes land in the process blob store and the message carries metadata only
 * ({@link IrcAttachment}). In-process peers share that store, so a local leg
 * costs nothing to carry and the recipient materializes native content blocks
 * straight from `blobId` ({@link renderIrcAttachments}).
 *
 * Bytes never leave this host. An external leg (a `kind: "external"` virtual
 * peer, or the Supervisor plain-name fallback) resolves a different
 * filesystem, so it carries {@link externalAttachmentLines} — name, mime,
 * size, no content.
 *
 * Only what a provider wire can actually represent travels: images become
 * image blocks, PDFs become their extracted text (no wire here carries a
 * document block). Everything else, and everything over the caps, degrades to
 * a descriptor line in the body — a send is never lost to its attachments.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { formatBytes, getBlobsDir, logger, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { blobExtensionForImageMimeType, BlobStore } from "../session/blob-store";
import { resolveReadPath } from "../tools/path-utils";
import { convertBufferWithMarkit } from "../utils/markit";

/** One file travelling with an IRC message. Metadata only: the bytes stay in the blob store. */
export interface IrcAttachment {
	/** Basename as the sender named it. */
	name: string;
	/** Sniffed from the bytes, never from the filename. */
	mime: string;
	size: number;
	/** SHA-256 hex of the bytes in this process's blob store. */
	blobId: string;
}

/** Files carried per send. Small on purpose: attachments are context, not transport. */
export const IRC_ATTACHMENT_MAX_FILES = 8;
/** Per-file byte cap. Over it, the file is described instead of carried. */
export const IRC_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;

/** Cap on extracted document text injected into a recipient's context. */
const DOCUMENT_TEXT_MAX_CHARS = 24_000;
const PDF_MIME = "application/pdf";
const PDF_MAGIC = "%PDF-";
const ATTACHMENT_HEADER = "--- attachments ---";

export interface IrcAttachmentResolution {
	attachments: IrcAttachment[];
	/** Descriptor lines for files that could not travel; appended to the body. */
	skipped: string[];
}

function errorText(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
}

/**
 * Renderable mime for `bytes`, or null when no provider wire can represent
 * them. Sniffed from content so a mislabeled name cannot smuggle bytes the
 * recipient's model would reject.
 */
function attachmentMime(bytes: Buffer): string | null {
	const image = parseImageMetadata(bytes);
	if (image) return image.mimeType;
	return bytes.subarray(0, PDF_MAGIC.length).toString("latin1") === PDF_MAGIC ? PDF_MIME : null;
}

/**
 * Resolve sender-local paths into carried attachments. Never throws and never
 * rejects a send: an over-cap, missing, or non-renderable file becomes a
 * `skipped` descriptor line instead. Those lines keep the sender's absolute
 * path — it resolves for the in-process peers this feature serves, and is
 * marked sender-local for anyone else.
 */
export async function resolveIrcAttachments(paths: readonly string[], cwd?: string): Promise<IrcAttachmentResolution> {
	const attachments: IrcAttachment[] = [];
	const skipped: string[] = [];
	const blobs = new BlobStore(getBlobsDir());
	const base = cwd ?? process.cwd();
	for (const raw of paths) {
		const requested = raw.trim();
		if (!requested) continue;
		const name = path.basename(requested) || requested;
		if (attachments.length >= IRC_ATTACHMENT_MAX_FILES) {
			skipped.push(`- ${name} — not attached: over the ${IRC_ATTACHMENT_MAX_FILES}-file cap per message.`);
			continue;
		}
		try {
			const absolute = await resolveReadPath(requested, base);
			const stat = await fs.promises.stat(absolute);
			if (!stat.isFile()) {
				skipped.push(`- ${name} — not attached: not a regular file (sender-local path: ${absolute}).`);
				continue;
			}
			if (stat.size > IRC_ATTACHMENT_MAX_BYTES) {
				skipped.push(
					`- ${name} — not attached: ${formatBytes(stat.size)} is over the ` +
						`${formatBytes(IRC_ATTACHMENT_MAX_BYTES)} per-file cap (sender-local path: ${absolute}).`,
				);
				continue;
			}
			const bytes = await fs.promises.readFile(absolute);
			const mime = attachmentMime(bytes);
			if (!mime) {
				skipped.push(
					`- ${name} — not attached: ${formatBytes(bytes.byteLength)}, no form a model can read ` +
						`(images and PDF travel; sender-local path: ${absolute}).`,
				);
				continue;
			}
			// Typed sidecar keeps the blob openable by the `read` tool.
			const extension = mime === PDF_MIME ? "pdf" : blobExtensionForImageMimeType(mime);
			const stored = await blobs.put(bytes, { extension });
			attachments.push({ name, mime, size: bytes.byteLength, blobId: stored.hash });
		} catch (error) {
			skipped.push(`- ${name} — not attached: ${errorText(error)}.`);
		}
	}
	return { attachments, skipped };
}

/** Append an attachment section to a body, or return it unchanged when there is nothing to say. */
export function appendAttachmentLines(body: string, lines: readonly string[]): string {
	if (lines.length === 0) return body;
	return `${body}\n\n${ATTACHMENT_HEADER}\n${lines.join("\n")}`;
}

/** Neutral `- name (mime, size)` lines for a summary surface. */
export function attachmentDescriptorLines(attachments: readonly IrcAttachment[]): string[] {
	return attachments.map(attachment => `- ${attachment.name} (${attachment.mime}, ${formatBytes(attachment.size)})`);
}

/** Attachment section for a leg that cannot reach this host's blob store: metadata only. */
export function externalAttachmentLines(attachments: readonly IrcAttachment[]): string[] {
	if (attachments.length === 0) return [];
	return [
		...attachmentDescriptorLines(attachments),
		"(Content stayed on the sender's machine — ask them for what you need from it.)",
	];
}

/** One-line send-result note naming what actually travelled. */
export function summarizeIrcAttachments(attachments: readonly IrcAttachment[]): string {
	const total = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
	const names = attachments.map(attachment => attachment.name).join(", ");
	return `Attached ${attachments.length} file(s), ${formatBytes(total)}: ${names}.`;
}

/** Fence wide enough that the fenced text cannot terminate it early. */
function fence(content: string): string {
	let width = 3;
	for (const run of content.match(/`+/g) ?? []) width = Math.max(width, run.length + 1);
	const ticks = "`".repeat(width);
	return `${ticks}\n${content}\n${ticks}`;
}

export interface RenderedIrcAttachments {
	/** Attachment section for the recipient's text block; empty when there is nothing to render. */
	text: string;
	/** Native image blocks for the recipient's next LLM turn. */
	images: ImageContent[];
}

async function renderDocument(label: string, bytes: Buffer, blobPath: string, signal?: AbortSignal): Promise<string> {
	try {
		const converted = await convertBufferWithMarkit(bytes, "pdf", signal);
		if (converted.ok) {
			const text =
				converted.content.length > DOCUMENT_TEXT_MAX_CHARS
					? `${converted.content.slice(0, DOCUMENT_TEXT_MAX_CHARS)}\n…text truncated at ${DOCUMENT_TEXT_MAX_CHARS} characters; read ${blobPath} for the rest.`
					: converted.content;
			return `- ${label} — extracted text:\n${fence(text)}`;
		}
		return `- ${label} — text extraction failed (${converted.error ?? "unknown error"}); read ${blobPath}.`;
	} catch (error) {
		// Extraction is best-effort: the document is still on disk under its
		// typed blob sidecar, so hand over the path instead of failing delivery.
		logger.debug("IRC attachment document conversion failed", { blobPath, error: errorText(error) });
		return `- ${label} — text extraction failed (${errorText(error)}); read ${blobPath}.`;
	}
}

/**
 * Materialize carried attachments for a recipient in this process: native
 * image blocks plus a text section that names every attachment (and carries
 * extracted document text). A model without image input still sees the
 * section — the image blocks themselves are replaced with a placeholder
 * downstream by the active model's capability check.
 */
export async function renderIrcAttachments(
	attachments: readonly IrcAttachment[],
	signal?: AbortSignal,
): Promise<RenderedIrcAttachments> {
	const blobs = new BlobStore(getBlobsDir());
	const lines: string[] = [];
	const images: ImageContent[] = [];
	for (const attachment of attachments) {
		const label = `${attachment.name} (${attachment.mime}, ${formatBytes(attachment.size)})`;
		let bytes: Buffer | null = null;
		try {
			bytes = await blobs.get(attachment.blobId);
		} catch (error) {
			logger.debug("IRC attachment blob read failed", { blobId: attachment.blobId, error: errorText(error) });
		}
		if (!bytes) {
			lines.push(`- ${label} — unavailable: blob ${attachment.blobId.slice(0, 12)} is no longer in the store.`);
			continue;
		}
		if (attachment.mime === PDF_MIME) {
			const blobPath = path.join(blobs.dir, `${attachment.blobId}.pdf`);
			lines.push(await renderDocument(label, bytes, blobPath, signal));
			continue;
		}
		images.push({ type: "image", data: bytes.toString("base64"), mimeType: attachment.mime });
		lines.push(`- ${label} — attached below as an image.`);
	}
	return { text: lines.length > 0 ? `${ATTACHMENT_HEADER}\n${lines.join("\n")}` : "", images };
}
