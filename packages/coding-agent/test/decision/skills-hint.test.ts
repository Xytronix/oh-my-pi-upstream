import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../src/config/settings";
import { ModelRegistry } from "../../src/config/model-registry";
import * as skillLoader from "../../src/extensibility/skills";
import { prepareSelectedSkillMessages } from "../../src/decision/skill-autoload";
import { convertToLlm } from "../../src/session/messages";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import type { AgentSessionConfig } from "../../src/session/agent-session-types";
import type { ExtensionRunner } from "../../src/extensibility/extensions";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { Type } from "@sinclair/typebox";
import { cfgSkillsEnabled } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { cfgSkillful } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgDecisionSkillsMode } from "@oh-my-pi/pi-coding-agent/decision/settings";

const sessions: AgentSession[] = [];
const auths: AuthStorage[] = [];
const dirs: string[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const auth of auths.splice(0)) auth.close();
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
async function session(mode: "off" | "shadow" | "suggest" | "automatic", extra: Partial<AgentSessionConfig> = {}) {
	const auth = await AuthStorage.create(":memory:");
	auths.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const requests: string[] = [];
	const mock = createMockModel({ responses: Array.from({ length: 4 }, () => ({ content: ["Done"] })) });
	const agent = new Agent({
		convertToLlm,
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Stable original prefix"],
			tools: [...(extra.toolRegistry?.values() ?? [])],
			messages: [],
		},
		streamFn: (model, context, options) => {
			requests.push(JSON.stringify(context.messages));
			return mock.stream(model, context, options);
		},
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
		skills: [
			{
				name: "systematic-debugging",
				description: "Diagnose a bug before fixing it.",
				filePath: "/nonexistent/SKILL.md",
				baseDir: "/nonexistent",
				source: "test",
			},
		],
		...extra,
	});
	sessions.push(result);
	return { result, agent, requests };
}
function hints(result: AgentSession) {
	return result.messages.filter(message => message.role === "custom" && message.customType === "decision-skill-hint");
}
describe("skill hints at the actual before-agent-start seam", () => {
	it("suggest appends exactly one tail hint per user turn without changing prefix bytes", async () => {
		const { result, agent } = await session("suggest");
		await result.prompt("Use systematic debugging to fix this bug");
		expect(hints(result)).toHaveLength(1);
		expect(hints(result)[0]).toMatchObject({
			content: "<skill_relevance>Relevant: systematic-debugging. Ignore if it does not fit.</skill_relevance>",
		});
		expect(agent.state.systemPrompt).toEqual(["Stable original prefix"]);
		expect(result.messages.findIndex(message => message.role === "user")).toBeLessThan(
			result.messages.indexOf(hints(result)[0]),
		);
		await result.prompt("Use systematic-debugging again");
		expect(hints(result)).toHaveLength(2);
		expect(agent.state.systemPrompt).toEqual(["Stable original prefix"]);
	});
	it("shadow never appends advice", async () => {
		const { result, agent } = await session("shadow");
		await result.prompt("Use systematic-debugging");
		expect(hints(result)).toEqual([]);
		expect(agent.state.systemPrompt).toEqual(["Stable original prefix"]);
	});
	it("off never appends advice", async () => {
		const { result } = await session("off");
		await result.prompt("Use systematic-debugging");
		expect(hints(result)).toEqual([]);
	});
	it("does not classify synthetic continuations", async () => {
		const { result } = await session("suggest");
		await result.prompt("Use systematic-debugging", { synthetic: true });
		expect(hints(result)).toEqual([]);
	});
	it("never commits staged skill context after a catalogue refresh in before_agent_start", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			emitBeforeAgentStart: async () => {
				entered.resolve();
				await release.promise;
				return {};
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner;
		const { result } = await session("suggest", { extensionRunner, skillsReloadable: true });
		const pending = result.prompt("Use systematic-debugging");
		await entered.promise;
		cfgSkillsEnabled.override(result.settings, false);
		await result.refreshSkills();
		release.resolve();
		await pending;
		expect(hints(result)).toEqual([]);
	});
	it("does not allow a project to suppress the roster when global skill mode is off", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-mode-boundary-"));
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		delete process.env.PI_CONFIG_FILES;
		try {
			const project = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(getProjectAgentDir(project), { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });
			await fs.writeFile(
				path.join(getProjectAgentDir(project), "config.yml"),
				"decision:\n  skills:\n    mode: suggest\n    variant: progressive\n",
			);
			const settings = await Settings.loadIsolated({ cwd: project, agentDir, inMemory: true, readOnly: true });
			cfgSkillful.override(settings, true);
			const reader = {
				name: "read",
				label: "Read",
				description: "Read files",
				readsSkillUris: true,
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text" as const, text: "" }], details: {} }),
			};
			const { result } = await session("off", { settings, toolRegistry: new Map([["read", reader]]) });
			expect(cfgDecisionSkillsMode.get(settings)).toBe("suggest");
			expect(result.skillProjection.variant).toBe("roster");
			expect(result.skillProjection.skills.map(skill => skill.name)).toEqual(["systematic-debugging"]);
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

async function skillFixture() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-autoload-"));
	dirs.push(root);
	const skills = [
		{ name: "systematic-debugging", description: "Diagnose a bug before fixing it.", requiresSkills: ["evidence"] },
		{ name: "evidence", description: "Collect diagnostic evidence.", hide: true },
		{ name: "unrelated", description: "Write restaurant reviews." },
	].map(skill => ({
		...skill,
		filePath: path.join(root, skill.name, "SKILL.md"),
		baseDir: path.join(root, skill.name),
		source: "test",
	}));
	await Promise.all(
		skills.map(skill =>
			Bun.write(
				skill.filePath,
				`---\nname: ${skill.name}\n---\nFull procedure for ${skill.name}: UNIQUE_${skill.name}_BODY`,
			),
		),
	);
	return { root, skills };
}
function loaded(result: AgentSession) {
	return result.messages.filter(message => message.role === "custom" && message.customType === "skill-prompt");
}
describe("automatic skill loading before the main model request", () => {
	it("sends selected full bodies and dependencies on the first request without loading unrelated skills or duplicating follow-ups", async () => {
		const { skills } = await skillFixture();
		const { result, agent, requests } = await session("automatic", { skills });
		await result.prompt("Use systematic debugging to diagnose the bug");
		expect(requests[0]).toContain("UNIQUE_systematic-debugging_BODY");
		expect(requests[0]).toContain("UNIQUE_evidence_BODY");
		expect(requests[0]).not.toContain("UNIQUE_unrelated_BODY");
		expect(loaded(result)).toHaveLength(2);
		expect(
			loaded(result).every(
				message => message.role === "custom" && message.attribution === "agent" && message.display === false,
			),
		).toBe(true);
		expect(requests[0]).not.toContain("User invoked");
		expect(agent.state.systemPrompt).toEqual(["Stable original prefix"]);
		await result.prompt("Use systematic-debugging again");
		expect(loaded(result)).toHaveLength(2);
		expect(requests[1].split("UNIQUE_systematic-debugging_BODY")).toHaveLength(2);
		// Simulate a compacted context that no longer contains the skill bodies.
		agent.replaceMessages(
			agent.state.messages.filter(message => message.role !== "custom" || message.customType !== "skill-prompt"),
		);
		await result.prompt("Use systematic-debugging on the next bug");
		expect(requests[2]).toContain("UNIQUE_systematic-debugging_BODY");
		expect(loaded(result)).toHaveLength(2);
	});
	it("keeps suggest mode advisory even when the selected files are readable", async () => {
		const { skills } = await skillFixture();
		const { result, requests } = await session("suggest", { skills });
		await result.prompt("Use systematic-debugging");
		expect(hints(result)).toHaveLength(1);
		expect(loaded(result)).toHaveLength(0);
		expect(requests[0]).not.toContain("UNIQUE_systematic-debugging_BODY");
	});
	it("does not inject any optional body when no skill is selected", async () => {
		const { skills } = await skillFixture();
		const { result, requests } = await session("automatic", { skills });
		await result.prompt("Hello");
		expect(loaded(result)).toHaveLength(0);
		expect(requests[0]).not.toContain("UNIQUE_");
	});
	it("falls back to advice without injecting a procedure whose dependency cannot be read", async () => {
		const { skills } = await skillFixture();
		await fs.unlink(skills[1].filePath);
		// Explicit lists are fixed, as createAgentSession makes them; a missing dependency can only
		// be dropped by rediscovery, never replaced by the unrelated skills in the process cwd.
		const { result, requests } = await session("automatic", { skills, skillsReloadable: false });
		await result.prompt("Use systematic-debugging");
		expect(hints(result)).toHaveLength(1);
		expect(loaded(result)).toHaveLength(0);
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("UNIQUE_systematic-debugging_BODY");
	});
	it("keeps automatic prompt growth bounded without truncating a selected procedure", async () => {
		const { skills } = await skillFixture();
		await Bun.write(skills[0].filePath, "OVERSIZED_PROCEDURE".repeat(10000));
		const { result, requests } = await session("automatic", { skills });
		await result.prompt("Use systematic-debugging");
		expect(hints(result)).toHaveLength(1);
		expect(loaded(result)).toHaveLength(0);
		expect(requests[0]).not.toContain("OVERSIZED_PROCEDURE");
	});
	it("does not follow a selected plugin skill symlink outside its authorized root", async () => {
		const { root, skills } = await skillFixture();
		const containedRoot = path.join(root, "plugin");
		await fs.mkdir(containedRoot);
		await fs.symlink(skills[0].filePath, path.join(containedRoot, "SKILL.md"));
		const selected = { ...skills[0], filePath: path.join(containedRoot, "SKILL.md"), containRoot: containedRoot };
		const { result, requests } = await session("automatic", { skills: [selected, ...skills.slice(1)] });
		await result.prompt("Use systematic-debugging");
		expect(hints(result)).toHaveLength(1);
		expect(loaded(result)).toHaveLength(0);
		expect(requests[0]).not.toContain("UNIQUE_systematic-debugging_BODY");
	});
	for (const replacement of ["valid", "oversized", "outside"] as const) {
		it(`keeps rediscovered automatic skill ${replacement === "valid" ? "readable" : replacement} with a prototype source`, async () => {
			const { root, skills } = await skillFixture();
			const staleRoot = path.join(root, "old");
			const freshRoot = path.join(root, "new");
			const stale = { ...skills[2], filePath: path.join(staleRoot, "SKILL.md"), containRoot: staleRoot };
			const fresh = {
				...skills[2],
				filePath: path.join(freshRoot, "SKILL.md"),
				baseDir: freshRoot,
				containRoot: freshRoot,
			};
			await fs.mkdir(freshRoot);
			if (replacement === "outside") await fs.symlink(skills[2].filePath, fresh.filePath);
			else await Bun.write(fresh.filePath, replacement === "oversized" ? "OVERSIZED".repeat(10000) : "NEW_BODY");
			class Source {
				calls = 0;
				skillRediscoveryHost(): skillLoader.SkillRediscoveryHost {
					this.calls++;
					return { skills: [stale], refreshSkills: async () => [fresh] };
				}
			}
			const source = new Source();
			const messages = await prepareSelectedSkillMessages([stale], [stale.name], [], () => true, undefined, source);
			expect(source.calls).toBeGreaterThan(0);
			if (replacement === "valid") {
				expect(messages).toHaveLength(1);
				expect(JSON.stringify(messages)).toContain("NEW_BODY");
				expect(messages[0]).toMatchObject({ details: { path: fresh.filePath } });
			} else expect(messages).toEqual([]);
		});
	}

	it("recomputes automatic skill dependencies after its own rediscovery without dropping the prompt", async () => {
		const { root, skills } = await skillFixture();
		const stale = { ...skills[0], filePath: path.join(root, "old", "SKILL.md") };
		const fresh = { ...skills[0], requiresSkills: ["unrelated"] };
		const { result, requests } = await session("automatic", {
			skills: [stale, ...skills.slice(1)],
			skillsReloadable: false,
		});
		const currentHost = result.skillRediscoveryHost.bind(result);
		const source = spyOn(result, "skillRediscoveryHost").mockImplementation(() => {
			const host = currentHost();
			return {
				...host,
				refreshSkills: async () => {
					await host.replaceSkills!([fresh, ...skills.slice(1)]);
					return result.skills;
				},
			};
		});
		try {
			expect(await result.prompt("Use systematic-debugging")).toBe(true);
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("UNIQUE_systematic-debugging_BODY");
			expect(requests[0]).toContain("UNIQUE_unrelated_BODY");
			expect(requests[0]).not.toContain("UNIQUE_evidence_BODY");
		} finally {
			source.mockRestore();
		}
	});

	it("loads explicitly requested hidden skills without making them ambient candidates", async () => {
		const { skills } = await skillFixture();
		const { result, requests } = await session("automatic", { skills });
		await result.prompt("Use skill://evidence to gather the facts");
		expect(loaded(result)).toHaveLength(1);
		expect(requests[0]).toContain("UNIQUE_evidence_BODY");
		expect(requests[0]).not.toContain("UNIQUE_systematic-debugging_BODY");
	});
	it("does not duplicate the full body already carried by an explicit slash invocation", async () => {
		const { skills } = await skillFixture();
		const { result, requests } = await session("automatic", { skills });
		const built = await skillLoader.buildSkillPromptMessage(skills[0], {
			args: "diagnose this bug",
			prompt: "/skill:systematic-debugging diagnose this bug",
		});
		await result.promptCustomMessage({
			customType: "skill-prompt",
			content: built.message,
			details: built.details,
			display: true,
			attribution: "user",
		});
		expect(requests[0].split("UNIQUE_systematic-debugging_BODY")).toHaveLength(2);
		expect(requests[0]).toContain("UNIQUE_evidence_BODY");
	});
	it("discards preloaded bodies if the skill mode is lowered before delivery", async () => {
		const { skills } = await skillFixture();
		const extensionRunner = {
			emitBeforeAgentStart: async () => {
				cfgDecisionSkillsMode.override(result.settings, "suggest");
				return {};
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner;
		const { result, requests } = await session("automatic", { skills, extensionRunner });
		await result.prompt("Use systematic-debugging");
		expect(loaded(result)).toHaveLength(0);
		expect(requests[0]).not.toContain("UNIQUE_systematic-debugging_BODY");
	});
});

describe("bounded automatic skill context", () => {
	it("rejects the complete selected batch when individually small skills exceed the aggregate budget", async () => {
		const { skills } = await skillFixture();
		await Promise.all(skills.slice(0, 2).map(skill => Bun.write(skill.filePath, "x".repeat(40000))));
		const { result, requests } = await session("automatic", { skills });
		await result.prompt("Use systematic-debugging");
		expect(loaded(result)).toHaveLength(0);
		expect(hints(result)).toHaveLength(1);
		expect(requests[0]).not.toContain("x".repeat(1000));
	});
	it("does not deliver preloaded bodies from a replaced skill registry", async () => {
		const { skills } = await skillFixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			emitBeforeAgentStart: async () => {
				entered.resolve();
				await release.promise;
				return {};
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner;
		const { result, requests } = await session("automatic", { skills, extensionRunner, skillsReloadable: true });
		const pending = result.prompt("Use systematic-debugging");
		await entered.promise;
		try {
			cfgSkillsEnabled.override(result.settings, false);
			await result.refreshSkills();
		} finally {
			release.resolve();
		}
		await pending;
		expect(loaded(result)).toHaveLength(0);
		expect(requests.every(request => !request.includes("UNIQUE_"))).toBe(true);
	});
	it("keeps mandatory bodies when optional classification abstains", async () => {
		const { skills } = await skillFixture();
		const reader = {
			name: "read",
			label: "Read",
			description: "Read files",
			readsSkillUris: true,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "" }], details: {} }),
		};
		const { result, requests } = await session("automatic", {
			skills: [{ ...skills[0], alwaysApply: true }, ...skills.slice(1)],
			toolRegistry: new Map([["read", reader]]),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"decision.backend": "deterministic",
				"decision.skills.mode": "automatic",
				"decision.skills.variant": "progressive",
			}),
		});
		await result.prompt("Hello");
		expect(requests[0]).toContain("UNIQUE_systematic-debugging_BODY");
		expect(requests[0]).toContain("UNIQUE_evidence_BODY");
		expect(requests[0]).not.toContain("UNIQUE_unrelated_BODY");
	});
	for (const reason of ["cancelled", "timed out"] as const) {
		it(`returns without waiting for a ${reason} body read and never returns a partial batch`, async () => {
			const { skills } = await skillFixture();
			const built = await skillLoader.buildSkillPromptMessage(skills[0], { args: "" }, "autoload");
			const read = Promise.withResolvers<skillLoader.BuiltSkillPromptMessage>();
			const entered = Promise.withResolvers<void>();
			const mock = spyOn(skillLoader, "buildSkillPromptMessage").mockImplementationOnce(() => {
				entered.resolve();
				return read.promise;
			});
			const controller = new AbortController();
			try {
				const pending = prepareSelectedSkillMessages(skills, [skills[0].name], [], () => true, controller.signal);
				await entered.promise;
				if (reason === "cancelled") controller.abort();
				expect(await pending).toEqual([]);
				read.resolve(built);
				await read.promise;
			} finally {
				read.resolve(built);
				mock.mockRestore();
			}
		});
	}
});
