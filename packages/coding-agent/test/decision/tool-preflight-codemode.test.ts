import { describe, expect, it, spyOn } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { Settings } from "../../src/config/settings";
import { createMCPToolName } from "../../src/mcp/tool-bridge";
import {
	snapshotToolPreflight,
	prepareToolPreflight,
	finalizeToolPreflight,
	type ToolPreflightSource,
} from "../../src/decision/tool-preflight";
import { cfgDecisionToolsCodeModeServers } from "../../src/decision/settings";
import { cfgJudgmentPrivacyMode } from "../../src/judgment/settings";
import { cfgDecisionToolsDeadlineMs, cfgDecisionToolsMode } from "@oh-my-pi/pi-coding-agent/decision/settings";

function fixture(
	overrides: {
		legacy?: boolean;
		error?: boolean;
		fallback?: boolean;
		oversized?: boolean;
		listing?: string;
		cancelled?: AbortSignal;
		allowed?: boolean;
	} = {},
) {
	const calls: Array<{ name: string; args: unknown }> = [];
	const definitions = [
		{
			name: "listToolFiles",
			parameters: overrides.legacy
				? Type.Object({ server: Type.Optional(Type.String()) })
				: Type.Object({
						query: Type.Optional(Type.String()),
						limit: Type.Optional(Type.Integer()),
						server: Type.Optional(Type.String()),
					}),
		},
		{ name: "readToolFile", parameters: Type.Object({ fileNames: Type.Optional(Type.Array(Type.String())) }) },
		{ name: "executeToolCode", parameters: Type.Object({ code: Type.String() }) },
	];
	const tools = new Map<string, AgentTool>(
		definitions.map(def => {
			const tool: AgentTool = {
				name: createMCPToolName("bifrost", def.name),
				label: def.name,
				description: def.name,
				parameters: def.parameters,
				execute: async (_id, args) => {
					calls.push({ name: def.name, args });
					if (def.name === "executeToolCode") throw new Error("Execution is forbidden during preflight");
					const listing =
						overrides.listing ??
						(overrides.fallback
							? "# Discovery: unranked (ranking unavailable). Full authorized listing; use server to narrow.\nservers/Netdata/list_nodes.pyi"
							: "# Discovery: Jev ranked shortlist, not exhaustive. requested=jev-latest actual=jev-1.13.0 catalogue=" +
								"a".repeat(64) +
								"\nservers/Netdata/list_nodes.pyi  # relevance=0.950; tool=Netdata.list_nodes\nservers/Netdata/query_metrics.pyi  # relevance=0.900; tool=Netdata.query_metrics");
					const text =
						def.name === "listToolFiles"
							? listing
							: overrides.oversized
								? "x".repeat(200000)
								: "# Netdata.list_nodes tool\ndef list_nodes() -> dict: ...\n# Netdata.query_metrics tool\ndef query_metrics(node: str, chart: str) -> dict: ...";
					return { content: [{ type: "text", text }], details: {}, isError: overrides.error };
				},
			};
			return [tool.name, tool];
		}),
	);
	const settings = Settings.isolated({
		"decision.backend": "typesafe",
		"decision.tools.mode": "automatic",
		"decision.tools.codeModeServers": overrides.allowed === false ? [] : ["bifrost"],
	});
	cfgDecisionToolsCodeModeServers.set(settings, overrides.allowed === false ? [] : ["bifrost"]);
	const source: ToolPreflightSource = { enabledNames: [...tools.keys()], getTool: name => tools.get(name) };
	const snapshot = snapshotToolPreflight(source, settings);
	const entry = {
		settings,
		sessionId: "codemode-preflight-test",
		generation: 0,
		sequence: 1,
		agentKind: "main" as const,
		isAdvisorSession: false,
		depth: 0,
		signal: overrides.cancelled,
	};
	return { calls, tools, settings, source, snapshot, entry };
}
describe("opt-in underlying Code Mode contract discovery", () => {
	it("loads the selected underlying signatures through authorized discovery tools, never the execution tool", async () => {
		const f = fixture();
		const prepared = await prepareToolPreflight(
			f.snapshot,
			"Inspect CPU and memory on Controller",
			f.entry,
			() => true,
		);
		const loaded = finalizeToolPreflight(prepared, []);
		expect(f.calls.map(call => call.name)).toEqual(["listToolFiles", "readToolFile"]);
		expect(f.calls[0].args).toMatchObject({ query: "Inspect CPU and memory on Controller", limit: 8 });
		expect(f.calls[1].args).toMatchObject({
			fileNames: ["servers/Netdata/list_nodes.pyi", "servers/Netdata/query_metrics.pyi"],
		});
		expect(JSON.stringify(loaded.messages)).toContain("def query_metrics(node: str, chart: str)");
	});
	it("loads only canonical paths meeting the remote relevance policy", async () => {
		const f = fixture({
			listing:
				"# Discovery: Jev ranked shortlist, not exhaustive. requested=jev-latest actual=jev-1.13.0 catalogue=" +
				"c".repeat(64) +
				"\nservers/Netdata/list_nodes.pyi  # relevance=0.950; tool=Netdata.list_nodes" +
				"\nservers/Gamma/list_nodes.pyi  # relevance=0.430; tool=Gamma.list_nodes" +
				"\nservers/Apple/query_metrics.pyi  # relevance=NaN; tool=Apple.query_metrics",
		});
		const prepared = await prepareToolPreflight(
			f.snapshot,
			"Inspect CPU and memory on Controller",
			f.entry,
			() => true,
		);
		expect(f.calls.map(call => call.name)).toEqual(["listToolFiles", "readToolFile"]);
		expect(f.calls[1].args).toEqual({ fileNames: ["servers/Netdata/list_nodes.pyi"] });
		expect(prepared.selected).toEqual(["servers/Netdata/list_nodes.pyi"]);
		expect(prepared.remoteAccounting).toEqual({ known: 0, unknown: 1 });
	});
	it("keeps an empty ranked shortlist discoverable without loading stubs", async () => {
		const f = fixture({
			listing:
				"# Discovery: Jev ranked shortlist, not exhaustive. requested=jev-latest actual=jev-1.13.0 catalogue=" +
				"d".repeat(64) +
				"\n# Evaluated 0 of 4 authorized tools. Relevance is not permission; missing entries are not unavailable.",
		});
		const prepared = await prepareToolPreflight(
			f.snapshot,
			"Inspect CPU and memory on Controller",
			f.entry,
			() => true,
		);
		expect(f.calls.map(call => call.name)).toEqual(["listToolFiles"]);
		expect(prepared.selected).toEqual([]);
		expect(prepared.contracts).toEqual([]);
		expect(prepared.reason).toContain("empty_shortlist");
	});
	it("retains strict remote accounting provenance and real zero usage", async () => {
		const f = fixture({
			listing:
				"# Discovery: Jev ranked shortlist, not exhaustive. requested=jev-latest actual=jev-1.13.0 catalogue=" +
				"e".repeat(64) +
				'\n# Decision accounting: {"version":1,"provider":"typesafe","requestedModel":"jev-latest","actualModel":"jev-1.13.0","inputTokens":4,"outputTokens":0,"estimatedCostUsd":0}' +
				"\nservers/Netdata/list_nodes.pyi  # relevance=0.950; tool=Netdata.list_nodes",
		});
		const prepared = await prepareToolPreflight(
			f.snapshot,
			"Inspect CPU and memory on Controller",
			f.entry,
			() => true,
		);
		expect(prepared.remoteAccounting).toEqual({
			known: 1,
			unknown: 0,
			inputTokens: 4,
			outputTokens: 0,
			estimatedCostUsd: 0,
		});
	});
	it("makes no discovery calls without a trusted server opt-in", async () => {
		const f = fixture({ allowed: false });
		await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry, () => true);
		expect(f.calls).toEqual([]);
	});
	it("detects old connected schemas instead of sending unsupported query arguments", async () => {
		const f = fixture({ legacy: true });
		const prepared = await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry, () => true);
		expect(f.calls).toEqual([]);
		expect(prepared.reason).toContain("unsupported_schema");
	});
	for (const option of ["error", "fallback", "oversized"] as const) {
		it(`never injects ${option} discovery output into the prompt`, async () => {
			const f = fixture({ [option]: true });
			const prepared = await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry, () => true);
			expect(finalizeToolPreflight(prepared, []).messages).toEqual([]);
			expect(f.calls.every(call => call.name !== "executeToolCode")).toBe(true);
		});
	}
	it("respects local-only privacy before any remote discovery call", async () => {
		const f = fixture();
		cfgJudgmentPrivacyMode.set(f.settings, "local-only");
		await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry, () => true);
		expect(f.calls).toEqual([]);
	});
	it("does not call a server if the current turn was cancelled", async () => {
		const controller = new AbortController();
		controller.abort();
		const f = fixture({ cancelled: controller.signal });
		await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry, () => true);
		expect(f.calls).toEqual([]);
	});
});

describe("Code Mode discovery failure boundaries", () => {
	it("does not turn project settings into permission to make remote discovery calls", async () => {
		const f = fixture({ allowed: false });
		const project = spyOn(f.settings, "getProjectSettings").mockReturnValue({
			decision: { tools: { codeModeServers: ["bifrost"] } },
		});
		try {
			const snapshot = snapshotToolPreflight(f.source, f.settings);
			await prepareToolPreflight(snapshot, "Inspect CPU", f.entry, () => true);
			expect(f.calls).toEqual([]);
		} finally {
			project.mockRestore();
		}
	});
	it("does not load partial stubs when a requested function is absent", async () => {
		const f = fixture();
		const name = createMCPToolName("bifrost", "readToolFile");
		const original = f.tools.get(name)!;
		f.tools.set(name, {
			...original,
			execute: async () => ({
				content: [{ type: "text", text: "def list_nodes() -> dict: ...\nmissing query_metrics" }],
				details: {},
			}),
		});
		const prepared = await prepareToolPreflight(
			snapshotToolPreflight(f.source, f.settings),
			"Inspect CPU",
			f.entry,
			() => true,
		);
		expect(prepared.contracts).toEqual([]);
		expect(prepared.reason).toContain("invalid_stubs");
	});
	it("bounds a discovery implementation that ignores cancellation", async () => {
		const f = fixture();
		cfgDecisionToolsDeadlineMs.override(f.settings, 20);
		const name = createMCPToolName("bifrost", "listToolFiles");
		const original = f.tools.get(name)!;
		const blocked = Promise.withResolvers<{
			content: [{ type: "text"; text: string }];
			details: Record<string, never>;
		}>();
		f.tools.set(name, { ...original, execute: async () => blocked.promise });
		try {
			const prepared = await prepareToolPreflight(
				snapshotToolPreflight(f.source, f.settings),
				"Inspect CPU",
				f.entry,
				() => true,
			);
			expect(prepared.contracts).toEqual([]);
			expect(prepared.reason).toContain("deadline");
		} finally {
			blocked.resolve({ content: [{ type: "text", text: "late" }], details: {} });
		}
	});
	it("stops before reading stubs if the trusted server opt-in is revoked after ranking", async () => {
		const f = fixture();
		const name = createMCPToolName("bifrost", "listToolFiles");
		const original = f.tools.get(name)!;
		f.tools.set(name, {
			...original,
			execute: async (id, args, signal) => {
				const result = await original.execute(id, args, signal);
				cfgDecisionToolsCodeModeServers.set(f.settings, []);
				return result;
			},
		});
		const snapshot = snapshotToolPreflight(f.source, f.settings);
		const prepared = await prepareToolPreflight(
			snapshot,
			"Inspect CPU",
			f.entry,
			() => snapshotToolPreflight(f.source, f.settings).revision === snapshot.revision,
		);
		expect(prepared.contracts).toEqual([]);
		expect(f.calls.map(call => call.name)).toEqual(["listToolFiles"]);
	});
	it("does not fetch full stubs in suggest mode", async () => {
		const f = fixture();
		cfgDecisionToolsMode.override(f.settings, "suggest");
		const prepared = await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry, () => true);
		expect(f.calls.map(call => call.name)).toEqual(["listToolFiles"]);
		expect(prepared.contracts).toEqual([]);
		expect(prepared.selected).toHaveLength(2);
	});
});

for (const origin of ["advisor", "nested"] as const) {
	it(`does not invoke Code Mode discovery from a ${origin} decision origin`, async () => {
		const f = fixture();
		const entry = { ...f.entry, isAdvisorSession: origin === "advisor", depth: origin === "nested" ? 1 : 0 };
		const prepared = await prepareToolPreflight(f.snapshot, "Inspect CPU", entry, () => true);
		expect(f.calls).toEqual([]);
		expect(prepared.contracts).toEqual([]);
		expect(prepared.reason).toBe("recursion_guard");
	});
}
