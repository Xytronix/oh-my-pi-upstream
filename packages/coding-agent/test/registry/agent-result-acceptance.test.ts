/**
 * Accepted-final-result contract (#11079): once a run's final result is accepted, the agent ref reaches a
 * terminal status and run-scoped lifecycle milestones are recorded, so a reused ref never reports a previous
 * run's acceptance.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** Minimal session: the registry only reads `runStartedAt` (an open run) for liveness corroboration. */
const settledSession = () => ({ runStartedAt: undefined }) as unknown as AgentSession;

describe("AgentRegistry final-result acceptance", () => {
	let registry: AgentRegistryApi;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		registry = AgentRegistry.global();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	const registerRunning = (session: AgentSession) =>
		registry.register({ id: "PolicyCommand", displayName: "PolicyCommand", kind: "sub", session, status: "running" });

	it("terminalizes each accepted run with its own milestones and rotates them away on the next turn", () => {
		const ref = registerRunning(settledSession());
		expect(registry.markResultAccepted("PolicyCommand", ref, ref.createdAt + 1)).toBe(true);
		expect(registry.get("PolicyCommand")?.lifecycle?.responseAt).toBe(ref.createdAt + 1);

		// The next turn starts: run-scoped milestones rotate away and nothing is reported stale.
		registry.setStatus("PolicyCommand", "running", ref);
		expect(registry.get("PolicyCommand")?.lifecycle).toEqual({ startedAt: ref.lastActivity });
		expect(registry.staleAcceptedRuns()).toEqual([]);

		expect(registry.markResultAccepted("PolicyCommand", ref, ref.createdAt + 2)).toBe(true);
		const settled = registry.get("PolicyCommand");
		expect(settled?.status).toBe("idle");
		expect(settled?.lifecycle?.responseAt).toBe(ref.createdAt + 2);
		expect(settled?.lifecycle?.acceptedAt).toBeNumber();
		expect(settled?.lifecycle?.terminalAt).toBeGreaterThanOrEqual(settled?.lifecycle?.acceptedAt ?? Infinity);
		expect(registry.staleAcceptedRuns()).toEqual([]);
	});

	it("reports an accepted run whose turn never went idle", () => {
		let runOpen = true;
		const ref = registerRunning({
			get runStartedAt(): number | undefined {
				return runOpen ? 1 : undefined;
			},
		} as unknown as AgentSession);

		// Acceptance lands while a wake turn is still in flight: not terminal yet.
		expect(registry.markResultAccepted("PolicyCommand", ref, ref.createdAt)).toBe(true);
		expect(registry.get("PolicyCommand")?.status).toBe("running");
		expect(registry.staleAcceptedRuns()).toEqual([]);

		// The run ends without the run-state mirror ever delivering `idle`.
		runOpen = false;
		expect(registry.staleAcceptedRuns().map(stale => stale.id)).toEqual(["PolicyCommand"]);
		registry.setStatus("PolicyCommand", "idle", ref);
		expect(registry.staleAcceptedRuns()).toEqual([]);
	});

	it("terminalizes an accepted run paused on background work once its run ends", () => {
		// The follow-up / wake-turn path: the result is accepted while the session's run is still
		// open (paused on an owned job), so acceptance must not settle the ref; the run's own end,
		// mirrored through syncSessionStatus, is what leaves `running`.
		let runStartedAt: number | undefined = 1;
		const listeners = new Set<(state: "running" | "idle") => void>();
		const session = {
			get runStartedAt(): number | undefined {
				return runStartedAt;
			},
			subscribeRunState(listener: (state: "running" | "idle") => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		} as unknown as AgentSession;
		const ref = registerRunning(session);
		const unsubscribe = registry.syncSessionStatus(ref.id, session);

		expect(registry.markResultAccepted(ref.id, session, ref.createdAt)).toBe(true);
		expect(registry.get(ref.id)?.status).toBe("running");
		expect(registry.staleAcceptedRuns()).toEqual([]);

		// The background job settles without waking a turn: the session closes its run.
		runStartedAt = undefined;
		for (const listener of listeners) listener("idle");

		const settled = registry.get(ref.id);
		expect(settled?.status).toBe("idle");
		expect(settled?.lifecycle?.acceptedAt).toBeNumber();
		expect(settled?.lifecycle?.terminalAt).toBeNumber();
		expect(registry.staleAcceptedRuns()).toEqual([]);
		unsubscribe();
	});

	it("ignores acceptance from a session the ref no longer owns", () => {
		const ref = registerRunning(settledSession());

		expect(registry.markResultAccepted("PolicyCommand", settledSession(), ref.createdAt)).toBe(false);
		expect(registry.get("PolicyCommand")?.lifecycle?.acceptedAt).toBeUndefined();
		expect(registry.get("PolicyCommand")?.status).toBe("running");
	});

	it("rotates current-run milestones only when the executor observes a new run clock", () => {
		const ref = registerRunning({ runStartedAt: Date.now() } as unknown as AgentSession);
		const startedAt = ref.createdAt;
		registry.markRunStarted(ref.id, startedAt, ref);
		registry.markResultAccepted(ref.id, ref, startedAt + 1);
		expect(ref.lifecycle?.acceptedAt).toBeNumber();
		registry.markRunStarted(ref.id, startedAt, ref);
		expect(ref.lifecycle?.acceptedAt).toBeNumber();
		registry.markRunStarted(ref.id, startedAt + 1000, ref);
		expect(ref.lifecycle).toEqual({ startedAt: startedAt + 1000 });
		expect(registry.staleAcceptedRuns()).toEqual([]);
	});
});
