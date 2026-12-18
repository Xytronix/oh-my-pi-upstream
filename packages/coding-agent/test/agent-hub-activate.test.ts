/**
 * Hub Enter contract: an owned native sub or supervisor row inspects through
 * `focusAgent` and closes the hub on success. Advisors stay on the fullscreen
 * live-tail transcript viewer. Inspection does not resume or cancel. A focus
 * failure keeps the hub open and surfaces the error as a notice. Resume and
 * cancel follow the owned capability, not a boolean prompt flag.
 * `history.readOnly` is a workspace permission, not a chat lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { agentTranscriptSource, createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import {
	type AgentMetrics,
	aggregateMetrics,
	hubFallbackStatsSession,
	hubRowMetrics,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub-projection";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type {
	AgentRecordLike,
	ExternalAgentControls,
	OwnedSupervisorJobs,
} from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { visitEntriesFromFileStream } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type HubProps, type MountedHub, mountAgentHub } from "./helpers/agent-hub";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";

const AGENT_ID = "Worker";
const TEST_CWD = path.resolve("agent-hub-cwd");
const CREATED_AT = "2026-07-30T01:13:37.835Z";
const STUB_SESSION = { subscribe: () => () => {} } as unknown as AgentSession;

/** A persisted subagent session file; entries chain parent → child after the header. */
function childJsonl(
	id: string,
	entries: object[] = [{ type: "session_init", systemPrompt: "system", task: "work", tools: ["read"] }],
	timestamp = CREATED_AT,
): string {
	return [
		{ type: "session", version: 3, id, timestamp, cwd: TEST_CWD },
		...entries.map((entry, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, ...entry })),
	]
		.map(entry => JSON.stringify(entry))
		.join("\n");
}

function billedUsage(cost: number): Usage {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function assistantTurn(model: Model, cost: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "work completed" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: billedUsage(cost),
		stopReason: "stop",
		timestamp,
	};
}

function subAgent(id: string, overrides: Partial<RegisterInput> = {}): RegisterInput {
	return {
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		session: STUB_SESSION,
		sessionFile: null,
		status: "running",
		...overrides,
	};
}

function mount(agents: AgentRegistry, props: Partial<HubProps<AgentRecordLike>> = {}): MountedHub {
	return mountAgentHub({
		...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents, sessionFile: props.sessionFile }),
		registry: agents,
		irc: new IrcBus(agents),
		focusAgent: async () => {},
		...props,
	});
}

/** Mounts a hub over `main.jsonl` whose subagent files (relative to `main/`) are written first. */
async function persistedHub(dir: string, files: Record<string, string>, mtimes: Record<string, Date> = {}) {
	const sessionFile = path.join(dir, "main.jsonl");
	await Bun.write(sessionFile, "");
	for (const name in files) {
		const file = path.join(dir, "main", name);
		await Bun.write(file, files[name]!);
		if (mtimes[name]) await fs.utimes(file, mtimes[name], mtimes[name]);
	}
	const agents = new AgentRegistry();
	const hub = mount(agents, { sessionFile });
	await hub.handle.persistedReady;
	return { hub, agents };
}

const ROSTER_ENTRY_PATTERN = /^(❯| ) (?:(?:(?:│ {3}| {4})*)(?:├── |└── ))?(\S+) (\S+)/u;

function rosterCells(hub: MountedHub): (string | undefined)[] {
	return hub.lines().map(raw => {
		const line = Bun.stripANSI(raw);
		if (!line.startsWith("│ ")) return undefined;
		const divider = line.indexOf("│", Math.max(2, Math.floor(line.length / 3)));
		return divider < 0 ? undefined : line.slice(2, Math.max(2, divider - 1));
	});
}

const rosterId = (cell: string | undefined) => (cell ? ROSTER_ENTRY_PATTERN.exec(cell)?.[3] : undefined);

function renderedRosterEntry(hub: MountedHub, id: string): string {
	const cells = rosterCells(hub);
	const start = cells.findIndex(cell => rosterId(cell) === id);
	expect(start).toBeGreaterThanOrEqual(0);
	const entry: string[] = [];
	for (let i = start; i < cells.length; i++) {
		const cell = cells[i];
		if (cell === undefined || cell.trim().length === 0 || (i > start && ROSTER_ENTRY_PATTERN.test(cell))) break;
		entry.push(cell.trimEnd());
	}
	return entry.join("\n");
}

function externalControls(partial: {
	readTranscript: ExternalAgentControls["readTranscript"];
	cancel: ExternalAgentControls["cancel"];
}): ExternalAgentControls {
	const unavailable = { available: false as const, reason: "not used by this test" };
	return {
		capabilities: {
			steer: { available: true as const },
			followUp: unavailable,
			interrupt: unavailable,
			cancel: { available: true as const },
			resume: unavailable,
			images: unavailable,
		},
		messages: [] as AgentMessage[],
		subscribe: () => () => {},
		readTranscript: partial.readTranscript,
		steer: async () => {
			throw new Error("The viewer must use the owned control capability");
		},
		followUp: async () => {
			throw new Error("The viewer must use the owned control capability");
		},
		resume: async () => {
			throw new Error("The viewer must use the owned control capability");
		},
		cancel: partial.cancel,
	};
}

/** The fullscreen transcript viewer the host opens for `openTranscript`, mounted on its own layer. */
function mountTranscriptViewer(options: {
	agentId: string;
	registry: AgentRegistry;
	supervisorOwned?: OwnedSupervisorJobs;
	onClose?: () => void;
}): LayerTerminal {
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: options.agentId,
		registry: options.registry,
		supervisorOwned: options.supervisorOwned,
		terminalRows: () => 24,
		expandKeys: ["ctrl+o"],
		hubKeys: [],
		onClose: options.onClose ?? (() => {}),
		onHubClose: () => {},
	});
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 160, rows: 24, focusKind: "editor" });
	return {
		...viewer,
		dispose() {
			viewer.dispose();
			model.dispose();
		},
	};
}

describe("Agent hub Enter activation", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterEach(() => {
		resetSettingsForTest();
	});

	it.each([
		["a running agent and closes the hub", "running", STUB_SESSION],
		// Enter on a killed agent inspects it through focus; reviving needs an explicit resume.
		["a killed agent", "aborted", null],
	] as const)("Enter focuses %s", async (_case, status, session) => {
		const agents = new AgentRegistry();
		agents.register(subAgent(AGENT_ID, { status, session }));
		const focusAgent = vi.fn(async (_id: string) => {});
		const openTranscript = vi.fn();
		const done = Promise.withResolvers<void>();
		const onDone = vi.fn(() => done.resolve());
		const hub = mount(agents, { focusAgent, openTranscript, onDone });

		hub.press("enter");
		await done.promise; // activation is fire-and-forget async; onDone signals completion

		expect(focusAgent.mock.calls).toEqual([[AGENT_ID]]);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(openTranscript).not.toHaveBeenCalled();
		hub.dispose();
	});

	it.each(["running", "idle", "parked", "aborted"] as const)(
		"Enter opens the transcript of a %s agent an extension runs elsewhere instead of focusing it",
		status => {
			const agents = new AgentRegistry();
			agents.register(subAgent(AGENT_ID, { status, session: null, runsElsewhere: true }));
			const focusAgent = vi.fn(async (_id: string) => {});
			const openTranscript = vi.fn();
			const hub = mount(agents, { focusAgent, openTranscript });

			hub.press("enter");

			expect(openTranscript.mock.calls).toEqual([[AGENT_ID, undefined]]);
			expect(focusAgent).not.toHaveBeenCalled();
			hub.dispose();
		},
	);

	it("a focus failure keeps the hub open and shows the error as a notice", async () => {
		const message = 'Agent "X" is aborted and cannot be revived';
		const agents = new AgentRegistry();
		agents.register(subAgent(AGENT_ID));
		const onDone = vi.fn();
		const hub = mount(agents, { focusAgent: () => Promise.reject(new Error(message)), onDone });

		hub.press("enter");
		// The rejection lands after the activation's microtasks: wait for the notice to paint.
		for (let i = 0; i < 20 && !hub.text().includes(message); i++) await Promise.resolve();

		expect(onDone).not.toHaveBeenCalled();
		expect(hub.text()).toContain(message);
		hub.dispose();
	});

	it("Enter inspects an aborted file-backed worker without reviving or terminating it", async () => {
		using temp = TempDir.createSync("@omp-hub-aborted-");
		const sessionFile = path.join(temp.path(), "worker.jsonl");
		await Bun.write(sessionFile, `${childJsonl("worker")}\n`);
		const agents = new AgentRegistry();
		agents.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "aborted",
		});
		const ensureLive = vi.fn(async () => {
			throw new Error("Aborted workers must not revive");
		});
		const release = vi.fn(async () => {
			throw new Error("Aborted workers must not terminate again");
		});
		const focusAgent = vi.fn(async (_id: string) => {});
		const openTranscript = vi.fn();
		const done = Promise.withResolvers<void>();
		const hub = mountAgentHub({
			...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents }),
			lifecycle: () => ({ ensureLive, release }) as never,
			onDone: () => done.resolve(),
			registry: agents,
			irc: new IrcBus(agents),
			focusAgent,
			openTranscript,
		});
		try {
			hub.press("x");
			hub.press("enter");
			await done.promise;
			expect(focusAgent).toHaveBeenCalledWith(AGENT_ID);
			expect(openTranscript).not.toHaveBeenCalled();
			expect(ensureLive).not.toHaveBeenCalled();
			expect(release).not.toHaveBeenCalled();
		} finally {
			hub.dispose();
		}
	});

	it("revives an aborted native worker only after an explicit resume command", async () => {
		using temp = TempDir.createSync("@omp-hub-resume-aborted-");
		const sessionFile = path.join(temp.path(), "worker.jsonl");
		await Bun.write(sessionFile, `${childJsonl("worker")}\n`);
		const agents = new AgentRegistry();
		agents.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "aborted",
		});
		const ensureLive = vi.fn(async (_id: string) => ({}) as AgentSession);
		const release = vi.fn(async () => true);
		const focusAgent = vi.fn(async (_id: string) => {});
		const hub = mountAgentHub({
			...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents }),
			lifecycle: () => ({ ensureLive, release }) as never,
			registry: agents,
			irc: new IrcBus(agents),
			focusAgent,
		});
		try {
			hub.press("r");
			await Promise.resolve();
			expect(ensureLive).toHaveBeenCalledWith(AGENT_ID);
			expect(focusAgent).not.toHaveBeenCalled();
			expect(release).not.toHaveBeenCalled();
		} finally {
			hub.dispose();
		}
	});

	it("keeps advisor Enter on the fullscreen live-tail transcript viewer", async () => {
		using temp = TempDir.createSync("@omp-hub-advisor-view-");
		const sessionFile = path.join(temp.path(), "advisor.jsonl");
		await Bun.write(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "advisor", timestamp: "2026-07-30T01:13:37.835Z", cwd: TEST_CWD })}\n${JSON.stringify(
				{
					type: "message",
					id: "tail",
					parentId: null,
					timestamp: "2026-07-30T01:13:37.835Z",
					message: { role: "user", content: "ADVISOR_TAIL", timestamp: 1 },
				},
			)}\n`,
		);
		const agents = new AgentRegistry();
		agents.register({
			id: "Advisor",
			displayName: "Advisor",
			kind: "advisor",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "idle",
		});
		const focusAgent = vi.fn(async () => {});
		const openTranscript = vi.fn();
		const ensured: string[] = [];
		const released: string[] = [];
		vi.useFakeTimers();
		const hub = mountAgentHub({
			...createAgentHubRuntime({
				settings: Settings.isolated(),
				registry: agents,
				lifecycle: {
					ensureLive: async (id: string) => {
						ensured.push(id);
						return {} as AgentSession;
					},
					release: async (id: string) => {
						released.push(id);
						return true;
					},
				} as never,
			}),
			registry: agents,
			irc: new IrcBus(agents),
			focusAgent,
			openTranscript,
		});
		const viewer = mountTranscriptViewer({ agentId: "Advisor", registry: agents });
		try {
			hub.press("enter");
			expect(focusAgent).not.toHaveBeenCalled();
			// The hub opens the advisor's transcript at its tail: no entry to deep-link.
			expect(openTranscript).toHaveBeenCalledWith("Advisor", undefined);
			expect(viewer.text(80)).toContain("ADVISOR_TAIL");
			viewer.handleInput("NO_ADVISOR_DRAFT");
			viewer.press("enter");
			expect(viewer.text(80)).not.toContain("NO_ADVISOR_DRAFT");
			expect(ensured).toEqual([]);

			await fs.appendFile(
				sessionFile,
				`${JSON.stringify({
					type: "message",
					id: "next",
					parentId: "tail",
					timestamp: "2026-07-30T01:13:38.835Z",
					message: { role: "user", content: "ADVISOR_APPENDED", timestamp: 2 },
				})}\n`,
			);
			vi.advanceTimersByTime(1_000);
			expect(viewer.text(80)).toContain("ADVISOR_APPENDED");

			hub.press("r");
			expect(ensured).toEqual([]);
			hub.press("x");
			expect(released).toEqual([]);

			hub.press("enter");
			expect(focusAgent).not.toHaveBeenCalled();
			expect(openTranscript).toHaveBeenCalledTimes(2);
		} finally {
			viewer.dispose();
			hub.dispose();
			vi.useRealTimers();
		}
	});

	it("keeps workspace-readOnly native scouts resumable and terminable", async () => {
		using temp = TempDir.createSync("@omp-hub-readonly-scout-");
		const sessionFile = path.join(temp.path(), "scout.jsonl");
		await Bun.write(sessionFile, `${childJsonl("scout")}\n`);
		const agents = new AgentRegistry();
		const aborts: unknown[] = [];
		const session = {
			isStreaming: true,
			subscribe: () => () => {},
			abort: async (reason?: unknown) => {
				aborts.push(reason);
			},
		} as unknown as AgentSession;
		agents.register({
			id: "Scout",
			displayName: "Scout",
			kind: "sub",
			parentId: "Main",
			session,
			sessionFile: null,
			status: "running",
			history: { readOnly: true },
		});
		const focused = Promise.withResolvers<void>();
		const focusAgent = vi.fn(async () => focused.resolve());
		const openTranscript = vi.fn();
		const ensured: string[] = [];
		const released: Array<{ id: string; tombstone: boolean }> = [];
		const running = mountAgentHub({
			...createAgentHubRuntime({
				settings: Settings.isolated(),
				registry: agents,
				lifecycle: {
					ensureLive: async (id: string) => {
						ensured.push(id);
						return session;
					},
					release: async (id: string, _ref?: unknown, options?: { tombstone?: boolean }) => {
						released.push({ id, tombstone: options?.tombstone === true });
						return true;
					},
				} as never,
			}),
			registry: agents,
			irc: new IrcBus(agents),
			focusAgent,
			openTranscript,
		});
		try {
			running.press("enter");
			await focused.promise;
			expect(focusAgent).toHaveBeenCalledWith("Scout");
			expect(openTranscript).not.toHaveBeenCalled();
			expect(ensured).toEqual([]);

			running.press("r");
			expect(ensured).toEqual([]);

			running.press("x");
			for (let i = 0; i < 10; i++) {
				if (released.length > 0) break;
				await Promise.resolve();
			}
			expect(aborts).toHaveLength(1);
			expect(released).toEqual([{ id: "Scout", tombstone: true }]);
		} finally {
			running.dispose();
		}

		const parkedAgents = new AgentRegistry();
		parkedAgents.register({
			id: "ParkedScout",
			displayName: "ParkedScout",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "parked",
			history: { readOnly: true },
		});
		const parkedEnsured: string[] = [];
		const parked = mountAgentHub({
			...createAgentHubRuntime({
				settings: Settings.isolated(),
				registry: parkedAgents,
				lifecycle: {
					ensureLive: async (id: string) => {
						parkedEnsured.push(id);
						return {} as AgentSession;
					},
					release: async () => true,
				} as never,
			}),
			registry: parkedAgents,
			irc: new IrcBus(parkedAgents),
			focusAgent: async () => {},
		});
		try {
			parked.press("r");
			expect(parkedEnsured).toEqual(["ParkedScout"]);
		} finally {
			parked.dispose();
		}
	});

	it("resume and cancel keys follow owned capabilities", async () => {
		const agents = new AgentRegistry();
		const directCancel = vi.fn(async () => {
			throw new Error("direct external cancel");
		});
		agents.register({
			id: "sub_remote",
			displayName: "Remote worker",
			kind: "external",
			parentId: "Main",
			session: null,
			status: "running",
			execution: { backend: "supervisor", jobId: "sub_remote", connection: "connected" },
			external: externalControls({
				readTranscript: async () => ({ text: "", newSize: 0 }),
				cancel: directCancel,
			}),
		});
		const resume = vi.fn(async () => {
			agents.register({
				id: "sub_next",
				displayName: "Next",
				kind: "external",
				parentId: "Main",
				session: null,
				status: "running",
				execution: { backend: "supervisor", jobId: "sub_next" },
				external: externalControls({
					readTranscript: async () => ({ text: "", newSize: 0 }),
					cancel: async () => {},
				}),
			});
			return "sub_next";
		});
		const cancel = vi.fn(async () => {
			throw new Error("remote cancellation rejected");
		});
		let resumeAvailable = false;
		let cancelAvailable = false;
		const focusAgent = vi.fn(async (_id: string) => {});
		const supervisorOwned: OwnedSupervisorJobs = {
			capabilities: () => ({
				steer: { available: true as const },
				followUp: { available: false as const, reason: "follow-up is closed" },
				interrupt: { available: false as const, reason: "interrupt is closed" },
				cancel: cancelAvailable
					? { available: true as const }
					: { available: false as const, reason: "cancel is closed" },
				resume: resumeAvailable
					? { available: true as const }
					: { available: false as const, reason: "resume is closed" },
				images: { available: false as const, reason: "images are closed" },
			}),
			prompt: async () => {},
			cancel,
			resume,
		};
		const hub = mountAgentHub({
			...createAgentHubRuntime({ registry: agents }),
			supervisorOwned,
			focusAgent,
		});
		try {
			hub.press("r");
			await Promise.resolve();
			expect(resume).not.toHaveBeenCalled();
			expect(focusAgent).not.toHaveBeenCalled();

			resumeAvailable = true;
			const resumed = Promise.withResolvers<void>();
			focusAgent.mockImplementation(async (id: string) => {
				if (id === "sub_next") resumed.resolve();
			});
			hub.press("r");
			await resumed.promise;
			expect(resume).toHaveBeenCalledWith("sub_remote");
			expect(focusAgent).toHaveBeenCalledWith("sub_next");

			hub.press("x");
			await Promise.resolve();
			expect(cancel).not.toHaveBeenCalled();
			expect(directCancel).not.toHaveBeenCalled();

			cancelAvailable = true;
			hub.press("x");
			for (let i = 0; i < 10; i++) {
				if (hub.text(160).includes("remote cancellation rejected")) break;
				await Promise.resolve();
			}
			expect(cancel).toHaveBeenCalledWith("sub_remote");
			expect(directCancel).not.toHaveBeenCalled();
			expect(hub.text(160)).toContain("remote cancellation rejected");
		} finally {
			hub.dispose();
		}
	});

	it("keeps a rejected draft editable after the owned job ends, without permitting another send", async () => {
		const agents = new AgentRegistry();
		const ref = agents.register({
			id: "sub_draft",
			displayName: "Draft worker",
			kind: "external",
			parentId: "Main",
			session: null,
			status: "running",
			execution: { backend: "supervisor", jobId: "sub_draft", connection: "connected" },
			external: externalControls({
				readTranscript: async () => ({ text: "", newSize: 0 }),
				cancel: async () => {
					ref.status = "aborted";
				},
			}),
		});
		const prompt = vi.fn(async () => {
			throw new Error("RPC unavailable");
		});
		const onClose = vi.fn();
		const supervisorOwned: OwnedSupervisorJobs = {
			capabilities: () => ({
				steer:
					ref.status === "running"
						? { available: true as const }
						: { available: false as const, reason: "Supervisor prompting is unavailable" },
				followUp: { available: false as const, reason: "Follow-up is not supported for this worker" },
				interrupt: { available: false as const, reason: "Interrupt is not supported for this worker" },
				cancel:
					ref.status === "running"
						? { available: true as const }
						: { available: false as const, reason: "The worker is not running" },
				resume: { available: false as const, reason: "Resume is not available" },
				images: { available: false as const, reason: "Images are not supported" },
			}),
			prompt,
			cancel: async () => {
				ref.status = "aborted";
			},
			resume: async () => ref.id,
		};
		const viewer = mountTranscriptViewer({ agentId: ref.id, registry: agents, supervisorOwned, onClose });
		try {
			viewer.handleInput("Keep this draft");
			viewer.press("enter");
			for (let i = 0; i < 20 && !viewer.text(160).includes("RPC unavailable"); i++) await Promise.resolve();
			expect(viewer.text(160)).toContain("RPC unavailable");
			await ref.external!.cancel();
			expect(viewer.text(160)).toContain("Keep this draft");
			viewer.handleInput(" with edits");
			viewer.press("enter");
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(viewer.text(160)).toContain("Keep this draft with edits");
			viewer.press("backspace");
			expect(viewer.text(160)).toContain("Keep this draft with edit");
			expect(viewer.text(160)).not.toContain("Keep this draft with edits");
			viewer.press("escape");
			expect(onClose).not.toHaveBeenCalled();
			expect(viewer.text(160)).not.toContain("Keep this draft");
			viewer.handleInput("No new terminal draft");
			viewer.press("enter");
			expect(viewer.text(160)).not.toContain("No new terminal draft");
			expect(prompt).toHaveBeenCalledTimes(1);
			viewer.press("escape");
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			viewer.dispose();
		}
	});

	it("lists persisted subagent session files and their nested lineage after restart", async () => {
		using tempDir = TempDir.createSync("omp-agent-hub-persisted-");
		const { hub, agents } = await persistedHub(tempDir.path(), {
			"Worker.jsonl": childJsonl("worker"),
			"Worker/Child.jsonl": childJsonl("child"),
		});

		expect(renderedRosterEntry(hub, "Worker")).toContain("○ Worker");
		expect(agents.get("Worker")).toMatchObject({
			sessionFile: path.join(tempDir.path(), "main", "Worker.jsonl"),
			parentId: "Main",
		});
		expect(agents.get("Child")?.parentId).toBe("Worker");
		// By parent (tree) is the default roster view.
		expect(renderedRosterEntry(hub, "Child")).toContain("└── ○ Child");
		hub.dispose();
	});

	it("ranks restored subagents by recency rather than readdir order", async () => {
		using tempDir = TempDir.createSync("omp-agent-hub-persisted-order-");
		// Alphabetical readdir order (Aaa, Bbb, Ccc) is the reverse of recency.
		const ids = ["Aaa", "Bbb", "Ccc"];
		const { hub } = await persistedHub(
			tempDir.path(),
			Object.fromEntries(ids.map(id => [`${id}.jsonl`, childJsonl(id)])),
			Object.fromEntries(ids.map((id, hour) => [`${id}.jsonl`, new Date(Date.UTC(2026, 6, 30, hour + 1))])),
		);

		expect(rosterCells(hub).map(rosterId).filter(Boolean)).toEqual(["Ccc", "Bbb", "Aaa"]);
		hub.dispose();
	});

	it("stops persisted discovery when the Hub is disposed", async () => {
		using tempDir = TempDir.createSync("omp-agent-hub-disposed-scan-");
		const sessionFile = path.join(tempDir.path(), "main.jsonl");
		await Bun.write(sessionFile, "");
		await Bun.write(path.join(tempDir.path(), "main", "Worker.jsonl"), "");
		const agents = new AgentRegistry();
		const hub = mount(agents, { sessionFile });

		hub.dispose();
		await hub.handle.persistedReady;

		expect(agents.get("Worker")).toBeUndefined();
	});

	it("restores saved task metadata, timestamps, model role, usage, spend, and tool totals", async () => {
		using tempDir = TempDir.createSync("omp-agent-hub-persisted-metadata-");
		const lastActivity = new Date("2026-07-30T01:15:00.000Z");
		const task =
			"Complete the assignment below, thoroughly:\n\n# Target\nInspect dependency boundaries and report unsafe coupling.\n\n# Change\nRead the implementation.";
		const toolCall = (name: string, args: Record<string, string>) => ({
			type: "toolCall",
			id: `${name}-call`,
			name,
			arguments: args,
		});
		const scout = childJsonl(
			"scout-session",
			[
				// Historical concrete overrides did not persist a model-role field.
				{ type: "model_change", model: "openai-codex/gpt-5.6-luna" },
				{
					type: "session_init",
					systemPrompt: `base prompt\n\nROLE\n====\n${getBundledAgent("scout")?.systemPrompt}`,
					task: "Inspect persisted telemetry.",
					tools: ["read", "grep"],
				},
				{
					type: "message",
					timestamp: lastActivity.toISOString(),
					message: {
						role: "assistant",
						timestamp: lastActivity.getTime(),
						content: [toolCall("read", { path: "src/a.ts" }), toolCall("grep", { pattern: "needle" })],
						usage: {
							input: 100,
							output: 25,
							cacheRead: 200,
							cacheWrite: 10,
							totalTokens: 335,
							cost: { input: 0.01, output: 0.1, cacheRead: 0.01, cacheWrite: 0.003, total: 0.123 },
						},
					},
				},
			],
			"2026-07-30T01:13:30.000Z",
		);
		const { hub, agents } = await persistedHub(
			tempDir.path(),
			{
				"Worker.jsonl": childJsonl("worker-session", [
					{ type: "session_init", systemPrompt: "system", task, tools: ["read"] },
				]),
				"Scout.jsonl": scout,
			},
			{ "Worker.jsonl": lastActivity, "Scout.jsonl": lastActivity },
		);

		expect(agents.get("Worker")).toMatchObject({
			activity: "Inspect dependency boundaries and report unsafe coupling.",
			createdAt: Date.parse(CREATED_AT),
			lastActivity: lastActivity.getTime(),
			status: "parked",
		});
		const workerEntry = renderedRosterEntry(hub, "Worker");
		expect(workerEntry).toContain("Inspect dependency boundaries and report unsafe coupling.");
		expect(workerEntry.replace(/\s+/g, " ")).toContain("usage ·");
		expect(workerEntry).not.toContain("$0.000");
		const scoutEntry = renderedRosterEntry(hub, "Scout").replace(/\s+/g, " ");
		for (const part of ["SMOL", "$0.123", "1m30s", "1 req", "2 tools", "135 tok"]) expect(scoutEntry).toContain(part);
		expect(hub.text()).toContain("Read-only · 0 LoC");
		hub.dispose();
	});

	it("yields to a macrotask at the configured streaming threshold", async () => {
		vi.useFakeTimers();
		using tempDir = TempDir.createSync("omp-agent-hub-responsive-");
		const sessionFile = path.join(tempDir.path(), "session.jsonl");
		const entry = JSON.stringify({
			type: "message",
			id: "entry",
			parentId: null,
			timestamp: "2026-07-30T01:13:30.000Z",
			message: { role: "user", content: [{ type: "text", text: "small" }] },
		});
		await Bun.write(sessionFile, `${entry}\n`.repeat(3));
		const thresholdVisited = Promise.withResolvers<void>();
		let complete = false;
		let yieldedBeforeComplete = false;
		let visited = 0;
		const visit = visitEntriesFromFileStream(
			sessionFile,
			() => {
				if (++visited !== 2) return;
				setTimeout(() => {
					if (!complete) yieldedBeforeComplete = true;
				}, 0);
				thresholdVisited.resolve();
			},
			{ yieldEveryBytes: 0, yieldEveryEntries: 2 },
		).finally(() => {
			complete = true;
		});
		try {
			await thresholdVisited.promise;
			vi.runOnlyPendingTimers();
			await visit;
			expect(visited).toBe(3);
			expect(yieldedBeforeComplete).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not generically revive active or tombstoned Vibe children copied by a post-exit fork", async () => {
		using tempDir = TempDir.createSync("omp-agent-hub-vibe-fork-");
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendModeChange("vibe");
		const lifecycle = { version: 1, ownerId: "Main", parentSessionId: manager.getSessionId() };
		for (const id of ["ActiveVibe", "KilledVibe"]) {
			manager.appendCustomEntry("vibe-session-lifecycle", {
				...lifecycle,
				action: "spawn",
				id,
				cli: "fast",
				agent: "sonic",
				childSessionFile: `${id}.jsonl`,
				createdAt: Date.now(),
			});
		}
		manager.appendCustomEntry("vibe-session-lifecycle", {
			...lifecycle,
			action: "tombstone",
			id: "KilledVibe",
			reason: "mode-exit",
		});
		manager.appendModeChange("none");
		await manager.ensureOnDisk();
		await manager.flush();
		const sourceArtifacts = manager.getSessionFile()!.slice(0, -6);
		await fs.mkdir(sourceArtifacts, { recursive: true });
		for (const id of ["ActiveVibe", "KilledVibe"])
			await fs.writeFile(path.join(sourceArtifacts, `${id}.jsonl`), "persisted child");
		await fs.writeFile(path.join(sourceArtifacts, "OrdinaryTask.jsonl"), childJsonl("OrdinaryTask"));
		const fork = (await manager.fork())!;
		await fs.cp(sourceArtifacts, fork.newSessionFile.slice(0, -6), { recursive: true });
		await manager.close();

		const agents = new AgentRegistry();
		const hub = mount(agents, { sessionFile: fork.newSessionFile });
		await hub.handle.persistedReady;

		expect(agents.get("ActiveVibe")).toBeUndefined();
		expect(agents.get("KilledVibe")).toBeUndefined();
		expect(agents.get("OrdinaryTask")?.status).toBe("parked");
		hub.dispose();
	});
});

describe("Agent hub data refresh coalescing", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.useRealTimers();
		vi.restoreAllMocks();
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function mounted(agents: AgentRegistry, props: Partial<HubProps<AgentRecordLike>> = {}): MountedHub {
		const hub = mount(agents, props);
		cleanups.push(() => hub.dispose());
		return hub;
	}

	it("coalesces a synchronous registry burst into one refresh of the rows", async () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		const observers = new SessionObserverRegistry();
		const hub = mounted(agents, { observers });
		await hub.handle.persistedReady;
		// Each refresh reads the observers' sessions once, and nothing else does. Registry reads do not count
		// refreshes: the first paint after registrations also reads the records once, to hand out name colours.
		const refreshes = vi.spyOn(observers, "getSessions");

		for (const id of ["BurstA", "BurstB", "BurstC"]) agents.register(subAgent(id));
		expect(hub.text()).not.toContain("BurstA");
		vi.advanceTimersByTime(99);
		expect(refreshes).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		const burstRefreshes = refreshes.mock.calls.length;
		expect(burstRefreshes).toBeGreaterThan(0);
		// Three registrations cost what one does: a single refresh.
		agents.register(subAgent("Single"));
		vi.advanceTimersByTime(100);
		expect(refreshes.mock.calls.length).toBe(burstRefreshes * 2);
		for (const id of ["BurstA", "BurstB", "BurstC"]) expect(hub.text()).toContain(id);
	});

	it("refreshes direct-session fallback stats on the age cadence, not paints or heartbeats", async () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		let inputTokens = 100;
		let assistantMessages = 1;
		const getSessionStats = vi.fn(() => ({
			sessionId: "sdk-agent",
			userMessages: 1,
			assistantMessages,
			toolCalls: 2,
			toolResults: 2,
			totalMessages: 6,
			tokens: {
				input: inputTokens,
				output: 50,
				reasoning: 0,
				cacheRead: 20,
				cacheWrite: 0,
				total: inputTokens + 70,
			},
			premiumRequests: 0,
			cost: 0.1,
		}));
		agents.register(
			subAgent("SdkAgent", {
				displayName: "SDK agent",
				session: { getSessionStats, subscribe: () => () => {} } as unknown as AgentSession,
			}),
		);
		const hub = mounted(agents);
		await hub.handle.persistedReady;
		for (let i = 0; i < 4; i++) hub.lines();
		expect(getSessionStats).toHaveBeenCalledTimes(1);
		expect(hub.text()).toContain("150 tok");

		inputTokens = 400;
		assistantMessages = 2;
		agents.setActivity("SdkAgent", "heartbeat");
		vi.advanceTimersByTime(4_999);
		expect(getSessionStats).toHaveBeenCalledTimes(1);
		expect(hub.text()).toContain("150 tok");
		vi.advanceTimersByTime(1);
		expect(getSessionStats).toHaveBeenCalledTimes(2);
		for (const part of ["450 tok", "2 req", "1/1", "measured"]) expect(hub.text()).toContain(part);
		expect(getSessionStats).toHaveBeenCalledTimes(2);
	});

	it("counts shared fallback session usage once across parent and descendant rows", () => {
		const agents = new AgentRegistry();
		const getSessionStats = vi.fn(() => ({
			tokens: { input: 100, output: 40, cacheRead: 10, cacheWrite: 10, total: 160 },
			assistantMessages: 1,
			toolCalls: 2,
			cost: 0.1,
			contextUsage: undefined,
		}));
		const session = { getSessionStats } as unknown as AgentSession;
		agents.register(subAgent("Parent", { parentId: undefined, session, status: "idle" }));
		agents.register(subAgent("Child", { parentId: "Parent", session, status: "idle" }));

		const rendered = mounted(agents).text();

		for (const part of ["150 tok", "1/2", "measured"]) expect(rendered).toContain(part);
		expect(getSessionStats).toHaveBeenCalledTimes(1);
	});

	async function billingModel() {
		const authStorage = await AuthStorage.create(":memory:");
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0)!;
		/** Live session over a manager seeded with a user turn and a billed assistant turn. */
		const liveSession = (manager: SessionManager, firstCost: number) => {
			manager.appendMessage({ role: "user", content: "task", timestamp: 1 });
			const assistantId = manager.appendMessage(assistantTurn(model, firstCost, 2));
			const session = new AgentSession({
				agent: new Agent({
					initialState: {
						model,
						systemPrompt: ["Test"],
						tools: [],
						messages: manager.buildSessionContext().messages,
					},
				}),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
			});
			cleanups.push(() => session.dispose());
			return { session, assistantId };
		};
		const probeUsage = (manager: SessionManager, parentId: string | null) =>
			manager.appendModelUsage(
				{
					purpose: "task-completion-probe",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: billedUsage(0.05),
					stopReason: "stop",
				},
				{ sessionId: manager.getSessionId(), parentId },
			);
		return { model, liveSession, probeUsage };
	}

	function metricsAggregator<T extends AgentRecordLike>(rows: readonly T[]) {
		const sessionMetrics = new WeakMap<object, { metrics: AgentMetrics | undefined }>();
		const aggregate = (refreshFallback: boolean) =>
			aggregateMetrics({
				rows,
				observedById: new Map(),
				metricsFor: (row, observed) => hubRowMetrics(row, observed, sessionMetrics),
				fallbackStatsSession: hubFallbackStatsSession,
				sessionMetrics,
				refreshFallback,
			}).metrics;
		return { aggregate, sessionMetrics };
	}

	it("keeps cumulative direct billing through compaction without charging nested task results twice", async () => {
		const { model, liveSession, probeUsage } = await billingModel();
		const parentManager = SessionManager.inMemory();
		const parent = liveSession(parentManager, 0.6).session;
		const child = liveSession(SessionManager.inMemory(), 0.2).session;
		const agents = new AgentRegistry();
		const { aggregate } = metricsAggregator([
			agents.register(
				subAgent("UsageParent", {
					session: parent,
				}),
			),
			agents.register(
				subAgent("UsageParent/UsageChild", {
					parentId: "UsageParent",
					session: child,
				}),
			),
		]);
		expect(aggregate(true).cost).toBeCloseTo(0.8);

		parentManager.appendMessage({
			...assistantTurn(model, 0, 3),
			content: [{ type: "toolCall", id: "nested-task", name: "task", arguments: {} }],
			stopReason: "toolUse",
		});
		parentManager.appendMessage({
			role: "toolResult",
			toolCallId: "nested-task",
			toolName: "task",
			content: [{ type: "text", text: "child result" }],
			details: { usage: billedUsage(99) },
			isError: false,
			timestamp: 4,
		});
		const finalAssistantEntryId = parentManager.appendMessage(assistantTurn(model, 0.4, 5));
		probeUsage(parentManager, parentManager.getLeafId());
		parentManager.appendCompaction("Work before the retained turn", undefined, finalAssistantEntryId, 100, {
			tokensAfter: 15,
		});
		parent.agent.replaceMessages(parentManager.buildSessionContext().messages);

		expect(parentManager.getUsageStatistics().cost).toBeCloseTo(100.05);
		expect(parentManager.getUsageStatistics().subagentCost).toBeCloseTo(99);
		expect(aggregate(true).cost).toBeCloseTo(1.25);
	});

	it("captures the final assistant charge before parking without replacing history metrics", async () => {
		const { model, liveSession } = await billingModel();
		const manager = SessionManager.inMemory();
		const { session } = liveSession(manager, 0.6);
		const registry = new AgentRegistry();
		const history = { tokens: 52, requests: 4, tools: 2, cost: 0.6, durationMs: 1200, durationKind: "span" as const };
		const ref = registry.register(
			subAgent("ParkingWorker", {
				session,
				status: "idle",
				history: { metrics: history },
			}),
		);
		const { aggregate, sessionMetrics } = metricsAggregator([ref]);
		expect(aggregate(true).cost).toBeCloseTo(0.6);

		manager.appendMessage(assistantTurn(model, 0.4, 3));
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		const lifecycle = new AgentLifecycleManager(registry);
		cleanups.push(() => lifecycle.dispose());
		lifecycle.adopt(ref.id, { idleTtlMs: 0 }, ref);
		// No Hub aggregation occurs between the final .40 assistant message and
		// detach; parking itself must snapshot the authoritative cumulative 1.00.
		await lifecycle.park(ref.id);

		expect(ref.session).toBeNull();
		expect(ref.history?.directCost).toBeCloseTo(1);
		expect(hubRowMetrics(ref, undefined, sessionMetrics)).toMatchObject({ ...history, cost: 1 });
		expect(aggregate(false)).toMatchObject({ tokens: 52, requests: 4, tools: 2, cost: 1 });
	});

	it("refreshes live cost for a late off-branch model_usage entry without a message change", async () => {
		const { liveSession, probeUsage } = await billingModel();
		const manager = SessionManager.inMemory();
		const { session, assistantId } = liveSession(manager, 0.6);
		const activeLeaf = manager.appendMessage({ role: "user", content: "successor turn", timestamp: 3 });
		const registry = new AgentRegistry();
		const { aggregate } = metricsAggregator([registry.register(subAgent("LateProbe", { session }))]);
		expect(aggregate(false).cost).toBeCloseTo(0.6);

		probeUsage(manager, assistantId);

		expect(manager.getLeafId()).toBe(activeLeaf);
		expect(manager.getBranch().some(entry => entry.type === "model_usage")).toBe(false);
		expect(manager.getUsageStatistics().cost).toBeCloseTo(0.65);
		expect(aggregate(false).cost).toBeCloseTo(0.65);
	});
});
