import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { loadEntriesFromFileStream, loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { listSessionsReadOnly, type SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { overlayTitleSlotContent, type SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { encodeGzipContent, isGzipContent, parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./session-manager/helpers";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/** A transcript written by SessionManager in a fresh session dir. */
async function writeTranscript(): Promise<{ dir: string; file: string; original: Buffer }> {
	const temp = TempDir.createSync("@omp-gzip-content-");
	tempDirs.push(temp);
	const dir = temp.path();
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "compress me later", timestamp: Date.now() });
	manager.appendMessage(makeAssistantMessage());
	await manager.setSessionName("Original title", "user");
	await manager.flush();
	const file = manager.getSessionFile()!;
	await manager.close();
	return { dir, file, original: fs.readFileSync(file) };
}

/** Replace `file` in place by its gzip-content form, keeping its mtime, as `omp gc --compress` does. */
function compressInPlace(file: string): void {
	const { atime, mtime } = fs.statSync(file);
	fs.writeFileSync(file, encodeGzipContent(fs.readFileSync(file)));
	fs.utimesSync(file, atime, mtime);
	expect(isGzipContent(fs.readFileSync(file))).toBe(true);
}

function listingView(session: SessionInfo) {
	return {
		id: session.id,
		title: session.title,
		firstMessage: session.firstMessage,
		messageCount: session.messageCount,
		assistantTurns: session.assistantTurns,
		status: session.status,
		modified: session.modified.getTime(),
	};
}

function entryIds(text: string): unknown[] {
	return parseJsonlLenient<Record<string, unknown>>(text)
		.filter(entry => entry.type !== "session" && entry.id !== undefined)
		.map(entry => entry.id);
}

describe("gzip-content session transcripts", () => {
	it("resume with identical entries and list identically", async () => {
		const { dir, file } = await writeTranscript();
		const plain = await loadSessionFile(file);
		const plainListing = (await listSessionsReadOnly(dir, new FileSessionStorage())).map(listingView);
		expect(plainListing).toHaveLength(1);
		expect(plainListing[0].firstMessage).toBe("compress me later");

		compressInPlace(file);

		const loaded = await loadSessionFile(file);
		expect(loaded.entries).toEqual(plain.entries);
		expect(loaded.titleSlot).toEqual(plain.titleSlot);
		expect(loaded.invalidHeader).toBe(false);
		const resumed = await SessionManager.open(file, dir);
		try {
			expect(resumed.getEntries()).toEqual(plain.entries.filter(entry => entry.type !== "session"));
			expect(resumed.getSessionName()).toBe("Original title");
		} finally {
			await resumed.close();
		}
		expect((await listSessionsReadOnly(dir, new FileSessionStorage())).map(listingView)).toEqual(plainListing);
	});

	it("stores the transcript plain again when a resumed session appends and rewrites", async () => {
		const { dir, file, original } = await writeTranscript();
		compressInPlace(file);

		const resumed = await SessionManager.open(file, dir);
		try {
			resumed.appendMessage({ role: "user", content: "after resume", timestamp: Date.now() });
			await resumed.flush();
			const appended = fs.readFileSync(file);
			expect(isGzipContent(appended)).toBe(false);
			expect(appended.subarray(0, original.byteLength).equals(original)).toBe(true);
			const text = appended.toString("utf8");
			expect(text.slice(original.byteLength)).toContain("after resume");
			expect(entryIds(text)).toEqual(resumed.getEntries().map(entry => entry.id));

			// A full rewrite compares the file to the size this session recorded at resume.
			await resumed.rewriteEntries();
			expect(entryIds(fs.readFileSync(file, "utf8"))).toEqual(resumed.getEntries().map(entry => entry.id));
		} finally {
			await resumed.close();
		}
	});

	it("rewrites the title slot of a compressed transcript into a plain file", async () => {
		const { file, original } = await writeTranscript();
		compressInPlace(file);

		const update: SessionTitleUpdate = { title: "Renamed", source: "user", updatedAt: new Date().toISOString() };
		await new FileSessionStorage().updateSessionTitle(file, update);

		const updated = fs.readFileSync(file);
		expect(isGzipContent(updated)).toBe(false);
		expect(updated.toString("utf8")).toBe(overlayTitleSlotContent(original.toString("utf8"), update));
		expect((await loadSessionFile(file)).titleSlot?.title).toBe("Renamed");
	});

	it("streams a compressed transcript's content and measures it in content bytes", async () => {
		const { file, original } = await writeTranscript();
		const plain = await loadEntriesFromFileStream(file);
		compressInPlace(file);

		const streamed = await loadEntriesFromFileStream(file);
		expect(streamed.entries).toEqual(plain.entries);
		expect(streamed.titleSlot).toEqual(plain.titleSlot);
		expect(streamed.sourceSize).toBe(original.byteLength);
		expect((await loadSessionFile(file)).sourceSize).toBe(original.byteLength);
	});
});
