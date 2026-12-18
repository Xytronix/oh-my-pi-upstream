import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../src/config/settings";
import { ModelRegistry } from "../../src/config/model-registry";
import { convertToLlm } from "../../src/session/messages";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import type { DecisionLogRecord, DecisionOutcomeRecord } from "../../src/decision/types";

const sessions: AgentSession[] = [];
const auths: AuthStorage[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const auth of auths.splice(0)) auth.close();
});

async function session(mode: "shadow" | "suggest" | "automatic") {
	const auth = await AuthStorage.create(":memory:");
	auths.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ responses: Array.from({ length: 4 }, () => ({ content: ["Done"] })) });
	const agent = new Agent({
		convertToLlm,
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			systemPrompt: ["Stable original prefix"],
			tools: [],
			messages: [],
		},
		streamFn: (model, context, options) => mock.stream(model, context, options),
	});
	const result = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"decision.backend": "deterministic",
			"decision.skills.mode": mode,
		}),
		modelRegistry: new ModelRegistry(auth),
		skills: ["systematic-debugging", "release-notes"].map(name => ({
			name,
			description: `${name} procedure`,
			filePath: "/nonexistent/SKILL.md",
			baseDir: "/nonexistent",
			source: "test",
		})),
	});
	sessions.push(result);
	return result;
}

function custom<T>(result: AgentSession, customType: string): T[] {
	return result.sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "custom" && entry.customType === customType ? [entry.data as T] : []));
}

describe("skill selection outcomes", () => {
	it("logs the skills automatic mode applied", async () => {
		const result = await session("automatic");
		await result.prompt("Use systematic-debugging to fix this bug");
		const skills = custom<DecisionLogRecord>(result, "decision").filter(record => record.feature === "skills");
		expect(skills.at(-1)?.applied).toEqual(["systematic-debugging"]);
	});

	it("labels each first skill:// read of the turn against the suggestion", async () => {
		const result = await session("suggest");
		await result.prompt("Use systematic-debugging to fix this bug");
		const decisionId = custom<DecisionLogRecord>(result, "decision")
			.filter(record => record.feature === "skills")
			.at(-1)?.decisionId;
		result.recordSkillRead("systematic-debugging");
		result.recordSkillRead("release-notes");
		result.recordSkillRead("systematic-debugging");
		const outcomes = custom<DecisionOutcomeRecord>(result, "decision-outcome");
		expect(outcomes.map(outcome => [outcome.decisionId, outcome.label?.value])).toEqual([
			[decisionId, "read_suggested_skill"],
			[decisionId, "read_unsuggested_skill"],
		]);
	});

	it("labels nothing in shadow, where no suggestion was delivered", async () => {
		const result = await session("shadow");
		await result.prompt("Use systematic-debugging to fix this bug");
		result.recordSkillRead("systematic-debugging");
		expect(custom(result, "decision-outcome")).toEqual([]);
	});
});
