import { describe, expect, it } from "bun:test";
import type { ExternalAgentControls, ExternalTranscriptPage } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { readExternalTranscriptMessages } from "@oh-my-pi/pi-coding-agent/registry/external-agents";

/** One session JSONL line holding an assistant reply. */
function reply(id: string, text: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: new Date(0).toISOString(), message: { role: "assistant", content: [{ type: "text", text }], timestamp: 0 } })}\n`;
}

function controls(readTranscript: ExternalAgentControls["readTranscript"]): ExternalAgentControls {
	return { readTranscript } as ExternalAgentControls;
}

function texts(messages: Awaited<ReturnType<typeof readExternalTranscriptMessages>>): string[] {
	return messages.flatMap(message =>
		message.role === "assistant" ? message.content.flatMap(part => (part.type === "text" ? [part.text] : [])) : [],
	);
}

// `read agent://<id>` and `history://<id>` read an external agent's (a Supervisor job's) whole transcript this way.
describe("readExternalTranscriptMessages", () => {
	it("pages from byte 0 until a page adds no complete line", async () => {
		const transcript = reply("a", "first draft") + reply("b", "final answer");
		const reads: number[] = [];
		const messages = await readExternalTranscriptMessages(
			controls(async fromByte => {
				reads.push(fromByte);
				// One line per page, like a pager that caps its page size.
				const end = transcript.indexOf("\n", fromByte) + 1 || fromByte;
				return { text: transcript.slice(fromByte, end), newSize: end };
			}),
		);

		expect(texts(messages)).toEqual(["first draft", "final answer"]);
		expect(reads).toEqual([0, Buffer.byteLength(reply("a", "first draft")), Buffer.byteLength(transcript)]);
	});

	it("replaces what it read on a reset page and ignores a trailing partial line", async () => {
		const first = reply("a", "stale");
		const rebuilt = reply("b", "rebuilt");
		const pages: ExternalTranscriptPage[] = [
			{ text: first, newSize: first.length },
			{ text: `${rebuilt}{"type":"mess`, newSize: rebuilt.length, reset: true },
			{ text: "", newSize: rebuilt.length },
		];
		const messages = await readExternalTranscriptMessages(controls(async () => pages.shift()!));

		expect(texts(messages)).toEqual(["rebuilt"]);
	});

	it("fails on a page error or a missing page", async () => {
		await expect(
			readExternalTranscriptMessages(controls(async () => ({ text: "", newSize: 0, error: "job purged" }))),
		).rejects.toThrow("job purged");
		await expect(readExternalTranscriptMessages(controls(async () => null))).rejects.toThrow(
			"External transcript unavailable",
		);
	});

	it("passes the abort signal to each page and stops a pending read on abort", async () => {
		const asked = Promise.withResolvers<AbortSignal | undefined>();
		const controller = new AbortController();
		const reading = readExternalTranscriptMessages(
			controls((_fromByte, signal) => {
				asked.resolve(signal);
				// A remote read that never answers.
				return Promise.withResolvers<ExternalTranscriptPage>().promise;
			}),
			controller.signal,
		);
		const signal = await asked.promise;
		controller.abort();
		// Not `rejects`: on a read that never settles it keeps bun running past the test's timeout.
		const failure = await reading.then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(Error);
		expect(signal?.aborted).toBe(true);
	});
});
