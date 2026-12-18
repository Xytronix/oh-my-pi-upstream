import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { isAgentActivityRunning } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { runningAgentsOutsideJobs, snapshotJobs } from "../../src/async/job-control";
import { type AsyncJobDetails, AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry, resolveSupervisorPeer } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";
import type { ToolSession } from "../../src/tools";

const managers = new Set<SessionManager>();
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all([...managers].map(manager => manager.close()));
	managers.clear();
});

describe("authoritative agent presentation metadata", () => {
	it("tracks observed native titles separately from names and ignores replaced session observers", async () => {
		const manager = SessionManager.create("/cwd", "/sessions", new MemorySessionStorage());
		managers.add(manager);
		const registry = new AgentRegistry();
		const session = { sessionManager: manager, isStreaming: false } as unknown as AgentSession;
		const ref = registry.register({ id: "StableId", displayName: "scout", kind: "sub", session, status: "idle" });
		const stop = registry.syncSessionTitle(ref.id, session);
		expect(ref.sessionTitle).toBeUndefined();
		await manager.setSessionName("Inspect the worker queue", "user");
		expect(ref.sessionTitle).toBe("Inspect the worker queue");
		expect(ref.displayName).toBe("scout");
		expect(ref.id).toBe("StableId");

		registry.unregister(ref.id, ref);
		const replacement = registry.register({
			id: ref.id,
			displayName: "reviewer",
			kind: "sub",
			session: { isStreaming: false } as AgentSession,
			status: "idle",
		});
		await manager.setSessionName("A stale observer's title", "user");
		expect(replacement.sessionTitle).toBeUndefined();
		expect(replacement.displayName).toBe("reviewer");
		stop();
	});

	it("keeps the registry aligned with committed new, loaded, and restored session titles", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		const target = SessionManager.create("/cwd", "/sessions", storage);
		managers.add(manager);
		managers.add(target);
		manager.appendMessage({ role: "user", content: "source body", timestamp: 1 });
		await manager.setSessionName("Source investigation", "user");
		await manager.ensureOnDisk();
		const source = manager.captureState();
		target.appendMessage({ role: "user", content: "target body", timestamp: 2 });
		await target.setSessionName("Target investigation", "user");
		await target.ensureOnDisk();
		const targetState = target.captureState();
		await target.close();

		const registry = new AgentRegistry();
		const session = { sessionManager: manager, isStreaming: false } as unknown as AgentSession;
		const ref = registry.register({ id: "StableId", displayName: "scout", kind: "sub", session, status: "idle" });
		const stopSync = registry.syncSessionTitle(ref.id, session);
		const observed: Array<{
			title?: string;
			registryTitle?: string;
			sessionId: string;
			file?: string;
			entries: number;
		}> = [];
		const stopObserving = manager.onSessionNameChanged(() => {
			observed.push({
				title: manager.getSessionName(),
				registryTitle: ref.sessionTitle,
				sessionId: manager.getSessionId(),
				file: manager.getSessionFile(),
				entries: manager.getEntries().length,
			});
		});
		try {
			await manager.newSession();
			expect(ref.sessionTitle).toBeUndefined();
			expect(manager.getEntries()).toEqual([]);
			expect(observed[0]).toEqual({
				title: undefined,
				registryTitle: undefined,
				sessionId: manager.getSessionId(),
				file: manager.getSessionFile(),
				entries: 0,
			});
			expect(manager.getSessionId()).not.toBe(source.sessionId);

			await manager.setSessionFile(source.sessionFile!);
			expect(ref.sessionTitle).toBe("Source investigation");
			expect(observed[1]).toEqual({
				title: source.sessionName,
				registryTitle: source.sessionName,
				sessionId: source.sessionId,
				file: source.sessionFile,
				entries: source.entries.length,
			});
			await manager.setSessionFile(source.sessionFile!);
			expect(observed).toHaveLength(2);

			await manager.setSessionFile(targetState.sessionFile!);
			expect(ref.sessionTitle).toBe("Target investigation");
			expect(observed[2]).toEqual({
				title: targetState.sessionName,
				registryTitle: targetState.sessionName,
				sessionId: targetState.sessionId,
				file: targetState.sessionFile,
				entries: targetState.entries.length,
			});
			manager.restoreState(source);
			expect(ref.sessionTitle).toBe("Source investigation");
			expect(manager.getEntries()).toEqual(source.entries);
			expect(observed[3]).toEqual(observed[1]);
			manager.restoreState(source);
			expect(observed).toHaveLength(4);

			await manager.setSessionFile("/sessions/explicit-new.jsonl");
			expect(ref.sessionTitle).toBeUndefined();
			expect(observed[4]).toEqual({
				title: undefined,
				registryTitle: undefined,
				sessionId: manager.getSessionId(),
				file: "/sessions/explicit-new.jsonl",
				entries: 0,
			});
			await manager.newSession();
			expect(observed).toHaveLength(5);
			expect(ref).toMatchObject({ id: "StableId", displayName: "scout" });
		} finally {
			stopObserving();
			stopSync();
		}
	});

	it("reports the current native run clock rather than registration age and freezes its terminal boundary", () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const registry = new AgentRegistry();
		const session = { isStreaming: true } as AgentSession;
		const ref = registry.register({
			id: "Worker",
			displayName: "implementer",
			sessionTitle: "Repair admission",
			kind: "sub",
			session,
			createdAt: now - 600_000,
		});
		const host = { agentRegistry: registry, getAgentId: () => "Main" } as unknown as ToolSession;
		expect(runningAgentsOutsideJobs(host)[0]).toMatchObject({
			id: "Worker",
			name: "implementer",
			sessionTitle: "Repair admission",
			route: "omp",
			ageMs: 600_000,
		});
		expect(runningAgentsOutsideJobs(host)[0]?.durationMs).toBeUndefined();

		registry.setStatus(ref.id, "idle", ref);
		now += 30_000;
		registry.setStatus(ref.id, "running", ref);
		expect(ref.lifecycle?.startedAt).toBe(now);
		now += 65_000;
		expect(runningAgentsOutsideJobs(host)[0]?.durationMs).toBe(65_000);
		registry.setStatus(ref.id, "idle", ref);
		const terminalAt = ref.lifecycle?.terminalAt;
		expect(terminalAt! - ref.lifecycle!.startedAt!).toBe(65_000);
		now += 300_000;
		registry.setStatus(ref.id, "parked", ref);
		expect(ref.lifecycle?.terminalAt).toBe(terminalAt);
		expect(runningAgentsOutsideJobs(host)).toEqual([]);
	});

	it("uses run-state observations for an initially unknown native start without overwriting executor timing", () => {
		let listener: ((state: "running" | "idle") => void) | undefined;
		const registry = new AgentRegistry();
		const session = {
			isStreaming: true,
			subscribeRunState: (callback: typeof listener) => {
				listener = callback;
				return () => {
					listener = undefined;
				};
			},
		} as unknown as AgentSession;
		const ref = registry.register({ id: "Worker", displayName: "scout", kind: "sub", session });
		const stop = registry.syncSessionStatus(ref.id, session);
		listener!("running");
		expect(ref.lifecycle?.startedAt).toBeNumber();
		const startedAt = ref.lifecycle!.startedAt! - 1_000;
		registry.markRunStarted(ref.id, startedAt, session);
		listener!("running");
		expect(ref.lifecycle?.startedAt).toBe(startedAt);
		stop();
	});

	it("retains deferred peer presentation and uses only the matching agent's observed runtime and model", () => {
		const peer = { name: "scout", title: "Inspect queue ownership", route: "omp" as const };
		const job = {
			id: "task-job",
			agentId: "StableWorker",
			type: "task" as const,
			status: "completed",
			label: "Inspect queue ownership",
			startTime: 1_000,
			endTime: 900_000,
			latestDetails: {
				peer,
				progress: [
					{ id: "OtherWorker", durationMs: 700_000, resolvedModel: "unrelated/model" },
					{ id: "StableWorker", durationMs: 65_000, resolvedModel: "observed/model" },
				],
			},
		};
		const host = { agentRegistry: new AgentRegistry() } as unknown as ToolSession;
		expect(snapshotJobs(host, [job])[0]).toMatchObject({
			id: "task-job",
			agentUrlId: "StableWorker",
			peer,
			durationMs: 65_000,
			resolvedModel: "observed/model",
		});
		job.latestDetails.progress.pop();
		expect(snapshotJobs(host, [job])[0]?.resolvedModel).toBeUndefined();
		expect(snapshotJobs(host, [job])[0]?.peer).toEqual(peer);
	});

	it("uses confirmed external execution boundaries during result draining instead of an older live sample", () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const registry = new AgentRegistry();
		const ref = registry.register({
			id: "sub_draining",
			displayName: "RemoteWorker",
			kind: "external",
			session: null,
			status: "running",
			execution: {
				backend: "supervisor",
				jobId: "sub_draining",
				status: "done",
				startedAt: now - 65_000,
				endedAt: now,
				durationMs: 40_000,
			},
		});
		const host = {
			agentRegistry: registry,
			getAgentId: () => "Main",
			getSupervisorJobs: () => ({ getRef: (id: string) => (id === ref.id ? ref : undefined) }),
		} as unknown as ToolSession;
		expect(runningAgentsOutsideJobs(host)[0]).toMatchObject({
			id: "sub_draining",
			status: "done",
			durationMs: 65_000,
		});
		now += 600_000;
		expect(runningAgentsOutsideJobs(host)[0]?.durationMs).toBe(65_000);
	});

	it("keeps a stale native run's saved duration frozen and classifies it as non-executing", () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const registry = new AgentRegistry();
		registry.register({
			id: "StaleWorker",
			displayName: "reviewer",
			kind: "sub",
			session: { isStreaming: false } as AgentSession,
			status: "running",
			createdAt: now - 900_000,
			history: {
				metrics: { tokens: 0, requests: 0, tools: 0, cost: 0, durationMs: 65_000, durationKind: "span" },
			},
		});
		const host = { agentRegistry: registry, getAgentId: () => "Main" } as unknown as ToolSession;
		const first = runningAgentsOutsideJobs(host)[0]!;
		expect(first.durationMs).toBe(65_000);
		expect(first.live).toBe(false);
		expect(isAgentActivityRunning(first)).toBe(false);
		now += 600_000;
		const later = runningAgentsOutsideJobs(host)[0]!;
		expect(later.durationMs).toBe(65_000);
		expect(isAgentActivityRunning(later)).toBe(false);
	});

	it("freezes a native run still claimed running after its accepted response instead of aging it", () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const registry = new AgentRegistry();
		// The registry corroborates `running` with the session's open run.
		const session: { isStreaming: boolean; runStartedAt: number | undefined } = {
			isStreaming: true,
			runStartedAt: now,
		};
		const ref = registry.register({
			id: "Lingering",
			displayName: "reviewer",
			kind: "sub",
			session: session as AgentSession,
			status: "idle",
		});
		registry.setStatus(ref.id, "running", ref);
		now += 40_000;
		// A wake turn is streaming at the acceptance boundary, so the ref stays `running`.
		registry.markResultAccepted(ref.id, ref, now);
		expect(ref.status).toBe("running");
		session.isStreaming = false;
		session.runStartedAt = undefined;
		const host = { agentRegistry: registry, getAgentId: () => "Main" } as unknown as ToolSession;
		now += 600_000;
		const first = runningAgentsOutsideJobs(host)[0]!;
		expect(first).toMatchObject({ id: "Lingering", durationMs: 40_000, live: false });
		expect(isAgentActivityRunning(first)).toBe(false);
		now += 600_000;
		expect(runningAgentsOutsideJobs(host)[0]?.durationMs).toBe(40_000);
	});

	it("ages a running task agent's last frame through a silent call and freezes its settled frame", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const reported = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		let report: ((text: string, details?: AsyncJobDetails) => Promise<void>) | undefined;
		const id = manager.register(
			"task",
			"Worker",
			async ({ reportProgress }) => {
				report = reportProgress;
				await reportProgress("running", { progress: [{ id: "Worker", status: "running", durationMs: 10_000 }] });
				reported.resolve();
				return finish.promise;
			},
			{ id: "task-worker", agentId: "Worker" },
		);
		await reported.promise;
		const host = { asyncJobManager: manager, agentRegistry: new AgentRegistry() } as unknown as ToolSession;
		const duration = () => snapshotJobs(host, manager.getAllJobs())[0]?.durationMs;
		now += 5_000;
		expect(duration()).toBe(15_000);
		now += 60_000;
		expect(duration()).toBe(75_000);

		await report!("done", { progress: [{ id: "Worker", status: "completed", durationMs: 80_000 }] });
		finish.resolve("reviewed");
		await manager.getJob(id)?.promise;
		now += 600_000;
		expect(duration()).toBe(80_000);
	});
});

describe("explicit Grok peer namespace", () => {
	it("resolves namespaced peers lazily, keeps aliases unroutable, and preserves sender metadata on delivery", async () => {
		const settings = Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp" });
		const requests: { name: string; arguments: Record<string, unknown> }[] = [];
		const transport: FetchImpl = async (_input, init) => {
			const request = JSON.parse(String(init?.body));
			requests.push(request.params);
			const receipt = { agent_id: "grok-configured-specialist", status: "answered", result: "Delivery accepted" };
			return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(receipt) }] } });
		};
		for (const id of ["coding", "cos", "Chief of Staff", "grok-", "grok-coding/other"]) {
			expect(resolveSupervisorPeer(id, settings, transport)).toBeUndefined();
		}
		const peer = resolveSupervisorPeer("grok-configured-specialist", settings, transport)!;
		expect(requests).toEqual([]);
		expect(peer.peer?.route).toBe("grok-webhook");
		expect(peer.execution).toBeUndefined();
		expect(peer.sessionTitle).toBeUndefined();
		const reply = await peer.deliverExternal!(
			{
				id: "message-1",
				from: "StableSender",
				to: peer.id,
				body: "Explicitly requested question",
				ts: Date.now(),
				fromPeer: { name: "researcher", title: "Analyze the queue", route: "omp" },
			},
			{ expectsReply: true },
		);
		expect(reply).toBe("Delivery accepted");
		expect(requests).toEqual([
			{
				name: "prompt",
				arguments: {
					agent_id: "grok-configured-specialist",
					text: "Explicitly requested question",
					wait_seconds: 120,
					wait_for: "ack",
					from: "StableSender",
					source: {
						kind: "agent",
						from: "StableSender",
						name: "researcher",
						title: "Analyze the queue",
						route: "omp",
					},
				},
			},
		]);
		const ompPeer = resolveSupervisorPeer("sub_known", settings, transport)!;
		expect(ompPeer.peer?.route).toBe("supervisor");
		await ompPeer.deliverExternal!({
			id: "message-2",
			from: "StableSender",
			to: ompPeer.id,
			body: "A peer aside",
			ts: Date.now(),
		});
		expect(requests.at(-1)?.arguments).toMatchObject({ agent_id: "sub_known", mode: "aside" });
	});

	it("does not count a Supervisor ack receipt without a result as the peer's reply", async () => {
		const settings = Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp" });
		let receipt: Record<string, unknown> = {};
		const transport: FetchImpl = async () =>
			Response.json({ result: { content: [{ type: "text", text: JSON.stringify(receipt) }] } });
		const peer = resolveSupervisorPeer("agt_20261115_000000_abcdef12", settings, transport)!;
		const ask = () =>
			peer.deliverExternal!(
				{ id: "m", from: "Main", to: peer.id, body: "status?", ts: Date.now() },
				{ expectsReply: true },
			);
		// The bridge acks a peer message at injection with an empty result.
		receipt = { agent_id: peer.id, delivery_id: "dlv_1", status: "acked", delivered: true, mode: "aside" };
		expect(await ask()).toBeUndefined();
		receipt = { ...receipt, result: "  " };
		expect(await ask()).toBeUndefined();
		receipt = { ...receipt, status: "acked", result: "three files changed" };
		expect(await ask()).toBe("three files changed");
	});

	it("surfaces an unsupported aside as failed delivery without retrying as steering or follow-up", async () => {
		const settings = Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp" });
		const modes: unknown[] = [];
		const transport: FetchImpl = async (_input, init) => {
			const request = JSON.parse(String(init?.body));
			modes.push(request.params.arguments.mode);
			return Response.json({
				result: {
					isError: true,
					content: [{ type: "text", text: "Aside unsupported; restart the target with an updated bridge" }],
				},
			});
		};
		const registry = new AgentRegistry();
		registry.setExternalResolver(id => resolveSupervisorPeer(id, settings, transport));
		const bus = new IrcBus(registry);
		const receipt = await bus.send({ from: "StableSender", to: "agt_legacy", body: "A peer aside" });
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("updated bridge");
		expect(modes).toEqual(["aside"]);
	});

	it("refuses an external peer that is the sender's own session and stamps the sender session on others", async () => {
		const settings = Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp" });
		const requests: Record<string, unknown>[] = [];
		const transport: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(String(init?.body)).params.arguments);
			return Response.json({ result: { content: [{ type: "text", text: "ok" }] } });
		};
		const registry = new AgentRegistry();
		registry.setExternalResolver(id => resolveSupervisorPeer(id, settings, transport));
		const session = { sessionManager: { getSessionId: () => "sess-self" } } as unknown as AgentSession;
		registry.register({ id: "Sender", displayName: "Sender", kind: "sub", session });
		registry.register({
			id: "sub_mirror",
			displayName: "mirror",
			kind: "external",
			session: null,
			execution: { backend: "supervisor", jobId: "sub_mirror", sessionId: "sess-self" },
			deliverExternal: async () => {
				throw new Error("self delivery must not reach the transport");
			},
		});
		const bus = new IrcBus(registry);
		const refused = await bus.send({ from: "Sender", to: "sub_mirror", body: "loop" });
		expect(refused.outcome).toBe("failed");
		expect(refused.error).toContain("your own session");

		const sent = await bus.send({ from: "Sender", to: "agt_peer", body: "hello" });
		expect(sent.outcome).toBe("injected");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ agent_id: "agt_peer", sender_session_id: "sess-self" });
	});
});
