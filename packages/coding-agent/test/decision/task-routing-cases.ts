import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Skill } from "../../src/extensibility/skills";
export interface TaskRoutingCase {
	id: string;
	category: "follow-up" | "standalone" | "topic-switch" | "no-skill";
	request: string;
	history: AgentMessage[];
	expected: string[];
}
const topics = [
	["controller-swap", "Investigate Controller swap exhaustion"],
	["model-selection", "Preserve subagent enabledModels precedence"],
	["hytale-dependencies", "Update Hytale plugin dependencies"],
	["session-redaction", "Redact credentials from shared session exports"],
	["search-provider", "Enforce excluded web search providers"],
	["ui-layout", "Repair terminal tree rail alignment"],
	["vpn-routing", "Diagnose VPN routing on the remote server"],
	["test-timing", "Reproduce nondeterministic clock ordering tests"],
] as const;
const followups = [
	"Continue",
	"Ok work on all of that",
	"Do that",
	"Go ahead",
	"Fix those too",
	"Proceed",
	"Mach das",
	"Ja bitte",
];
export const taskRoutingSkills: Skill[] = [
	...topics.map(([name, description]) => ({
		name,
		description,
		filePath: import.meta.path,
		baseDir: import.meta.dir,
		source: "test",
	})),
	...Array.from({ length: 128 }, (_, i) => ({
		name: `generic-${i}`,
		description: "Review code and test the requested implementation workflow",
		filePath: import.meta.path,
		baseDir: import.meta.dir,
		source: "test",
	})),
];
export const taskRoutingCases: TaskRoutingCase[] = topics.flatMap<TaskRoutingCase>(([name, request], index) => [
	{
		id: `follow-${name}`,
		category: "follow-up",
		request: followups[index],
		history: [{ role: "user", content: request, timestamp: 1 }],
		expected: [name],
	},
	{ id: `standalone-${name}`, category: "standalone", request, history: [], expected: [name] },
	{
		id: `switch-${name}`,
		category: "topic-switch",
		request,
		history: [{ role: "user", content: topics[(index + 1) % topics.length][1], timestamp: 1 }],
		expected: [name],
	},
]);
for (const request of ["Hello", "Thanks!", "Thank you", "qxzvnotaword"])
	taskRoutingCases.push({
		id: `none-${request}`,
		category: "no-skill",
		request,
		history: [{ role: "user", content: topics[0][1], timestamp: 1 }],
		expected: [],
	});
