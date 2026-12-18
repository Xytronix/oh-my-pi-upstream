/**
 * Per-turn tool-approval lifecycle.
 *
 * `tool_approval_requested`/`tool_approval_resolved` are notification-only
 * events raised by the tool wrapper's approval gate, and the session keeps no
 * queryable pending-approval collection. This tracker pairs them so a turn-end
 * screen can tell "the run stopped because a human is still deciding (or
 * refused)" from "the assistant simply stopped".
 *
 * The window is one agent run: it is reset at `agent_start`, so decisions made
 * during a tool step remain visible when a later model step settles that run.
 */

/** Resolution reported by the approval gate. */
export type ApprovalDecision = "approved" | "denied" | "cancelled" | "unknown";

/** Approval state of the current turn window. */
export type ApprovalState = "unknown" | "pending" | "approved" | "denied" | "cancelled";

export interface ApprovalSnapshot {
	readonly state: ApprovalState;
	/** Whether any approval activity was observed in this window. */
	readonly requested: boolean;
	/** Requests still awaiting a resolution. */
	readonly pending: number;
}

/** Notification shape shared with the extension runner's approval observers. */
export interface ToolApprovalNotification {
	readonly sessionId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly phase: "requested" | "resolved";
	readonly decision?: ApprovalDecision;
}

export class ApprovalTracker {
	#pending = new Set<string>();
	#requested = false;
	#approved = false;
	#denied = false;
	#cancelled = false;
	/** A decision landed whose pending span this window never saw. */
	#unpaired = false;

	noteRequested(toolCallId: string): void {
		this.#requested = true;
		this.#pending.add(toolCallId);
	}

	noteResolved(toolCallId: string, decision: ApprovalDecision): void {
		const paired = this.#pending.delete(toolCallId);
		this.#requested = true;
		// A resolution whose request predates this window (or carries no decision)
		// is real but unpairable, so the window stays conservative instead of
		// claiming a clean approval.
		if (!paired || decision === "unknown") this.#unpaired = true;
		switch (decision) {
			case "approved":
				this.#approved = true;
				break;
			case "denied":
				this.#denied = true;
				break;
			case "cancelled":
				this.#cancelled = true;
				break;
			case "unknown":
				break;
		}
	}

	/** The whole approval flow was torn down (abort, dispose, protocol cancel). */
	noteCancelled(): void {
		if (!this.#requested && this.#pending.size === 0) return;
		this.#requested = true;
		this.#pending.clear();
		this.#cancelled = true;
	}

	/**
	 * Start a fresh agent-run window. Requests still awaiting a decision stay
	 * pending: they are live across run boundaries, and dropping them would
	 * report a paused run as a clean stop.
	 */
	resetForTurn(): void {
		this.#approved = false;
		this.#denied = false;
		this.#cancelled = false;
		this.#unpaired = false;
		this.#requested = this.#pending.size > 0;
	}

	state(): ApprovalState {
		if (this.#pending.size > 0) return "pending";
		if (this.#cancelled) return "cancelled";
		if (this.#denied) return "denied";
		if (this.#unpaired) return "unknown";
		if (this.#approved) return "approved";
		return "unknown";
	}

	snapshot(): ApprovalSnapshot {
		return Object.freeze({ state: this.state(), requested: this.#requested, pending: this.#pending.size });
	}
}
