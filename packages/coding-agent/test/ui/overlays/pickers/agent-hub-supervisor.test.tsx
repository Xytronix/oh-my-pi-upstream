/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Agent Hub parity for Supervisor jobs and other external executions: the roster's
 * default by-parent projection, actual run timing (live clocks vs frozen spans),
 * draining state, readable identity beside the stable id, and narrow terminal rows.
 */
import { expect, test } from "bun:test";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { AgentRecordLike } from "../../../../src/registry/agent-hub-types";
import { AgentHub, type AgentHubProps } from "../../../../src/ui/overlays/pickers/agent-hub";
import { mountAgentHub } from "../../../helpers/agent-hub";
import { nativeShell } from "../../../helpers/native-shell";

function agent(id: string, lastActivity: number, extra: Partial<AgentRecordLike> = {}): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity,
		...extra,
	};
}

interface Fixture {
	readonly props: AgentHubProps;
	/** Fire the registry's change listeners and wait out the hub's coalescing delay. */
	notify(): Promise<void>;
}

function fixture(agents: AgentRecordLike[], now: () => number): Fixture {
	const listeners = new Set<() => void>();
	return {
		props: {
			registry: {
				list: () => agents,
				get: id => agents.find(ref => ref.id === id),
				onChange: fn => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
			},
			observers: { getSessions: () => [], getSession: () => undefined, onChange: () => () => {} },
			activity: { setLive() {}, sync: async () => {}, query: () => [], recent: () => [] },
			irc: { unreadCount: () => 0 },
			lifecycle: () => {
				throw new Error("lifecycle is not used by these views");
			},
			loadPersisted: async () => {},
			hubKeys: [],
			rows: () => 30,
			onDone: () => {},
			now,
		},
		async notify() {
			for (const fn of listeners) fn();
			await Bun.sleep(150);
		},
	};
}

test("the picker starts By parent and the view action and t key toggle Flat without losing selection", async () => {
	await using ui = await nativeShell();
	const { props } = fixture(
		[agent("Lead", 3_000), agent("Worker", 2_000, { parentId: "Lead" }), agent("Solo", 2_500)],
		() => 10_000,
	);
	ui.shell.overlays.show(() => <AgentHub {...props} />);
	const shown = (): TspPickerProps => ui.node("picker").p as TspPickerProps;
	const picker = ui.node("picker");
	const tree = shown();
	expect(tree.layout).toBe("tree");
	expect(tree.actions?.find(action => action.id === "view")?.on).toBe(true);
	expect(tree.items?.map(item => [item.id, item.depth])).toEqual([
		["Lead", 0],
		["Worker", 1],
		["Solo", 0],
	]);

	ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: "Worker" });
	expect(shown().selected).toBe("Worker");
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "view" });
	const flat = shown();
	expect(flat.layout).toBe("rows");
	expect(flat.actions?.find(action => action.id === "view")?.on).toBe(false);
	expect(flat.items?.map(item => item.id)).toEqual(["Lead", "Solo", "Worker"]);
	expect(flat.selected).toBe("Worker");

	ui.type("t");
	const restored = shown();
	expect(restored.layout).toBe("tree");
	expect(restored.items?.map(item => [item.id, item.depth])).toEqual(tree.items?.map(item => [item.id, item.depth]));
	expect(restored.selected).toBe("Worker");
});

test("a follow-up run starts its own clock before its first progress frame", async () => {
	await using ui = await nativeShell();
	let clock = 1_000_000;
	const worker = agent("Worker", 1_000_000, {
		status: "idle",
		lifecycle: { startedAt: 940_000, terminalAt: 1_000_000 },
	});
	const { props, notify } = fixture([worker, agent("Idle", 900_000)], () => clock);
	ui.shell.overlays.show(() => <AgentHub {...props} />);
	const time = () => (ui.node("picker").p as TspPickerProps).items?.find(item => item.id === "Worker")?.facts?.time;
	// Parked for an hour, then revived before any new progress frame arrives.
	clock = 4_600_000;
	worker.status = "running";
	worker.session = {
		isStreaming: true,
		model: undefined,
		thinkingLevel: undefined,
		getSessionStats: () => ({
			tokens: { input: 0, output: 0, cacheWrite: 0 },
			assistantMessages: 0,
			toolCalls: 0,
			cost: 0,
		}),
		abort: async () => {},
	};
	worker.lifecycle = { startedAt: 4_600_000 };
	await notify();
	expect(time()).toBe(0);
	clock = 4_645_000;
	await notify();
	expect(time()).toBe(45_000);
});

test("a Supervisor job the backend finished reads as draining with a frozen span, keyed by its job id", async () => {
	await using ui = await nativeShell();
	const startedAt = 1_000_000;
	let clock = startedAt + 300_000;
	const job = agent("sub_20261017_a1", startedAt, {
		kind: "external",
		status: "running",
		execution: {
			backend: "supervisor",
			jobId: "sub_20261017_a1",
			name: "Builder",
			sessionTitle: "Fix flaky login test",
			status: "done",
			startedAt,
			endedAt: startedAt + 180_000,
		},
	});
	const webhook = agent("grok-research", 0, { kind: "external", peer: { name: "Research", route: "grok-webhook" } });
	const { props, notify } = fixture([job, webhook], () => clock);
	ui.shell.overlays.show(() => <AgentHub {...props} />);
	const shown = (): TspPickerProps => ui.node("picker").p as TspPickerProps;
	const item = () => shown().items?.find(row => row.id === "sub_20261017_a1");
	const label = JSON.stringify(item()?.label);
	expect(label).toContain("Builder");
	expect(label).toContain("sub_20261017_a1");
	expect(item()?.detail).toContain("Fix flaky login test");
	expect(item()?.dot).not.toBe("pending");
	expect(item()?.badges?.map(badge => badge.text)).toContain("done · draining");
	// Settled time is frozen text, never a clock that keeps advancing.
	expect(item()?.facts?.time).toBe("3m");
	clock = startedAt + 900_000;
	await notify();
	expect(item()?.facts?.time).toBe("3m");

	const endpoint = shown().items?.find(row => row.id === "grok-research");
	expect(endpoint?.badges?.map(badge => badge.text)).toEqual(expect.arrayContaining(["configured", "grok-webhook"]));
	expect(endpoint?.dot).not.toBe("pending");
	expect(endpoint?.facts?.time).toBeUndefined();
});

test("a draining job is not counted running, keeps no current tool, and narrow rows keep state, route and identity", () => {
	const startedAt = 1_000_000;
	const jobId = "sub_20261017_vav_7647f11c";
	const nativeId = "AuthLoaderWithAnUnusuallyLongStableIdentifierForNarrowRows";
	const job = agent(jobId, startedAt + 200_000, {
		kind: "external",
		status: "running",
		activity: "bash",
		execution: {
			backend: "supervisor",
			jobId,
			name: "Builder",
			status: "done",
			startedAt,
			endedAt: startedAt + 141_000,
		},
	});
	const native = agent(nativeId, startedAt + 100_000, { displayName: "scout", status: "running" });
	const { props } = fixture([job, native], () => startedAt + 300_000);
	const hub = mountAgentHub(props, { columns: 140 });
	try {
		const wide = Bun.stripANSI(hub.render(140).join("\n"));
		expect(wide).toContain("1 running");
		expect(wide).not.toContain("2 running");
		// The job ranks first (newest activity), so it is the inspected row.
		expect(wide).toContain("Last");
		expect(wide).not.toMatch(/\bCurrent\b/);

		for (const width of [60, 40]) {
			const lines = Bun.stripANSI(hub.render(width).join("\n")).split("\n");
			for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
			expect(lines.some(line => line.includes("Builder") && line.includes("done · draining"))).toBe(true);
			expect(lines.some(line => line.includes("scout") && line.includes("running"))).toBe(true);
			hub.press("tab");
			const detailLines = Bun.stripANSI(hub.render(width).join("\n")).split("\n");
			expect(detailLines.join("\n")).toContain(jobId);
			for (const line of detailLines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
			hub.press("tab");
		}
		expect(
			Bun.stripANSI(hub.render(60).join("\n"))
				.split("\n")
				.some(line => line.includes("Builder") && line.includes("supervisor")),
		).toBe(true);
	} finally {
		hub.dispose();
	}
});

test("a generated task label reads as plain separated words in roster rows and the inspector", () => {
	const { props } = fixture(
		[agent("Worker", 1_000, { status: "running", activity: "\x1b[31mRotation\x1b[0m audit\twith\x07bell" })],
		() => 10_000,
	);
	const hub = mountAgentHub(props, { columns: 140 });
	try {
		const raw = hub.render(140).join("\n");
		expect(raw).not.toContain("\x1b[31mRotation");
		expect(raw).not.toContain("\x07");
		expect(Bun.stripANSI(raw)).toContain("Rotation audit with bell");
	} finally {
		hub.dispose();
	}
});

test("roster active agent time advances with a quiet live run and keeps a draining run frozen", () => {
	const startedAt = 1_000_000;
	let clock = startedAt + 120_000;
	const metrics = {
		tokens: 10,
		requests: 1,
		tools: 0,
		cost: 0.01,
		durationMs: 1_000,
		durationKind: "active" as const,
	};
	const live = agent("sub_live", startedAt, {
		kind: "external",
		status: "running",
		history: { metrics },
		execution: { backend: "supervisor", jobId: "sub_live", name: "Builder", status: "running", startedAt },
	});
	const draining = agent("sub_done", startedAt, {
		kind: "external",
		status: "running",
		history: { metrics },
		execution: {
			backend: "supervisor",
			jobId: "sub_done",
			name: "Reviewer",
			status: "done",
			startedAt,
			endedAt: startedAt + 60_000,
		},
	});
	const { props } = fixture([live, draining], () => clock);
	const hub = mountAgentHub(props, { columns: 160 });
	const summary = () =>
		Bun.stripANSI(hub.render(160).join("\n"))
			.split("\n")
			.find(line => line.includes("agent time"));
	try {
		// Only the live run's current elapsed counts as active time; the draining span is not active.
		expect(summary()).toMatch(/\b2m\S* active agent time/);
		// No progress frame or registry change arrives during a quiet call; a repaint still advances the total.
		clock = startedAt + 300_000;
		hub.press("down");
		expect(summary()).toMatch(/\b5m\S* active agent time/);
	} finally {
		hub.dispose();
	}
});
