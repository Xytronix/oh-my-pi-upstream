/**
 * Contract: the composer says a message waits for a compaction only while Enter really makes it wait.
 * The session stops compacting after the compaction's end event, so the label must follow that change too.
 */
import { describe, expect, it, vi } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ShakeResult } from "@oh-my-pi/pi-coding-agent/session/compaction/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { appendTrimmableTurn } from "./helpers/agent-session-8";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("composer destination around an idle compaction", () => {
	const h = useModeHarness({
		startTerminal: true,
		sessionManager: dir => {
			const manager = SessionManager.inMemory(dir);
			appendTrimmableTurn(manager);
			return manager;
		},
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true, "compaction.idleEnabled": true }) }),
	});

	it("drops the label once the session no longer compacts", async () => {
		const { mode, session } = h;
		await mode.init({ suppressWelcomeIntro: true });
		const shaken = Promise.withResolvers<ShakeResult>();
		const shake = vi.spyOn(session, "shake").mockReturnValue(shaken.promise);
		// Observed as the drawn composer observes it: a label nothing invalidates stays as it was.
		let label: string | undefined;
		const stop = createRoot(dispose => {
			effect(() => {
				label = mode.composer.destination()?.label;
			});
			return dispose;
		});
		try {
			expect(label).toBeUndefined();
			const compaction = session.runIdleCompaction({ methods: ["shake"] });
			while (shake.mock.calls.length === 0) await nextTurn();
			await nextTurn();
			expect(label).toBe("After compaction");

			shaken.resolve({ mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 100 });
			await compaction;
			await nextTurn();
			expect(session.isCompacting).toBe(false);
			expect(label).toBeUndefined();
		} finally {
			stop();
		}
	});
});
