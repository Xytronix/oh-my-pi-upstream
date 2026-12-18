import type { AgentPeerMetadata } from "@oh-my-pi/pi-ai";
import { sanitizeDisplayLabel } from "../extensibility/inventory/display-text";
import { oneLineLabel } from "../task/task-details";

export type { AgentPeerMetadata };

/** Peer-message types and roster constants shared by messaging, `wait`, and child prompts. */

/** Maximum live peer rows embedded in child prompts. */
export const DEFAULT_PEER_ROSTER_LIMIT = 32;

/** Serializable peer message retained in coordination result snapshots. */
export interface IrcMessage {
	id: string;
	/** Sender agent id. */
	from: string;
	/** Display name of a sender in another omp instance (its session title, see `AgentMesh.label`); replies still go to `from`. */
	fromLabel?: string;
	/** Recipient agent id (resolved; "all" is expanded by the tool, not stored). */
	to: string;
	/** Presentation snapshots captured when sent, not resolved while rendering history. */
	fromPeer?: AgentPeerMetadata;
	toPeer?: AgentPeerMetadata;
	body: string;
	ts: number;
	/** Message id being answered. */
	replyTo?: string;
	/**
	 * Automated wake-turn relay of a woken subagent's stop output (task executor
	 * `relayWakeTurnOutput`). Relays are answers, never wake sources: the
	 * recipient's own wake-turn relay must skip them or two idle peers
	 * ping-pong forever.
	 */
	wakeRelay?: boolean;
	/**
	 * One leg of an `all` broadcast. Like relays, broadcasts never draw an
	 * automatic wake-turn reply: every woken idle peer would otherwise answer
	 * the broadcaster, mostly to say the message was not for it.
	 */
	broadcast?: boolean;
	/**
	 * Interim acknowledgement or progress on something the recipient asked
	 * (`agent://<id>?progress`): it neither answers that request nor asks one,
	 * so the recipient's `wait` keeps waiting for the actual reply.
	 */
	progress?: boolean;
}

/** Delivery outcome for one peer recipient. */
export interface IrcDeliveryReceipt {
	to: string;
	toPeer?: AgentPeerMetadata;
	outcome: "injected" | "woken" | "revived" | "failed";
	error?: string;
}

/**
 * Sender of a message the operator typed to an agent (Agent Hub chat, collab chat, RPC `steer_subagent`). Agent ids
 * are `A-Za-z0-9_-` (and `.`-joined), so this never names an agent.
 */
export const OPERATOR_SENDER_ID = "@user";

/** Status ordering for peer rosters in child prompts. */
export const LIST_STATUS_ORDER: Record<string, number> = { running: 0, idle: 1, parked: 2 };

/** Decode optional presentation from historical/custom-message details without trusting its shape. */
export function parseAgentPeerMetadata(value: unknown): AgentPeerMetadata | undefined {
	if (!value || typeof value !== "object") return undefined;
	const name = Reflect.get(value, "name");
	const title = Reflect.get(value, "title");
	const route = Reflect.get(value, "route");
	const peer: AgentPeerMetadata = {
		...(typeof name === "string" && name.trim() ? { name } : {}),
		...(typeof title === "string" && title.trim() ? { title } : {}),
		...(route === "omp" || route === "supervisor" || route === "grok-webhook" ? { route } : {}),
	};
	return peer.name || peer.title || peer.route ? peer : undefined;
}

/**
 * A safe one-line identity shared by IRC tool, steering, transcript and history views.
 * Like the Hub, a native OMP agent leads with its stable id and keeps its specialist
 * label second; other routes lead with their readable name and keep the id beside it.
 * The route precedes the observed title so narrow truncation only ever eats the title.
 */
export function formatAgentPeer(id: string, peer?: AgentPeerMetadata): string {
	const address = sanitizeDisplayLabel(id) || "?";
	const metadata = parseAgentPeerMetadata(peer);
	const name = metadata?.name ? oneLineLabel(metadata.name, 80) : "";
	const title = metadata?.title ? oneLineLabel(metadata.title, 120) : "";
	const label = name && name !== address ? name : title || address;
	const handle =
		label === address
			? address
			: metadata?.route === "omp" && label === name
				? `${address} · ${name}`
				: `${label} (${address})`;
	const route = metadata?.route ? ` [${metadata.route}]` : "";
	const distinctTitle = title && title !== label && title !== address ? ` — ${title}` : "";
	return `${handle}${route}${distinctTitle}`;
}
