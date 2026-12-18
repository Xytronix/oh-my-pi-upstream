/**
 * Presentation helpers for host-attributed transcript traffic: agent input
 * (IRC steers, synthetic prompts) and trusted `<system-reminder>` /
 * `<system-notice>` custom-message envelopes. Neither is an editable human
 * prompt; the transcript shows a compact label (plus a short preview) and
 * keeps the raw protocol text behind the expand fold.
 */
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { formatAgentPeer } from "../../irc/irc-types";
import type { CustomMessage } from "./messages";

/** Glyphs the label joins its parts with (the active theme's symbols in the UI). */
export interface InternalLabelGlyphs {
	/** The incoming-direction arrow (`nav.back`). */
	readonly back: string;
	/** The part separator (`sep.dot`). */
	readonly dot: string;
}

const PLAIN_GLYPHS: InternalLabelGlyphs = { back: "←", dot: " · " };

/** Attribution comes from the message envelope, never an XML-looking substring in user input. */
export function isAgentInputMessage(message: UserMessage): boolean {
	return message.attribution === "agent" || message.synthetic === true;
}

/** `Agent input`, or `IRC ← <peer> · steering` for an agent's IRC steer. */
export function agentInputLabel(message: UserMessage, glyphs: InternalLabelGlyphs = PLAIN_GLYPHS): string {
	const communication = message.attribution === "agent" ? message.agentCommunication : undefined;
	const mode = message.liveSteered ? "live steering" : message.steering ? "steering" : "input";
	return communication?.kind === "irc"
		? `IRC ${glyphs.back} ${formatAgentPeer(communication.from, communication.fromPeer)}${glyphs.dot}${mode}`
		: `Agent ${mode}`;
}

/** The human-readable body shown under a collapsed agent input: an IRC steer's message, without its protocol wrapper. */
export function agentInputPreview(message: UserMessage): string | undefined {
	const communication = message.attribution === "agent" ? message.agentCommunication : undefined;
	return communication?.kind === "irc" ? communication.body : undefined;
}

/**
 * Whether the agent input's body is host protocol (an IRC steer's wrapper, a synthetic turn), shown verbatim
 * when expanded. Anything else is prose an agent wrote, such as a subagent's assignment, and reads as Markdown.
 */
export function agentInputIsProtocol(message: UserMessage): boolean {
	return message.synthetic === true || agentInputPreview(message) !== undefined;
}

/** Only a trusted custom-message envelope can mark an entire body as a supported system wrapper. */
export function systemMessageEnvelope(
	message: Pick<CustomMessage, "attribution" | "content">,
): { label: string; body: string } | undefined {
	if (message.attribution !== "agent" || typeof message.content !== "string") return undefined;
	const match = /^\s*<(system-reminder|system-notice)(?:\s+[^<>]*)?>([\s\S]*?)<\/\1>\s*$/.exec(message.content);
	if (!match) return undefined;
	return {
		label: match[1] === "system-reminder" ? "System reminder" : "System notice",
		body: match[2]!.replace(/^\r?\n|\r?\n$/g, ""),
	};
}
