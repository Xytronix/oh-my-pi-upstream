import type { InteractiveModeContext } from "./types";

/**
 * True only while the visible turn is inside a provider/agent loop.
 *
 * `AgentSession.isStreaming` also stays true for `#promptInFlightCount` during
 * post-turn recovery (retry, queued-message drain, `prompt()` unwind). The
 * working row must follow the loop itself. Keying it on the session flag
 * skips loader teardown when `agent_end` arrives during that unwind, and
 * later events re-arm "Working…" after the loop has already stopped. Esc
 * then has no terminal `agent_end` left to clear the row, and prompts typed
 * into the stuck session are queued behind a turn that will not run.
 */
export function visibleAgentLoopStreaming(ctx: InteractiveModeContext): boolean {
	if (ctx.focusedWorker?.backend === "supervisor") return ctx.focusedWorker.isStreaming;
	return ctx.viewSession.agent.state.isStreaming === true;
}
