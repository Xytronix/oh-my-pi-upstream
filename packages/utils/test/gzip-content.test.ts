import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import {
	contentSizeSync,
	encodeGzipContent,
	GZIP_CONTENT_TAIL_BYTES,
	inflateStreamIfGzip,
	peekFileEndsInflated,
	peekFileInflatedSync,
	readTextInflated,
} from "@oh-my-pi/pi-utils/gzip-content";
import { readLines } from "@oh-my-pi/pi-utils";

/** JSONL lines with varied, only partly repetitive content. */
function jsonl(lines: number): Buffer {
	return Buffer.from(
		Array.from({ length: lines }, (_, i) => `{"i":${i},"x":"${((i * 7919) % 1000).toString(36).repeat(5)}"}\n`).join(
			"",
		),
	);
}

describe("gzip content", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-gzip-content-"));
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("reads content past the tail size identically through every reader, as a standard gzip file", async () => {
		const content = jsonl(60_000);
		expect(content.byteLength).toBeGreaterThan(GZIP_CONTENT_TAIL_BYTES);
		const file = path.join(dir, "big.jsonl");
		fs.writeFileSync(file, encodeGzipContent(content));

		// Any concatenated-member gzip decoder reads it whole.
		expect(gunzipSync(fs.readFileSync(file)).equals(content)).toBe(true);
		expect(await readTextInflated(file)).toBe(content.toString());
		expect(contentSizeSync(file)).toBe(content.byteLength);
		expect(peekFileInflatedSync(file, 4096, bytes => Buffer.from(bytes)).equals(content.subarray(0, 4096))).toBe(
			true,
		);
		const [head, tail] = await peekFileEndsInflated(file, 4096, 32_768, (a, b) => [Buffer.from(a), Buffer.from(b)]);
		expect(head.equals(content.subarray(0, 4096))).toBe(true);
		expect(tail.equals(content.subarray(content.byteLength - 32_768))).toBe(true);
		// A window wider than the tail member still ends at the content's end.
		const wide = await peekFileEndsInflated(file, 0, GZIP_CONTENT_TAIL_BYTES + 10, (_, b) => Buffer.from(b));
		expect(wide.equals(content.subarray(content.byteLength - GZIP_CONTENT_TAIL_BYTES - 10))).toBe(true);
		const lines: string[] = [];
		for await (const line of readLines(inflateStreamIfGzip(Bun.file(file).stream()))) {
			lines.push(Buffer.from(line).toString());
		}
		expect(lines).toHaveLength(60_000);
		expect(lines.at(-1)).toBe(content.toString().trimEnd().split("\n").at(-1));
	});

	it("reads windows wider than a small file's content as the whole content", async () => {
		const content = jsonl(10);
		const file = path.join(dir, "small.jsonl");
		fs.writeFileSync(file, encodeGzipContent(content));

		const [head, tail] = await peekFileEndsInflated(file, 1 << 20, 1 << 20, (a, b) => [
			Buffer.from(a),
			Buffer.from(b),
		]);
		expect(head.equals(content)).toBe(true);
		expect(tail.equals(content)).toBe(true);
	});

	it("passes a plain stream through without reading ahead of its consumer", async () => {
		let reads = 0;
		const chunk = new Uint8Array(256 * 1024).fill(0x7b);
		const source = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					reads += 1;
					controller.enqueue(chunk);
				},
			},
			{ highWaterMark: 0 },
		);
		const reader = inflateStreamIfGzip(source).getReader();
		const first = await reader.read();
		const second = await reader.read();

		// One source read per consumer read; any read-ahead would have pulled more by now.
		expect(first.value).toBe(chunk);
		expect(second.value).toBe(chunk);
		expect(reads).toBe(2);
		await reader.cancel();
	});
});
