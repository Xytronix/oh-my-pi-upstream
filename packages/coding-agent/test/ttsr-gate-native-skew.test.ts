/**
 * The edit tool's gate hooks read native `editInspect` fields the loaded addon may
 * predate: the upstream npm prebuilt of the same release stamp has no `sections`.
 * Gating such an edit must judge the whole call, never throw out of the gate, and
 * the session must be told once that per-file gating is degraded.
 */
import { afterAll, describe, expect, it, mock } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import * as natives from "@oh-my-pi/pi-natives";
import * as provenance from "@oh-my-pi/pi-natives/provenance";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";

// An addon without `EditInspection.sections` or a capability manifest, as the npm 19.2.1
// prebuilt reports. Bun patches live bindings on mock.module, so keep the real functions first.
const realNatives = { ...natives };
const realProvenance = { ...provenance };
const npmAddon: provenance.NativeAddonStatus = {
	path: "/npm/pi_natives.linux-x64-modern.node",
	version: "19.2.1",
	packageVersion: "19.2.1",
	stale: false,
	capabilities: null,
	missingCapabilities: ["edit-sections"],
	capabilityWarning:
		"native addon /npm/pi_natives.linux-x64-modern.node lacks fork capabilities [edit-sections]: per-file edit gating degrades to whole-call gating.",
};
mock.module("@oh-my-pi/pi-natives", () => ({
	...realNatives,
	editInspect: (mode: string, argsJson: string) => {
		const { sections: _dropped, ...rest } = realNatives.editInspect(mode, argsJson);
		return rest;
	},
}));
mock.module("@oh-my-pi/pi-natives/provenance", () => ({
	...realProvenance,
	nativeAddonProvenance: () => npmAddon,
	takeNativeCapabilityWarning: () => realProvenance.takeNativeCapabilityWarning(npmAddon),
}));
afterAll(() => {
	mock.module("@oh-my-pi/pi-natives", () => realNatives);
	mock.module("@oh-my-pi/pi-natives/provenance", () => realProvenance);
});
// Imported after mocking on purpose: the edit module must bind the addon lacking `sections`.
const { EditTool } = await import("@oh-my-pi/pi-coding-agent/edit");

const QUESTION = "Does this call change a file?";

function hashlineEdit(): AgentTool {
	return new EditTool(
		{ cwd: "/work", settings: Settings.isolated() } as unknown as ToolSession,
		"hashline",
	) as AgentTool;
}

const TWO_FILES = { input: "[a.ts#7E51]\nPUT 1.=1:\n+const a = 1;\n[b.ts#C93F]\nPUT >1:\n+const b = 2;\n" };

describe("TTSR gate with an addon lacking edit sections", () => {
	it("reports no sections instead of throwing", () => {
		const edit = hashlineEdit();
		expect(edit.matcherSections?.(TWO_FILES)).toBeUndefined();
		expect(edit.matcherEntries?.(TWO_FILES)?.map(entry => entry.path)).toEqual(["a.ts", "b.ts"]);
	});

	it("judges a multi-file hashline edit as one call and warns the session once about the addon", async () => {
		const edit = hashlineEdit();
		const { judge, requests } = fakeJudge({ [QUESTION]: 0.9 });
		const rule = judgedRule("no-change", { gate: "before", question: QUESTION, scope: ["tool:edit"] });
		const { coordinator, events } = setup([rule], judge, Settings.isolated(), [edit]);

		const verdict = await coordinator.gateToolCall({ tool: edit, args: TWO_FILES, toolCallId: "call-1" });
		await coordinator.gateToolCall({ tool: edit, args: { ...TWO_FILES }, toolCallId: "call-2" });
		const second = setup([rule], judge, Settings.isolated(), [edit]);
		await second.coordinator.gateToolCall({ tool: edit, args: { ...TWO_FILES }, toolCallId: "call-3" });

		expect(verdict.refusal).toContain("no-change guidance");
		expect(requests.length).toBeGreaterThan(0);
		const notices = [...events, ...second.events].filter(event => event.type === "notice");
		expect(notices).toEqual([
			{ type: "notice", level: "warning", message: npmAddon.capabilityWarning!, source: "natives" },
		]);
	});

	it("gates on the raw arguments and warns the session when a matcher hook throws", async () => {
		const edit = hashlineEdit();
		const broken = {
			name: edit.name,
			label: edit.label,
			description: edit.description,
			parameters: edit.parameters,
			execute: edit.execute.bind(edit),
			matcherPaths: (args: unknown) => edit.matcherPaths?.(args),
			matcherEntries: (args: unknown) => edit.matcherEntries?.(args),
			matcherSections: () => {
				throw new TypeError("undefined is not an object (evaluating 't.length')");
			},
		} as AgentTool;
		const { judge } = fakeJudge({ [QUESTION]: 0.9 });
		const rule = judgedRule("no-change", { gate: "before", question: QUESTION, scope: ["tool:edit"] });
		const { coordinator, events } = setup([rule], judge, Settings.isolated(), [broken]);

		const first = await coordinator.gateToolCall({ tool: broken, args: TWO_FILES, toolCallId: "call-1" });
		await coordinator.gateToolCall({ tool: broken, args: { ...TWO_FILES }, toolCallId: "call-2" });

		expect(first.refusal).toContain("no-change guidance");
		const notices = events.filter(event => event.type === "notice" && event.source === "ttsr");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatchObject({ level: "warning", source: "ttsr" });
	});
});
