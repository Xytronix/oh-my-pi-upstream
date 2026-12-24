/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * IRC message cards: live agent-to-agent traffic in the transcript —
 * incoming DMs (`IRC ⟵ Anna`), auto-replies sent on this session's behalf
 * (`IRC ➤ Ben auto`), relayed traffic between other agents and workpool
 * fan-outs — with the message's age and its Markdown body. Peers read as
 * their captured identity (name, title, route) on the raw address; a late
 * delivery shows both its send age and when it was delivered.
 *
 * Terminal look: `omp.irc.*` cards (`src/ui/styles/tools/irc.ts`); the
 * transcript's expand state reaches it as `term.expanded`.
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatAge } from "@oh-my-pi/pi-utils";
import { type AgentPeerMetadata, formatAgentPeer } from "../../irc/irc-types";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { providerMarkdown } from "../transcript/provider-text";
import { cleanText } from "./agent-common";

export interface IrcMessage {
	readonly kind: "incoming" | "autoreply" | "relay" | "workpool";
	readonly from?: string;
	readonly to?: string;
	/** Peer presentation captured with the message, independent of the raw address. */
	readonly fromPeer?: AgentPeerMetadata;
	readonly toPeer?: AgentPeerMetadata;
	readonly body?: string;
	readonly replyTo?: string;
	/** When the message entered this transcript (ms since epoch). */
	readonly timestamp?: number;
	/** Sender-side queue time (ms); differs from `timestamp` when delivery lagged. */
	readonly sentAt?: number;
	readonly pool?: string;
	readonly mode?: string;
}

/** Delivery lag beyond this is shown separately from the send time. */
const IRC_DELIVERY_LAG_MS = 60_000;

/**
 * The delivery note of a message that reached this transcript long after its
 * sender queued it (`delivered now`, `delivered 3m ago`), so a 25-minute-old
 * message does not read as "just now"; undefined otherwise.
 */
export function ircDeliveryNote(card: IrcMessage, now: number): string | undefined {
	if (!card.sentAt || !card.timestamp || Math.abs(card.timestamp - card.sentAt) <= IRC_DELIVERY_LAG_MS)
		return undefined;
	const since = now - card.timestamp;
	return `delivered ${since <= IRC_DELIVERY_LAG_MS ? "now" : formatAge(Math.max(1, Math.round(since / 1000)))}`;
}

/** An IRC heading with the given preset's directional glyph. */
export function ircTitle(card: IrcMessage, theme: Theme): string {
	const from = formatAgentPeer(card.from?.trim() || "?", card.fromPeer);
	const to = formatAgentPeer(card.to?.trim() || "?", card.toPeer);
	switch (card.kind) {
		case "incoming":
			return `IRC ${theme.symbols.symbol("nav.back")} ${from}`;
		case "autoreply":
			return `IRC ${theme.symbols.symbol("nav.selected")} ${to}`;
		case "workpool":
			return `Pool ${cleanText(card.pool?.trim() || "?")} ${theme.symbols.symbol("nav.selected")} ${to}`;
		case "relay":
			return `IRC ${from} ${theme.symbols.symbol("nav.selected")} ${to}`;
	}
}

/**
 * One IRC message as a card. `expanded` is the transcript's expand state. A note on the work around it:
 * standing in Tern's transcript, it folds into the work run before it instead of splitting it.
 */
export function IrcMessageCard(props: {
	readonly message: IrcMessage;
	readonly expanded?: () => boolean;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const card = props.message;
	const body = card.body ?? "";
	const tail: TspSpan[] = [];
	if (card.kind === "autoreply") tail.push({ s: "muted", t: " auto" });
	if (card.kind === "workpool" && card.mode) tail.push({ s: "muted", t: ` ${cleanText(card.mode)}` });
	if (card.replyTo) tail.push({ s: "muted", t: " reply" });
	const expanded = props.expanded;
	// The age runs from when the sender queued the message, else from its arrival.
	const sent = card.sentAt || card.timestamp;
	const delivery = ircDeliveryNote(card, Date.now());
	return (
		<card
			role={`omp.irc.${card.kind}`}
			chatPart="note"
			tone="info"
			head={() => [{ s: "toolTitle strong", t: ircTitle(card, currentTheme()) }, ...tail]}
			collapsible={body.trim().length > 0}
			preview={{ lines: 3 }}
			term={() => ({ message: card, expanded: expanded?.() === true })}
		>
			{sent ? (
				<row gap="xs">
					{delivery ? <text spans={[{ s: "dim", t: "sent" }]} /> : undefined}
					<elapsed age={Date.now() - sent} format="short" />
					<text spans={[{ s: "dim", t: delivery ? `ago · ${delivery}` : "ago" }]} />
				</row>
			) : undefined}
			{body.trim() ? <md {...providerMarkdown(body, props.obfuscator?.())} /> : undefined}
		</card>
	);
}
