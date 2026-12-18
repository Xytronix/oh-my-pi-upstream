import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model, Tool as AiTool } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { JsRuntime, type RuntimeHooks } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool, getEvalToolDescription } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getEvalDocTopics } from "@oh-my-pi/pi-coding-agent/tools/eval-doc-topics";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgEvalPy } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgModelPolicySelect } from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";

function makeSession(opts: {
	cwd?: string;
	spawns?: string | null;
	readActive?: boolean;
	backends?: Record<string, boolean>;
	settings?: Record<string, unknown>;
	modelRegistry?: Pick<NonNullable<ToolSession["modelRegistry"]>, "getAll" | "getAvailable">;
	activeModel?: Model;
	preludes?: () => readonly EvalPreludeDefinition[];
	taskDepth?: number;
	maxRecursionDepth?: number;
}): ToolSession {
	const settings = Settings.isolated({ ...opts.backends, ...opts.settings });
	if (opts.maxRecursionDepth !== undefined) cfgTaskMaxRecursionDepth.set(settings, opts.maxRecursionDepth);
	return {
		cwd: opts.cwd ?? "/tmp/eval-test",
		hasUI: false,
		modelRegistry: opts.modelRegistry,
		getActiveModel: () => opts.activeModel,
		getSessionFile: () => null,
		getSessionSpawns: () => opts.spawns ?? "*",
		taskDepth: opts.taskDepth,
		isToolActive: (name: string) => name !== "read" || opts.readActive !== false,
		...(opts.preludes ? { getEvalPreludes: opts.preludes } : {}),
		settings,
	} as unknown as ToolSession;
}

/** The sorted `language` enum of the flat wire schema. */
function wireLanguages(tool: EvalTool): string[] {
	const wire = toolWireSchema(tool as unknown as AiTool) as {
		properties: { language: { enum?: string[]; const?: string } };
	};
	const { language } = wire.properties;
	return language.enum ? [...language.enum].sort() : [language.const!];
}

function fixturePrelude(documentation: string, fields: Partial<EvalPreludeDefinition> = {}): EvalPreludeDefinition {
	return {
		name: "fixture",
		documentation: `Fixture summary line.\n\n${documentation}`,
		javascript: "",
		python: "",
		exports: [],
		async invoke() {
			return { content: [] };
		},
		...fields,
	};
}

describe("eval tool description", () => {
	it("drops the agents topic but keeps wait() when spawning is forbidden or recursion depth is exhausted", () => {
		const options = { py: true, js: true, spawns: false, perCallModel: true };
		const text = getEvalToolDescription(options);
		expect(text).not.toContain("workpool(");
		expect(text).toContain("wait(handles");
		expect(text).not.toContain("Pick by the job");
		expect(text).not.toContain("exact id:");
		expect(getEvalDocTopics(options).agents).toBeUndefined();
		expect(new EvalTool(makeSession({ spawns: "*" })).docTopics().agents).toContain("agent(prompt");
		expect(new EvalTool(makeSession({ taskDepth: 1, maxRecursionDepth: 2 })).docTopics().agents).toContain(
			"agent(prompt",
		);
		for (const session of [
			makeSession({ spawns: "" }),
			makeSession({ taskDepth: 2, maxRecursionDepth: 2 }),
			makeSession({ taskDepth: 0, maxRecursionDepth: 0 }),
		]) {
			const tool = new EvalTool(session);
			expect(tool.docTopics().agents).toBeUndefined();
			expect(tool.description).not.toContain("help://eval/agents");
			expect(tool.description).toContain("wait(handles");
		}
	});

	it("gates model guidance but retains exact effort on eval agents", () => {
		const disabled = getEvalDocTopics().agents;
		const enabled = getEvalDocTopics({ perCallModel: true }).agents;
		expect(disabled).not.toContain("model?=None");
		expect(disabled).toContain("effort?=None");
		expect(enabled).toContain("model?=None");
		expect(enabled).toContain("`model`: one selector or an ordered array of them");
		const advertisement = {
			policy: false,
			roles: [{ role: "review", value: "mock/target" }],
			models: [],
			omittedModels: 0,
			parentModel: true,
			refuses: true,
			fallback: false,
		};
		const fallback = "An unavailable pick may move to a fallback inside the policy;";
		const off = getEvalDocTopics({ perCallModel: true, perCallModelAdvertisement: advertisement }).agents;
		expect(off).toContain("Anything else is refused, never substituted. The result's `<model>` line");
		expect(off).not.toContain(fallback);
		expect(
			getEvalDocTopics({ perCallModel: true, perCallModelAdvertisement: { ...advertisement, fallback: true } })
				.agents,
		).toContain(fallback);
		const session = makeSession({});
		const tool = new EvalTool(session);
		expect(tool.docTopics().agents).not.toContain("model?=None");
		cfgModelPolicySelect.override(session.settings, "on");
		expect(tool.docTopics().agents).toContain("model?=None");
		cfgModelPolicySelect.override(session.settings, "eval");
		expect(tool.docTopics().agents).toContain("model?=None");
	});

	it("gates only tool-definition guidance, not budget or completion", () => {
		const enabled = getEvalDocTopics({ evalTools: true });
		const disabled = getEvalDocTopics({ evalTools: false });
		expect(getEvalToolDescription({ evalTools: true })).toContain("@tool");
		expect(enabled.helpers).toContain("tool(fn");
		expect(enabled.agents).toContain("tools?=None");
		expect(getEvalToolDescription({ evalTools: false })).not.toContain("@tool");
		expect(disabled.helpers).not.toContain("tool(fn");
		expect(disabled.helpers).toContain("budget.total");
		expect(disabled.judge).toContain("completion(prompt");
		expect(disabled.agents).not.toContain("tools?=None");
	});

	it.each([false, true])("advertises the model menu with read active: %s", readActive => {
		const haiku = createMockModel({ provider: "anthropic", id: "claude-haiku-4-5" });
		const gpt = Object.assign(createMockModel({ provider: "openai", id: "gpt-5.5", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig,
		});
		const models = [haiku, gpt];
		for (const mode of ["off", "on", "eval"] as const) {
			const tool = new EvalTool(
				makeSession({
					readActive,
					modelRegistry: { getAll: () => models, getAvailable: () => models },
					settings: {
						"modelPolicy.select": mode,
						modelRoles: { smol: "anthropic/claude-haiku-4-5", slow: "openai/gpt-5.5" },
					},
				}),
			);
			const texts = [tool.docTopics().agents ?? ""];
			if (mode === "off") {
				for (const text of texts) {
					for (const guidance of [
						"model?=None",
						"`model`: one selector",
						"Pick by the job",
						"exact id:",
						"also allowed",
						"anthropic/claude-haiku-4-5",
						"openai/gpt-5.5",
					]) {
						expect(text).not.toContain(guidance);
					}
				}
				continue;
			}
			expect(texts[0].match(/model\?=None/g)).toHaveLength(2);
			for (const text of texts) {
				expect(text).toContain(
					"Pick by the job:\n- `@smol` `anthropic/claude-haiku-4-5`\n- `@slow` `openai/gpt-5.5`\nOr an exact id: `anthropic/claude-haiku-4-5`, `openai/gpt-5.5` (low|medium|high).\n",
				);
				expect(text).not.toContain("no roles, arrays");
			}
			expect(texts[0]).toContain("Anything else is refused, never substituted.");
			expect(texts[0]).toContain("`model`: one selector or an ordered array of them (first available wins)");
			expect(tool.description).toContain("Explicit selection bypasses automatic routing; omission keeps it.");
		}
	});

	it("lists a bare role's exact model", () => {
		const model = createMockModel({ id: "target" });
		const models = [model];
		const tool = new EvalTool(
			makeSession({
				readActive: false,
				modelRegistry: { getAll: () => models, getAvailable: () => models },
				settings: { "modelPolicy.select": "eval", modelRoles: { review: "target" } },
			}),
		);
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).toContain("Or an exact id: `mock/target`.\n");
			expect(text).not.toContain("exact id: `target`");
		}
	});

	it("omits kind roles, role aliases, and default/inherit selectors from the model menu", () => {
		const tool = new EvalTool(
			makeSession({
				readActive: false,
				settings: {
					"modelPolicy.select": "eval",
					modelRoles: {
						smol: "anthropic/claude-haiku-4-5",
						image: "hidden/image",
						judge: "hidden/judge",
						alias: "@smol",
						legacyAlias: "pi/slow",
						wildcardAlias: "*",
						useDefault: "default",
						inherited: "inherit",
						useDefaultHigh: "default:high",
						inheritedLow: "inherit:low",
						slow: "openai/gpt-5.5",
					},
				},
			}),
		);
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).toContain(
				"Pick by the job:\n- `@smol` `anthropic/claude-haiku-4-5`\n- `@slow` `openai/gpt-5.5`\nYour own current model and the selected bundled/user agent's configured model are also allowed.\n",
			);
			for (const omitted of [
				"hidden/image",
				"hidden/judge",
				"`@alias`",
				"`@legacyAlias`",
				"`@wildcardAlias`",
				"`@useDefault`",
				"`@inherited`",
				"`pi/slow`",
				"`*`",
				"`default`",
				"`inherit`",
				"`default:high`",
				"`inherit:low`",
			]) {
				expect(text).not.toContain(omitted);
			}
		}
	});

	it("lists available explicit grants and levels without granting a role's glob matches", () => {
		const first = createMockModel({ id: "first" });
		const second = Object.assign(createMockModel({ id: "second", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig,
		});
		const expanded = createMockModel({ id: "registry-expanded", reasoning: true });
		const unavailable = createMockModel({ id: "unavailable" });
		const unapproved = createMockModel({ provider: "other", id: "unapproved" });
		const catalog = [unavailable, second, expanded, unapproved, first];
		const available = [second, expanded, unapproved, first];
		const tool = new EvalTool(
			makeSession({
				readActive: false,
				modelRegistry: { getAll: () => catalog, getAvailable: () => available },
				settings: {
					"modelPolicy.select": "eval",
					modelRoles: { review: " mock/second:high, mock/*, mock/first, mock/* ", fast: "mock/second" },
				},
			}),
		);
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).toContain(
				"Pick by the job:\n- `@review` `mock/second:high, mock/first`\n- `@fast` `mock/second`\nOr an exact id: `mock/first`, `mock/second` (low|high).\n",
			);
			for (const omitted of ["mock/*", "mock/registry-expanded", "mock/unavailable", "other/unapproved", "` ()"]) {
				expect(text).not.toContain(omitted);
			}
		}
	});

	it("caps concrete models at 30 and counts the omitted ones", () => {
		const models = Array.from({ length: 32 }, (_, index) =>
			createMockModel({ id: `worker-${String(index).padStart(2, "0")}` }),
		);
		const available = [...models].reverse();
		const tool = new EvalTool(
			makeSession({
				readActive: false,
				modelRegistry: { getAll: () => available, getAvailable: () => available },
				settings: {
					"modelPolicy.select": "eval",
					modelRoles: { review: models.map(model => `mock/${model.id}`).join(", ") },
				},
			}),
		);
		const listed = models
			.slice(0, 30)
			.map(model => `\`mock/${model.id}\``)
			.join(", ");
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).toContain(`Or an exact id: ${listed}, and 2 more.\n`);
			expect(text).not.toContain("`mock/worker-30`");
			expect(text).not.toContain("`mock/worker-31`");
		}
	});

	it("renders supplied listings only while enabled in Python-only and JS-only variants", () => {
		for (const runtimes of [
			{ py: true, js: false },
			{ py: false, js: true },
		]) {
			const options = {
				...runtimes,
				inlineTopics: true,
				perCallModel: true,
				perCallModelAdvertisement: {
					policy: false,
					roles: [
						{ role: "review", value: "custom/first, custom/plain" },
						{ role: "other", value: "custom/first" },
					],
					models: [
						{ id: "custom/first", efforts: ["low", "medium", "high"] },
						{ id: "custom/plain", efforts: [] },
					],
					omittedModels: 2,
					parentModel: true,
					refuses: true,
					fallback: false,
				},
			};
			for (const text of [getEvalDocTopics(options).agents ?? "", getEvalToolDescription(options)]) {
				expect(text).toContain(
					"Pick by the job:\n- `@review` `custom/first, custom/plain`\n- `@other` `custom/first`\nOr an exact id: `custom/first` (low|medium|high), `custom/plain`, and 2 more.\n",
				);
				expect(text).toContain("Anything else is refused, never substituted.");
				if (runtimes.py) {
					expect(text).toContain("agent(prompt, *");
					expect(text).toContain("workpool(agent?=None, *");
					expect(text).not.toContain("await agent(prompt, {");
				} else {
					expect(text).toContain("await agent(prompt, {");
					expect(text).toContain("await workpool(agent?, {");
					expect(text).not.toContain("model?=None");
				}
			}
			const disabled = { ...options, perCallModel: false };
			for (const text of [getEvalDocTopics(disabled).agents ?? "", getEvalToolDescription(disabled)]) {
				for (const guidance of ["Pick by the job", "exact id:", "custom/first", "custom/plain"]) {
					expect(text).not.toContain(guidance);
				}
			}
		}
	});

	it("withholds the live parent model when one selector cannot name its route", () => {
		const target = createMockModel({ id: "target" });
		const parent = createMockModel({ id: "parent" });
		const models = [target, parent];
		const tool = new EvalTool(
			makeSession({
				readActive: false,
				activeModel: {
					...parent,
					compat: { openRouterRouting: { only: ["first", "second"] } },
				} as unknown as Model,
				modelRegistry: { getAll: () => models, getAvailable: () => models },
				settings: { "modelPolicy.select": "eval", modelRoles: { review: "mock/target" } },
			}),
		);
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).toContain("- `@review` `mock/target`\n");
			expect(text).not.toContain("Your own current model");
		}
	});

	it("refreshes role and catalog advertisements while keeping the gate live", () => {
		const original = createMockModel({ id: "original" });
		const replacement = createMockModel({ id: "replacement" });
		let models = [original];
		const session = makeSession({
			readActive: false,
			modelRegistry: { getAll: () => models, getAvailable: () => models },
			settings: {
				"modelPolicy.select": "eval",
				modelRoles: { smol: "mock/original" },
			},
		});
		const tool = new EvalTool(session);
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).toContain("Or an exact id: `mock/original`.\n");
		}
		models = [replacement];
		session.settings.overrideModelRoles({ smol: null, review: "mock/replacement" });
		const updated = [tool.docTopics().agents ?? ""];
		for (const text of updated) {
			expect(text).toContain(
				"Pick by the job:\n- `@review` `mock/replacement`\nOr an exact id: `mock/replacement`.\n",
			);
			expect(text).not.toContain("mock/original");
		}
		cfgModelPolicySelect.override(session.settings, "off");
		for (const text of [tool.docTopics().agents ?? ""]) {
			expect(text).not.toContain("Pick by the job");
			expect(text).not.toContain("exact id:");
		}
		cfgModelPolicySelect.override(session.settings, "eval");
		expect([tool.docTopics().agents ?? ""]).toEqual(updated);
	});

	it.each(["off", "within-policy"])("keeps the role menu with the %s fallback rule", fallbacks => {
		const tool = new EvalTool(
			makeSession({
				readActive: false,
				settings: {
					"modelPolicy.select": "eval",
					"modelPolicy.fallback": fallbacks,
					modelRoles: { review: "mock/target" },
				},
			}),
		);
		const texts = [tool.docTopics().agents ?? ""];
		expect(texts[0]).toContain("context promotion and prewalk stay off");
		for (const text of texts) {
			expect(text).toContain("- `@review` `mock/target`\n");
			expect(text).toContain("Anything else is refused, never substituted.");
			const fallback = "An unavailable pick may move to a fallback inside the policy;";
			if (fallbacks === "within-policy") expect(text).toContain(fallback);
			else expect(text).not.toContain(fallback);
		}
	});

	it("renders helper syntax only for available runtimes", () => {
		const jsOnly = getEvalDocTopics({ py: false, js: true });
		expect(jsOnly.helpers).toContain("%bun add");
		expect(jsOnly.helpers).not.toContain("%pip install");
		expect(jsOnly.helpers).toContain("await budget.total()");
		expect(jsOnly.helpers).toContain("tool(fn, {");
		const pyOnly = getEvalDocTopics({ py: true, js: false });
		expect(pyOnly.helpers).toContain("%pip install");
		expect(pyOnly.helpers).not.toContain("%bun add");
		expect(pyOnly.helpers).toContain("@tool / tool(fn");
		expect(pyOnly.helpers).not.toContain("await budget.total()");
	});

	it("inlines every topic when the session cannot open help:// links", () => {
		const settings = { "eval.tools.enabled": true };
		const linked = new EvalTool(makeSession({ settings })).description;
		const inlined = new EvalTool(makeSession({ readActive: false, settings })).description;
		for (const uri of ["help://eval/judge", "help://eval/helpers", "help://eval/agents"]) {
			expect(linked).toContain(uri);
			expect(inlined).not.toContain(uri);
		}
		for (const api of [
			"completion(prompt",
			"judge(state, questions",
			"budget.total",
			"tool(fn, name=",
			"agent(prompt",
		]) {
			expect(linked).not.toContain(api);
			expect(inlined).toContain(api);
		}
	});

	it("read help://eval topics returns the moved API documentation", async () => {
		const session = makeSession({});
		const evalTool = new EvalTool(session);
		session.getToolByName = name => (name === "eval" ? (evalTool as unknown as AgentTool) : undefined);
		const readTool = new ReadTool(session);
		for (const [topic, signature] of [
			["judge", "completion(prompt"],
			["helpers", "budget.total"],
			["helpers", "%load <path>"],
		]) {
			const result = await readTool.execute("read-eval-topic", { path: `help://eval/${topic}` });
			expect(result.content.some(part => part.type === "text" && part.text.includes(signature))).toBe(true);
		}
	});

	it("links only current enabled prelude documentation", () => {
		let enabled = true;
		const prelude = fixturePrelude("CURRENT PRELUDE DOCUMENTATION", { enabled: () => enabled });
		const tool = new EvalTool(makeSession({ preludes: () => [prelude] }));
		expect(tool.description).toContain("`fixture`: Fixture summary line. → help://eval/fixture");
		expect(tool.description).not.toContain("CURRENT PRELUDE DOCUMENTATION");
		expect(tool.docTopics().fixture).toContain("CURRENT PRELUDE DOCUMENTATION");
		enabled = false;
		expect(tool.description).not.toContain("help://eval/fixture");
		expect(tool.docTopics().fixture).toBeUndefined();
	});

	it("keeps first-call guides out of a session without a guide delivery channel", () => {
		const prelude = fixturePrelude("FULL PRELUDE DOCUMENTATION", { firstCallDocumentation: "FIRST CALL GUIDE" });
		const session = makeSession({ preludes: () => [prelude] });
		expect(new EvalTool(session).description).not.toContain("No `read` needed");
		session.noteEvalPreludeCall = () => {};
		expect(new EvalTool(session).description).toContain("No `read` needed");
	});
});

describe("eval tool dynamic schema", () => {
	// resolveEvalBackends lets PI_* env flags override settings; neutralize them so the schema follows settings.
	let savedEnv: Array<[string, string | undefined]>;
	beforeEach(() => {
		savedEnv = ["PI_PY", "PI_JS"].map(flag => [flag, Bun.env[flag]]);
		for (const [flag] of savedEnv) delete Bun.env[flag];
	});
	afterEach(() => {
		for (const [flag, prior] of savedEnv) {
			if (prior === undefined) delete Bun.env[flag];
			else Bun.env[flag] = prior;
		}
	});

	it("follows eval.py changes made after construction on the next schema read", () => {
		const session = makeSession({});
		const tool = new EvalTool(session);
		expect(wireLanguages(tool)).toEqual(["js", "py"]);
		cfgEvalPy.set(session.settings, false);
		expect(wireLanguages(tool)).toEqual(["js"]);
		expect(tool.examples.some(example => "call" in example && example.call.language === "py")).toBe(false);
		cfgEvalPy.set(session.settings, true);
		expect(wireLanguages(tool)).toEqual(["js", "py"]);
	});
});

// The description tells the model which prelude helpers need `await` by prefixing their
// signatures. A wrong marker makes the model print a pending Promise (missing `await` in JS)
// or await a plain value, so every documented marker must match whether calling that helper
// returns an awaitable. Each helper is called with side-effect-free arguments inside a temp dir.
describe("eval tool description await markers", () => {
	let tempDir: TempDir;

	beforeAll(async () => {
		tempDir = TempDir.createSync("eval-description-await-");
		await Bun.write(path.join(tempDir.path(), "in.txt"), "probe\n");
		await Bun.write(path.join(tempDir.path(), "probe.md"), "probe\n");
	});

	afterAll(() => {
		tempDir.removeSync();
	});

	/**
	 * Helper name → whether its documented `lang` signature is prefixed with `await`, read from the prelude's
	 * `lang` block and its untagged block. A line is `signatures — note`; with both runtimes enabled the untagged
	 * block writes `python signatures; JS: js signatures`, and a line without `; JS: ` applies to both.
	 */
	function documentedAwaits(description: string, lang: "py" | "js"): Map<string, boolean> {
		const prelude = description.slice(description.indexOf("<prelude>"), description.indexOf("</prelude>"));
		const awaits = new Map<string, boolean>();
		for (const [, tag, body] of prelude.matchAll(/```(\w*)\n([\s\S]*?)\n```/g)) {
			if (tag !== lang && tag !== "") continue;
			for (const line of body.split("\n")) {
				const [signatures] = line.split(" — ");
				const [pySignatures, jsSignatures = pySignatures] = signatures.split("; JS: ");
				const langSignatures = lang === "py" ? pySignatures : jsSignatures;
				for (const match of langSignatures.matchAll(/(await\s+)?(tool\.<name>|[A-Za-z_]\w*)\(/g)) {
					awaits.set(match[2], match[1] !== undefined);
				}
			}
		}
		if (awaits.size === 0) throw new Error(`no ${lang} helper signatures in eval description`);
		return awaits;
	}

	describe("JS", () => {
		const hooks: RuntimeHooks = { onText: () => {}, onDisplay: () => {}, callTool: async () => undefined };
		let runtime: JsRuntime;

		beforeAll(() => {
			runtime = new JsRuntime({ initialCwd: tempDir.path(), sessionId: "eval-description-await-js" });
		});

		afterAll(() => {
			runtime.dispose();
		});

		for (const [mode, options] of [
			["JS only", { py: false, js: true }],
			["Python and JS", { py: true, js: true }],
		] as const) {
			it(`marks exactly the JS helpers that return awaitables with await (${mode})`, async () => {
				const documented = documentedAwaits(getEvalToolDescription(options), "js");
				const cell = `
					const dir = ${JSON.stringify(tempDir.path())};
					const probes = {
						print: () => print(),
						log: () => log("probe"),
						phase: () => phase("probe"),
						env: () => env("HOME"),
						read: () => read(dir + "/in.txt"),
						write: () => write(dir + "/out.txt", "probe"),
						output: () => output("probe"),
						wait: () => wait([]),
						"tool.<name>": () => tool.read({ path: dir + "/in.txt" }),
						sh: () => sh("true"),
					};
					const probe = name => {
						if (!(name in probes)) return "no probe for " + name;
						let value;
						try {
							value = probes[name]();
						} catch (error) {
							return "threw " + error;
						}
						const awaitable = (typeof value === "object" || typeof value === "function") && typeof value?.then === "function";
						if (awaitable) Promise.resolve(value).catch(() => {});
						return awaitable;
					};
					JSON.stringify(Object.fromEntries(${JSON.stringify([...documented.keys()])}.map(name => [name, probe(name)])));
				`;
				const actual = JSON.parse((await runtime.run(cell, undefined, hooks)) as string);
				expect(actual).toEqual(Object.fromEntries(documented));
			});
		}
	});

	describe("Python", () => {
		afterAll(async () => {
			await disposeAllKernelSessions();
		});

		for (const [mode, options] of [
			["Python only", { py: true, js: false }],
			["Python and JS", { py: true, js: true }],
		] as const) {
			it(`marks exactly the Python helpers that return awaitables with await (${mode})`, async () => {
				const documented = documentedAwaits(getEvalToolDescription(options), "py");
				const code = [
					"import inspect, json, os",
					`dir = ${JSON.stringify(tempDir.path())}`,
					"probes = {",
					'    "print": lambda: print(end=""),',
					'    "log": lambda: log("probe"),',
					'    "phase": lambda: phase("probe"),',
					'    "env": lambda: env("HOME"),',
					'    "read": lambda: read(os.path.join(dir, "in.txt")),',
					'    "write": lambda: write(os.path.join(dir, "out.txt"), "probe"),',
					'    "output": lambda: output("probe"),',
					'    "wait": lambda: wait([]),',
					'    "tool.<name>": lambda: tool.read({"path": os.path.join(dir, "in.txt")}),',
					'    "sh": lambda: sh("true"),',
					"}",
					"def probe(name):",
					"    if name not in probes:",
					'        return f"no probe for {name}"',
					"    try:",
					"        value = probes[name]()",
					"    except Exception as error:",
					'        return f"raised {type(error).__name__}: {error}"',
					"    if inspect.iscoroutine(value):",
					"        value.close()",
					"        return True",
					"    return inspect.isawaitable(value)",
					'saved_artifacts_dir = os.environ.get("PI_ARTIFACTS_DIR")',
					'os.environ["PI_ARTIFACTS_DIR"] = dir',
					"try:",
					`    res = {name: probe(name) for name in ${JSON.stringify([...documented.keys()])}}`,
					"finally:",
					"    if saved_artifacts_dir is None:",
					'        os.environ.pop("PI_ARTIFACTS_DIR", None)',
					"    else:",
					'        os.environ["PI_ARTIFACTS_DIR"] = saved_artifacts_dir',
					"print(json.dumps(res))",
				].join("\n");
				const result = await executePython(code, {
					sessionId: "eval-description-await-py",
					toolSession: makeSession({ cwd: tempDir.path() }),
					cwd: tempDir.path(),
				});
				expect(result.exitCode).toBe(0);
				expect(JSON.parse(result.output.trim())).toEqual(Object.fromEntries(documented));
			});
		}
	});
});
