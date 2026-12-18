import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	getAssistantMessageLinkTargets,
	type LinkTargetHost,
	refreshAssistantMessageLinkTargets,
} from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	} as AssistantMessage;
}

const message = reply("See [the report](local://report.md).");

function rootHost(): LinkTargetHost & { resolutions: number } {
	const session = {};
	const host = {
		resolutions: 0,
		session,
		viewSession: session,
		resolveAssistantMessageLinkHrefs: async () => {
			host.resolutions++;
			return new Map([["local://report.md", "file:///tmp/root-report.md"]]);
		},
	};
	return host;
}

describe("assistant reply link targets", () => {
	it("gives a detached worker view neither the root's cached links nor a resolution", async () => {
		const host = rootHost();
		await refreshAssistantMessageLinkTargets(host, [message]);
		const detached = { ...host, focusedWorker: {} };
		expect((await refreshAssistantMessageLinkTargets(detached, [message])).size).toBe(0);
		expect(getAssistantMessageLinkTargets(detached).size).toBe(0);
		expect(getAssistantMessageLinkTargets(host).get("local://report.md")).toBe("file:///tmp/root-report.md");
		expect(host.resolutions).toBe(1);
	});

	it("does not publish a superseded replay's resolution", async () => {
		const host = rootHost();
		const targets = await refreshAssistantMessageLinkTargets(host, [message], () => false);
		expect(targets.size).toBe(0);
		expect(getAssistantMessageLinkTargets(host).size).toBe(0);
		expect(host.resolutions).toBe(1);
		await refreshAssistantMessageLinkTargets(host, [message], () => true);
		expect(getAssistantMessageLinkTargets(host).get("local://report.md")).toBe("file:///tmp/root-report.md");
	});
});
