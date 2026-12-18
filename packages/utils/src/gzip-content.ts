/**
 * Gzip-content files: a file whose bytes are a gzip stream (RFC 1952) stored
 * under its original name, so it keeps its path while taking less space.
 * `omp gc --compress` stores cold session transcripts this way where the
 * filesystem has no transparent compression (Linux). Readers detect one by its
 * magic bytes (`1f 8b`), never by its name, and see the inflated content.
 *
 * Plain files take their usual path through every reader here: the magic is
 * sniffed from bytes the read fetches anyway (a prefix, the first stream
 * chunk), so a plain file costs no extra read.
 *
 * {@link encodeGzipContent} writes the content as up to two gzip members: the
 * head, then the last {@link GZIP_CONTENT_TAIL_BYTES}. An index subfield in the
 * first member's header (`FEXTRA`, ID `OM`) records the content's length and
 * where the tail member starts, so a reader takes the length or a tail window
 * without inflating the whole file. Any gzip decoder that handles concatenated
 * members (`gunzip`, node's zlib, `DecompressionStream`) reads the file whole;
 * `Bun.gunzipSync` stops after the first member, so it must not be used here.
 */
import * as fs from "node:fs";
import { promisify } from "node:util";
import * as zlib from "node:zlib";

/** Content past this length is stored in a separate tail member, so tail windows up to it inflate alone. */
export const GZIP_CONTENT_TAIL_BYTES = 1024 * 1024;

const GZIP_ID1 = 0x1f;
const GZIP_ID2 = 0x8b;
const GZIP_DEFLATE = 8;
const GZIP_FLAG_EXTRA = 0x04;
const GZIP_OS_UNKNOWN = 0xff;
/** Fixed gzip header: magic, method, flags, mtime, extra flags, OS. */
const GZIP_HEADER_BYTES = 10;
/** Index subfield ID. */
const INDEX_SI1 = 0x4f; // "O"
const INDEX_SI2 = 0x4d; // "M"
/** Index payload: content length, tail member's file offset, tail's content offset (u64 LE each). */
const INDEX_PAYLOAD_BYTES = 24;
/** Header of a member with the index: fixed header, XLEN, subfield ID and length, payload. */
const INDEXED_HEADER_BYTES = GZIP_HEADER_BYTES + 2 + 4 + INDEX_PAYLOAD_BYTES;
/** Compressed bytes first read to inflate a prefix; each retry reads four times as much. */
const PREFIX_FIRST_READ = 64 * 1024;

const gunzipAsync = promisify(zlib.gunzip);
/** Inflates what a truncated gzip stream holds instead of rejecting it as incomplete. */
const PARTIAL_INFLATE: zlib.ZlibOptions = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
const EMPTY = new Uint8Array(0);

/** Whether `bytes` (a file's first bytes) open a gzip stream. */
export function isGzipContent(bytes: Uint8Array): boolean {
	return bytes.byteLength >= 2 && bytes[0] === GZIP_ID1 && bytes[1] === GZIP_ID2;
}

interface GzipContentIndex {
	/** Length of the inflated content. */
	contentBytes: number;
	/** File offset of the tail member; 0 when the content is one member. */
	tailOffset: number;
	/** Content offset where the tail member's content starts. */
	tailStart: number;
}

/** The index in a gzip-content file's first bytes, or undefined for a gzip stream written without one. */
function readIndex(head: Uint8Array): GzipContentIndex | undefined {
	if (head.byteLength < INDEXED_HEADER_BYTES || !isGzipContent(head)) return undefined;
	if (head[2] !== GZIP_DEFLATE || (head[3] & GZIP_FLAG_EXTRA) === 0) return undefined;
	const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
	if (view.getUint16(GZIP_HEADER_BYTES, true) < 4 + INDEX_PAYLOAD_BYTES) return undefined;
	const field = GZIP_HEADER_BYTES + 2;
	if (head[field] !== INDEX_SI1 || head[field + 1] !== INDEX_SI2) return undefined;
	if (view.getUint16(field + 2, true) !== INDEX_PAYLOAD_BYTES) return undefined;
	return {
		contentBytes: Number(view.getBigUint64(field + 4, true)),
		tailOffset: Number(view.getBigUint64(field + 12, true)),
		tailStart: Number(view.getBigUint64(field + 20, true)),
	};
}

/** One gzip member holding `content`, with `index` in its header when given. */
function gzipMember(content: Uint8Array, index?: GzipContentIndex): Buffer[] {
	const header = Buffer.alloc(index ? INDEXED_HEADER_BYTES : GZIP_HEADER_BYTES);
	header[0] = GZIP_ID1;
	header[1] = GZIP_ID2;
	header[2] = GZIP_DEFLATE;
	header[9] = GZIP_OS_UNKNOWN;
	if (index) {
		header[3] = GZIP_FLAG_EXTRA;
		header.writeUInt16LE(4 + INDEX_PAYLOAD_BYTES, GZIP_HEADER_BYTES);
		const field = GZIP_HEADER_BYTES + 2;
		header[field] = INDEX_SI1;
		header[field + 1] = INDEX_SI2;
		header.writeUInt16LE(INDEX_PAYLOAD_BYTES, field + 2);
		header.writeBigUInt64LE(BigInt(index.contentBytes), field + 4);
		header.writeBigUInt64LE(BigInt(index.tailOffset), field + 12);
		header.writeBigUInt64LE(BigInt(index.tailStart), field + 20);
	}
	const trailer = Buffer.alloc(8);
	trailer.writeUInt32LE(zlib.crc32(content) >>> 0, 0);
	trailer.writeUInt32LE(content.byteLength >>> 0, 4);
	return [header, zlib.deflateRawSync(content, { level: 9 }), trailer];
}

/** `content` as gzip-content file bytes (see the module comment). */
export function encodeGzipContent(content: Uint8Array): Buffer {
	const contentBytes = content.byteLength;
	if (contentBytes <= GZIP_CONTENT_TAIL_BYTES) {
		return Buffer.concat(gzipMember(content, { contentBytes, tailOffset: 0, tailStart: 0 }));
	}
	const tailStart = contentBytes - GZIP_CONTENT_TAIL_BYTES;
	// The index's own length is fixed, so the head member's length is known before the offset is filled in.
	const head = gzipMember(content.subarray(0, tailStart), { contentBytes, tailOffset: 0, tailStart });
	const tailOffset = head.reduce((total, part) => total + part.byteLength, 0);
	head[0].writeBigUInt64LE(BigInt(tailOffset), GZIP_HEADER_BYTES + 2 + 4 + 8);
	return Buffer.concat([...head, ...gzipMember(content.subarray(tailStart))]);
}

/** `bytes` inflated when they are gzip content, otherwise `bytes` itself. */
export function inflateGzipContentSync(bytes: Uint8Array): Uint8Array {
	return isGzipContent(bytes) ? zlib.gunzipSync(bytes) : bytes;
}

/** Like {@link inflateGzipContentSync}, inflating off the event loop. */
export async function inflateGzipContent(bytes: Uint8Array): Promise<Uint8Array> {
	return isGzipContent(bytes) ? await gunzipAsync(bytes) : bytes;
}

/** The content of `filePath`, inflated when it is a gzip-content file. */
export async function readFileInflated(filePath: string): Promise<Uint8Array> {
	return inflateGzipContent(await Bun.file(filePath).bytes());
}

/** Synchronous {@link readFileInflated}. */
export function readFileInflatedSync(filePath: string): Uint8Array {
	return inflateGzipContentSync(fs.readFileSync(filePath));
}

/** The UTF-8 text of `filePath`, inflated when it is a gzip-content file. */
export async function readTextInflated(filePath: string): Promise<string> {
	const bytes = await Bun.file(filePath).bytes();
	return isGzipContent(bytes) ? (await gunzipAsync(bytes)).toString("utf8") : new TextDecoder().decode(bytes);
}

/**
 * `stream` (a file's bytes from offset 0), inflated when it opens with the gzip
 * magic; otherwise the same bytes, chunk for chunk. The magic is sniffed from
 * the first chunk, which is delivered rather than re-read.
 */
export function inflateStreamIfGzip(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	const reader = stream.getReader();
	/** Sniffed bytes not yet delivered; undefined until the first pull sniffs them. */
	let head: Uint8Array | undefined;
	let inflated: AsyncIterator<Uint8Array> | undefined;
	// No read-ahead: each consumer read costs at most one source read, so a reader that stops early reads no further.
	const noReadAhead = { highWaterMark: 0 };
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (head === undefined) {
					head = EMPTY;
					let ended = false;
					while (head.byteLength < 2 && !ended) {
						const next = await reader.read();
						if (next.done) ended = true;
						else head = head.byteLength === 0 ? next.value : Buffer.concat([head, next.value]);
					}
					if (isGzipContent(head)) {
						const first = head;
						// File chunks are ArrayBuffer-backed, which DecompressionStream requires.
						const compressed = new ReadableStream<Uint8Array<ArrayBuffer>>(
							{
								start(inner) {
									inner.enqueue(first as Uint8Array<ArrayBuffer>);
									if (ended) inner.close();
								},
								async pull(inner) {
									const next = await reader.read();
									if (next.done) inner.close();
									else inner.enqueue(next.value as Uint8Array<ArrayBuffer>);
								},
								cancel(reason) {
									return reader.cancel(reason);
								},
							},
							noReadAhead,
						);
						inflated = compressed.pipeThrough(new DecompressionStream("gzip"))[Symbol.asyncIterator]();
						head = EMPTY;
					} else if (ended) {
						if (head.byteLength > 0) controller.enqueue(head);
						controller.close();
						return;
					}
				}
				if (inflated) {
					const next = await inflated.next();
					if (next.done) controller.close();
					else controller.enqueue(next.value);
					return;
				}
				// A plain stream: the sniffed bytes, then the source's chunks as they are.
				if (head.byteLength > 0) {
					controller.enqueue(head);
					head = EMPTY;
					return;
				}
				const next = await reader.read();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			async cancel(reason) {
				if (inflated) await inflated.return?.(reason);
				else await reader.cancel(reason);
			},
		},
		noReadAhead,
	);
}

/** Reads `length` bytes of an open file at `position`, fewer at end of file. */
type ReadAt = (length: number, position: number) => Promise<Uint8Array> | Uint8Array;

/**
 * Up to the first `maxBytes` of a gzip file's content, inflating only as much
 * of the file as needed: a growing compressed prefix, partially inflated.
 */
async function inflatePrefix(readAt: ReadAt, size: number, maxBytes: number): Promise<Uint8Array> {
	for (let length = PREFIX_FIRST_READ; ; length *= 4) {
		const compressed = await readAt(Math.min(length, size), 0);
		const inflated = zlib.gunzipSync(compressed, PARTIAL_INFLATE);
		if (inflated.byteLength >= maxBytes || compressed.byteLength >= size) return inflated.subarray(0, maxBytes);
	}
}

/**
 * The last `maxBytes` of a gzip file's content: from its tail member alone
 * when the index says that member holds them, else from the whole file.
 */
async function inflateSuffix(readAt: ReadAt, head: Uint8Array, size: number, maxBytes: number): Promise<Uint8Array> {
	const index = readIndex(head);
	const tailCovers = index !== undefined && index.tailOffset > 0 && index.contentBytes - index.tailStart >= maxBytes;
	const from = tailCovers ? index.tailOffset : 0;
	const content = zlib.gunzipSync(await readAt(size - from, from));
	return content.subarray(Math.max(0, content.byteLength - maxBytes));
}

function readAtSync(fd: number): (length: number, position: number) => Uint8Array {
	return (length, position) => {
		const buffer = Buffer.allocUnsafe(length);
		let read = 0;
		while (read < length) {
			const bytesRead = fs.readSync(fd, buffer, read, length - read, position + read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read);
	};
}

function readAtAsync(handle: fs.promises.FileHandle): (length: number, position: number) => Promise<Uint8Array> {
	return async (length, position) => {
		const buffer = Buffer.allocUnsafe(length);
		let read = 0;
		while (read < length) {
			const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read);
	};
}

/**
 * Synchronously reads up to `maxBytes` from the start of `filePath`'s content
 * (inflated for a gzip-content file) and returns `op(prefix)`. On a plain file
 * this is one read, like `peekFileSync`.
 */
export function peekFileInflatedSync<T>(filePath: string, maxBytes: number, op: (prefix: Uint8Array) => T): T {
	const fd = fs.openSync(filePath, "r");
	try {
		const readAt = readAtSync(fd);
		const head = readAt(Math.max(maxBytes, 2), 0);
		if (!isGzipContent(head)) return op(head.subarray(0, maxBytes));
		const { size } = fs.fstatSync(fd);
		for (let length = PREFIX_FIRST_READ; ; length *= 4) {
			const compressed = readAt(Math.min(length, size), 0);
			const inflated = zlib.gunzipSync(compressed, PARTIAL_INFLATE);
			if (inflated.byteLength >= maxBytes || compressed.byteLength >= size) {
				return op(inflated.subarray(0, maxBytes));
			}
		}
	} finally {
		fs.closeSync(fd);
	}
}

/** Like {@link peekFileInflatedSync} but uses async I/O. */
export function peekFileInflated<T>(filePath: string, maxBytes: number, op: (prefix: Uint8Array) => T): Promise<T> {
	return peekFileEndsInflated(filePath, maxBytes, 0, prefix => op(prefix));
}

/**
 * Up to the first `prefixBytes` and last `suffixBytes` of `filePath`'s
 * content (inflated for a gzip-content file), passed to `op`. On a plain file
 * this reads what `peekFileEnds` reads; a window longer than the content is
 * the whole content. On a gzip-content file the prefix inflates from a
 * compressed prefix and the suffix from the tail member, so a large cold
 * transcript is not inflated whole for a header or a status tail.
 */
export async function peekFileEndsInflated<T>(
	filePath: string,
	prefixBytes: number,
	suffixBytes: number,
	op: (prefix: Uint8Array, suffix: Uint8Array) => T,
): Promise<T> {
	const handle = await fs.promises.open(filePath, "r");
	try {
		const readAt = readAtAsync(handle);
		const { size } = await handle.stat();
		// At least the index, so a gzip-content file's tail is found without a second header read.
		const head = await readAt(Math.min(size, Math.max(prefixBytes, INDEXED_HEADER_BYTES)), 0);
		if (!isGzipContent(head)) {
			const prefix = head.subarray(0, Math.max(0, prefixBytes));
			if (suffixBytes <= 0) return op(prefix, EMPTY);
			if (size <= head.byteLength) return op(prefix, head.subarray(Math.max(0, head.byteLength - suffixBytes)));
			const tailLength = Math.min(suffixBytes, size);
			return op(prefix, await readAt(tailLength, size - tailLength));
		}
		const prefix = prefixBytes > 0 ? await inflatePrefix(readAt, size, prefixBytes) : EMPTY;
		const suffix = suffixBytes > 0 ? await inflateSuffix(readAt, head, size, suffixBytes) : EMPTY;
		return op(prefix, suffix);
	} finally {
		await handle.close();
	}
}

/** Length of `filePath`'s content: its size, or the inflated length of a gzip-content file. */
export function contentSizeSync(filePath: string): number {
	const fd = fs.openSync(filePath, "r");
	try {
		const readAt = readAtSync(fd);
		const { size } = fs.fstatSync(fd);
		const head = readAt(Math.min(size, INDEXED_HEADER_BYTES), 0);
		if (!isGzipContent(head)) return size;
		return readIndex(head)?.contentBytes ?? zlib.gunzipSync(readAt(size, 0)).byteLength;
	} finally {
		fs.closeSync(fd);
	}
}
