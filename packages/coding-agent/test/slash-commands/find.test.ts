import { describe, expect, it, vi } from "bun:test";
import {
	executeBuiltinSlashCommand,
	executeInlineBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

function context(initial: string) {
	let text = initial;
	const showTranscriptSearch = vi.fn(() => {});
	const ctx = createInteractiveModeContext({
		composer: {
			text: () => text,
			setText: (next: string) => (text = next),
			clearDraft: () => {
				text = "";
			},
		},
		showTranscriptSearch,
	});
	return { ctx, showTranscriptSearch, text: () => text };
}

describe("/find", () => {
	it("opens the transcript search and clears the submitted command", async () => {
		const { ctx, showTranscriptSearch, text } = context("/find");
		expect(await executeBuiltinSlashCommand("/find", { ctx })).toBe(true);
		expect(showTranscriptSearch).toHaveBeenCalledTimes(1);
		expect(text()).toBe("");
	});

	it("picked mid-draft opens the search and leaves the draft alone", async () => {
		const { ctx, showTranscriptSearch, text } = context("half a prompt");
		expect(await executeInlineBuiltinSlashCommand("find", "", ctx, "main")).toBe(true);
		expect(showTranscriptSearch).toHaveBeenCalledTimes(1);
		expect(text()).toBe("half a prompt");
	});

	it("takes no arguments, so `/find foo` stays an ordinary prompt", async () => {
		const { ctx, showTranscriptSearch } = context("/find foo");
		expect(await executeBuiltinSlashCommand("/find foo", { ctx })).toBe(false);
		expect(showTranscriptSearch).not.toHaveBeenCalled();
	});
});
