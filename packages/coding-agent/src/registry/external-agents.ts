/**
 * Whole-transcript reads of `external` registry refs (agents that run outside
 * this process, such as Supervisor jobs) for `read agent://<id>` and
 * `history://<id>`.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { parseSessionEntries } from "../session/session-loader";
import type { ExternalAgentControls } from "./agent-hub-types";

/** Most bytes one read of an external agent's whole transcript takes, against a pager that never ends. */
const MAX_EXTERNAL_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

/**
 * An external agent's whole transcript, as `read agent://<id>` and `history://<id>` show it: paged from byte 0 until
 * a page adds no complete line. A reset page replaces what was read; a returned `error` fails the read like a thrown one.
 * Every page gets the reader's `signal`, and its abort fails the read at once, also while a page is pending.
 */
export async function readExternalTranscriptMessages(
	external: ExternalAgentControls,
	signal?: AbortSignal,
): Promise<AgentMessage[]> {
	let text = "";
	let cursor = 0;
	let read = 0;
	while (read < MAX_EXTERNAL_TRANSCRIPT_BYTES) {
		const page = await untilAborted(signal, () => external.readTranscript(cursor, signal));
		if (!page) throw new Error("External transcript unavailable");
		if (page.error) throw new Error(page.error);
		const complete = page.text.slice(0, page.text.lastIndexOf("\n") + 1);
		if (page.reset) text = "";
		if (!complete) break;
		const bytes = Buffer.byteLength(complete, "utf-8");
		text += complete;
		cursor = (page.reset ? 0 : cursor) + bytes;
		read += bytes;
	}
	return parseSessionEntries(text).flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}
