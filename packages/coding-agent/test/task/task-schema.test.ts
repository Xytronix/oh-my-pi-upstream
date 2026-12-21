import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { TaskTool, taskSchema } from "@oh-my-pi/pi-coding-agent/task";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import { cfgModelPolicySelect } from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession } from "../helpers/Ucodingagen10";

let taskSchemaSessionIndex = 0;

function createSession(
	options: {
		settings?: Record<string, unknown>;
		modelRegistry?: Pick<NonNullable<ToolSession["modelRegistry"]>, "getAll" | "getAvailable">;
	} = {},
): ToolSession {
	return taskSession(
		{ "task.isolation.enabled": false, "task.batch": false, ...options.settings },
		{
			cwd: `/tmp/task-schema-${taskSchemaSessionIndex++}`,
			modelRegistry: options.modelRegistry,
		},
	);
}

describe("task schema (single-spawn)", () => {
	it("requires task", () => {
		const parsed = taskSchema({ agent: "scout", solutionSpace: "c" });
		expect(parsed instanceof type.errors).toBe(true);
	});

	it.each([false, true])("advertises only the source task.steps selects (batch=%s)", batchEnabled => {
		// Exercise both transition orders across the steps and per-call cache dimensions:
		// a disabled schema must not reuse an enabled one from the cache.
		for (const steps of [true, false, true]) {
			for (const perCallModel of [true, false]) {
				const schema = getTaskSchema({
					batchEnabled,
					isolationEnabled: false,
					structured: false,
					steps,
					perCallModel,
				});
				const item = steps
					? { steps: ["Add the parser.", "Wire it in."], solutionSpace: "one defined change" }
					: { task: "Add the parser.", solutionSpace: "one defined change" };
				const parsed = schema(batchEnabled ? { context: "shared context", tasks: [item] } : item);
				if (parsed instanceof type.errors) throw new Error(parsed.summary);
				expect(parsed).toMatchObject(batchEnabled ? { tasks: [item] } : item);
				const wire = schema.toJsonSchema();
				const tasks = isRecord(wire.properties) ? wire.properties.tasks : undefined;
				const itemWire = batchEnabled && isRecord(tasks) ? tasks.items : wire;
				if (!isRecord(itemWire)) throw new Error("Expected an object schema for task input");
				expect(itemWire.required).toContain(steps ? "steps" : "task");
				expect(itemWire.properties).not.toHaveProperty(steps ? "task" : "steps");
				expect(itemWire.properties).not.toHaveProperty("taskFile");
				expect(itemWire.properties).not.toHaveProperty("sourceSession");
				const withModel = { ...item, model: ["mock/worker"] };
				const modelParsed = schema(batchEnabled ? { context: "shared context", tasks: [withModel] } : withModel);
				expect(modelParsed instanceof type.errors).toBe(!perCallModel);
			}
		}
	});

	it("removes eval tool names from the wire shape when eval.tools.enabled is off", () => {
		const schema = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			evalToolsEnabled: false,
		});
		const parsed = schema({
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "c",
			tools: ["word_count"],
		});
		expect(parsed instanceof type.errors).toBe(false);
		if (parsed && typeof parsed === "object" && !(parsed instanceof type.errors)) {
			expect("tools" in parsed).toBe(false);
		}
	});

	it("retains caller outputSchema, schemaMode, and eval tool names while stripping stale keys", () => {
		const outputSchema = { type: "object", properties: { answer: { type: "string" } } };
		const parsed = taskSchema({
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "c",
			outputSchema,
			schemaMode: "strict",
			tools: ["word_count"],
			context: "shared background",
			tasks: [{ name: "A", task: "..." }],
			schema: '{"properties":{}}',
		});
		expect(parsed instanceof type.errors).toBe(false);
		if (!(parsed instanceof type.errors)) {
			expect(parsed.outputSchema).toEqual(outputSchema);
			expect(parsed.schemaMode).toBe("strict");
			expect(parsed.tools).toEqual(["word_count"]);
			expect("tasks" in parsed).toBe(false);
			expect("context" in parsed).toBe(false);
			expect("schema" in parsed).toBe(false);
		}
	});
});

describe("task schema per-call model field", () => {
	it.each([
		["off", false],
		["eval", false],
		["on", true],
	] as const)("lists model candidates only when modelPolicy.select allows task calls (%s)", async (mode, list) => {
		mockDiscovery([]);
		const tool = await TaskTool.create(createSession({ settings: { "modelPolicy.select": mode } }));
		const wire = JSON.stringify(tool.parameters.toJsonSchema());
		// `model` stays declared in every mode so preflight can explain a disabled gate.
		expect(wire).toContain('"model"');
		expect(wire.includes('"model":{"anyOf"')).toBe(list);
	});

	it.each([false, true])("keeps an explicit role pin and rejects unknown fallback modes (batch=%s)", batchEnabled => {
		for (const isolationEnabled of [false, true]) {
			const schema = getTaskSchema({ batchEnabled, isolationEnabled, perCallModel: true });
			const request = (fallback: string) => {
				const item = { model: "@task", fallback, task: "Review changes", solutionSpace: "known change" };
				return batchEnabled ? { context: "shared", tasks: [item] } : item;
			};
			expect(schema(request("none"))).toMatchObject(request("none"));
			expect(schema(request("unknown"))).toBeInstanceOf(type.errors);
		}
	});

	it("declares model as one exact selector, or an ordered list when per-call models are on", () => {
		for (const batchEnabled of [false, true]) {
			for (const isolationEnabled of [false, true]) {
				const wireSchema = JSON.stringify(getTaskSchema({ batchEnabled, isolationEnabled }).toJsonSchema());
				expect(wireSchema).toContain('"model":{"type":"string"}');
				const perCall = JSON.stringify(
					getTaskSchema({ batchEnabled, isolationEnabled, perCallModel: true }).toJsonSchema(),
				);
				expect(perCall).toContain('"model":{"anyOf"');
			}
		}
	});
});

// The default agent with structured results and eval tools on, steps and per-call models off, takes a prebuilt schema.
describe("task schema wake field", () => {
	it.each([false, true])("accepts wake at the top level and per item of a batch (isolation %p)", async isolation => {
		mockDiscovery([]);
		const tool = await TaskTool.create(
			createSession({
				settings: {
					"task.batch": true,
					"task.isolation.enabled": isolation,
					"task.structured": true,
					"eval.tools.enabled": true,
				},
			}),
		);
		const parsed = (tool.parameters as (input: unknown) => unknown)({
			context: "Shared goal.",
			wake: "all",
			tasks: [{ task: "Map the auth module.", solutionSpace: "c", wake: "each" }],
		});
		expect(parsed instanceof type.errors ? parsed.summary : parsed).toMatchObject({
			wake: "all",
			tasks: [{ wake: "each" }],
		});
	});
});

describe("task spawn validation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function executeText(params: unknown, agents: AgentDefinition[] = []): Promise<string> {
		mockDiscovery(agents);
		const tool = await TaskTool.create(createSession());
		const result = await tool.execute("tool-call", params);
		return result.content.find(part => part.type === "text")?.text ?? "";
	}

	it("defaults a missing agent to `task`", async () => {
		// With no `agent`, execute() normalizes to the `task` default, so the
		// failure is unknown-agent (none discovered), not missing-agent.
		const text = await executeText({ task: "..." });
		expect(text).toContain('Unknown agent "task"');
	});

	it("rejects a missing task", async () => {
		const text = await executeText({ agent: "scout" });
		expect(text).toContain("Missing `task`");
	});

	it.each([
		{
			label: "both task and steps",
			params: { agent: "scout", task: "Map auth.", steps: ["Map auth."] },
			refusal: "takes `task` or `steps`, not both",
		},
		{ label: "empty steps", params: { agent: "scout", steps: [] }, refusal: "invalid `steps`" },
		{ label: "a blank step", params: { agent: "scout", steps: ["Map auth.", "  "] }, refusal: "invalid `steps`" },
	])("refuses $label", async ({ params, refusal }) => {
		expect(await executeText({ ...params, solutionSpace: "c" })).toContain(refusal);
	});

	it("rejects a model override for an ordinary task while modelPolicy.select is off", async () => {
		const schema = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
		});
		const params = {
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "focused inspection",
			model: "anthropic/claude-sonnet-4-5",
		};
		expect(schema(params) instanceof type.errors).toBe(false);
		const scout = loadBundledAgents().find(agent => agent.name === "scout");
		if (!scout) throw new Error("Expected the bundled scout agent");
		expect(await executeText(params, [scout])).toContain("modelPolicy.select: off");
	});

	it("advertises the model menu only while modelPolicy.select is on", async () => {
		const haiku = createMockModel({ provider: "anthropic", id: "claude-haiku-4-5" });
		const gpt = Object.assign(createMockModel({ provider: "openai", id: "gpt-5.5", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig,
		});
		const description = async (mode: string) => {
			mockDiscovery([]);
			const getAll = vi.fn(() => [haiku, gpt]);
			const getAvailable = vi.fn(() => [haiku, gpt]);
			const tool = await TaskTool.create(
				createSession({
					modelRegistry: { getAll, getAvailable },
					settings: {
						"modelPolicy.select": mode,
						modelRoles: { smol: "anthropic/claude-haiku-4-5", slow: "openai/gpt-5.5" },
					},
				}),
			);
			const text = tool.description;
			if (mode === "on") {
				expect(getAll).toHaveBeenCalledTimes(1);
				expect(getAvailable).toHaveBeenCalledTimes(1);
				expect(getAvailable).toHaveBeenCalledWith("chat");
			} else {
				expect(getAll).not.toHaveBeenCalled();
				expect(getAvailable).not.toHaveBeenCalled();
			}
			return text;
		};
		for (const mode of ["off", "eval"]) {
			const text = await description(mode);
			for (const guidance of [
				"`model`: one selector",
				"Pick by the job",
				"exact id",
				"also allowed",
				"anthropic/claude-haiku-4-5",
				"openai/gpt-5.5",
			]) {
				expect(text).not.toContain(guidance);
			}
		}
		const text = await description("on");
		expect(text).toContain("`model`: one selector");
		expect(text).toContain(
			"Pick by the job:\n- `@smol` `anthropic/claude-haiku-4-5`\n- `@slow` `openai/gpt-5.5`\nOr an exact id: `anthropic/claude-haiku-4-5`, `openai/gpt-5.5` (low|medium|high).\nYour own current model and the selected bundled/user agent's configured model are also allowed.\n",
		);
		expect(text).toContain("Anything else is refused, never substituted.");
		expect(text).not.toContain("logged as a model policy violation");
		expect(text).not.toContain("no roles, arrays");
	});

	it("omits kind roles, role aliases, and default/inherit selectors from the model menu", async () => {
		mockDiscovery([]);
		const tool = await TaskTool.create(
			createSession({
				settings: {
					"modelPolicy.select": "on",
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
		const text = tool.description;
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
			"`@useDefaultHigh`",
			"`@inheritedLow`",
			"`pi/slow`",
			"`*`",
			"`default`",
			"`inherit`",
			"`default:high`",
			"`inherit:low`",
		]) {
			expect(text).not.toContain(omitted);
		}
	});

	it("lists available exact role grants with levels, but omits globs", async () => {
		mockDiscovery([]);
		const first = createMockModel({ id: "first" });
		const second = Object.assign(createMockModel({ id: "second", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig,
		});
		const expanded = createMockModel({ id: "registry-expanded", reasoning: true });
		const unavailable = createMockModel({ id: "unavailable" });
		const unapproved = createMockModel({ provider: "other", id: "unapproved" });
		const catalog = [unavailable, second, expanded, unapproved, first];
		const available = [second, expanded, unapproved, first];
		const getAll = vi.fn(() => catalog);
		const getAvailable = vi.fn(() => available);
		const session = createSession({
			modelRegistry: { getAll, getAvailable },
			settings: {
				"modelPolicy.select": "on",
				modelRoles: { review: " mock/second:high, mock/*, mock/first, mock/* ", fast: "mock/second" },
			},
		});
		const tool = await TaskTool.create(session);
		const text = tool.description;
		expect(getAll).toHaveBeenCalledTimes(1);
		expect(getAvailable).toHaveBeenCalledTimes(1);
		expect(getAvailable).toHaveBeenCalledWith("chat");
		expect(text).toContain(
			"Pick by the job:\n- `@review` `mock/second:high, mock/first`\n- `@fast` `mock/second`\nOr an exact id: `mock/first`, `mock/second` (low|high).\n",
		);
		expect(text).not.toContain("mock/*");
		expect(text).toContain("no globs or partial ids");
		expect(text).not.toContain("mock/registry-expanded");
		expect(text).not.toContain("mock/unavailable");
		expect(text).not.toContain("other/unapproved");
		expect(text).not.toContain("` ()");
		expect(tool.description).toBe(text);
		expect(getAll).toHaveBeenCalledTimes(2);
		expect(getAvailable).toHaveBeenCalledTimes(1);
	});

	it("caps concrete models at 30 and counts the omitted ones", async () => {
		mockDiscovery([]);
		const models = Array.from({ length: 32 }, (_, index) =>
			createMockModel({ id: `worker-${String(index).padStart(2, "0")}` }),
		);
		const session = createSession({
			modelRegistry: { getAll: () => [...models].reverse(), getAvailable: () => [...models].reverse() },
			settings: { "modelPolicy.select": "on", modelRoles: { review: models.map(model => `mock/${model.id}`) } },
		});
		const text = (await TaskTool.create(session)).description;
		const listed = models
			.slice(0, 30)
			.map(model => `\`mock/${model.id}\``)
			.join(", ");
		expect(text).toContain(`Or an exact id: ${listed}, and 2 more.\n`);
		const concreteModels = text.split("Or an exact id: ")[1]?.split("\n")[0];
		expect(concreteModels).not.toContain("mock/worker-30");
		expect(concreteModels).not.toContain("mock/worker-31");
	});

	it("advertises a bare role's resolved exact model selector", async () => {
		mockDiscovery([]);
		const model = createMockModel({ id: "target" });
		const session = createSession({
			settings: { "modelPolicy.select": "on", modelRoles: { review: "target" } },
			modelRegistry: { getAll: () => [model], getAvailable: () => [model] },
		});
		const text = (await TaskTool.create(session)).description;
		expect(text).toContain("- `@review` `mock/target`\n");
		expect(text).toContain("Or an exact id: `mock/target`.\n");
		expect(text).not.toContain("`target`");
	});

	it("advertises no configured role models without falling back to built-in defaults", async () => {
		mockDiscovery([]);
		const text = (await TaskTool.create(createSession({ settings: { "modelPolicy.select": "on", modelRoles: {} } })))
			.description;
		expect(text).not.toContain("Pick by the job");
		expect(text).not.toContain("exact id:");
		expect(text).toContain(
			"Your own current model and the selected bundled/user agent's configured model are also allowed.",
		);
	});

	it("offers the caller's own model only when one selector can name it", async () => {
		mockDiscovery([]);
		const ownModel = createMockModel({ id: "own" });
		const multiRouteModel = {
			...ownModel,
			compat: { openRouterRouting: { only: ["anthropic", "google-vertex"] } },
		} as unknown as Model;
		const description = async (activeModel: Model) => {
			const session = createSession({
				settings: { "modelPolicy.select": "on", modelRoles: {} },
			});
			Object.assign(session, { getActiveModel: () => activeModel });
			return (await TaskTool.create(session)).description;
		};
		expect(await description(ownModel)).toContain("Your own current model");
		expect(await description(multiRouteModel)).not.toContain("Your own current model");
	});

	it("refreshes roles and discovered models while keeping the gate live", async () => {
		mockDiscovery([]);
		const original = createMockModel({ id: "original" });
		const replacement = createMockModel({ id: "replacement" });
		const discovered = createMockModel({ id: "replacement-discovered" });
		let catalog = [original];
		let available = [original];
		const getAll = vi.fn(() => catalog);
		const getAvailable = vi.fn(() => available);
		const session = createSession({
			modelRegistry: { getAll, getAvailable },
			settings: {
				"modelPolicy.select": "on",
				modelRoles: { smol: "mock/original" },
			},
		});
		const tool = await TaskTool.create(session);
		const initial = tool.description;
		expect(initial).toContain("Or an exact id: `mock/original`.\n");
		expect(getAvailable).toHaveBeenCalledTimes(1);
		expect(tool.description).toBe(initial);
		expect(getAvailable).toHaveBeenCalledTimes(1);

		catalog = [original, replacement, discovered];
		available = [discovered, replacement];
		session.settings.overrideModelRoles({ smol: null, review: "mock/replacement,mock/replacement-discovered" });
		const updated = tool.description;
		expect(updated).toContain("Or an exact id: `mock/replacement`, `mock/replacement-discovered`.\n");
		expect(updated).not.toContain("mock/original");
		expect(getAvailable).toHaveBeenCalledTimes(2);

		// Discovery can change independently of the settings.
		catalog = [original, replacement];
		available = [replacement];
		expect(tool.description).toContain("Or an exact id: `mock/replacement`.\n");
		cfgModelPolicySelect.override(session.settings, "off");
		expect(tool.description).not.toContain("exact id:");
		cfgModelPolicySelect.override(session.settings, "on");
		expect(tool.description).toContain("Or an exact id: `mock/replacement`.\n");
	});

	it("states the fallback rule that modelPolicy.fallback selects", async () => {
		const description = async (fallbacks: string) => {
			mockDiscovery([]);
			const settings = { "modelPolicy.select": "on", "modelPolicy.fallback": fallbacks };
			return (await TaskTool.create(createSession({ settings }))).description;
		};
		const fallback = "An unavailable pick may move to a fallback inside the policy;";
		expect(await description("off")).not.toContain(fallback);
		expect(await description("off")).toContain("Anything else is refused, never substituted.");
		expect(await description("within-policy")).toContain(fallback);
	});

	describe("with a configured model policy", () => {
		const policySettings = (overrides: Record<string, unknown> = {}, roles: Record<string, string> = {}) => ({
			modelPolicy: {
				mode: "report",
				models: {
					"anthropic/claude-opus-5-5": ["low", "medium", "high"],
					"bifrost/vendor/sample-reasoner:free": ["max"],
					"openai/gpt-5.5": ["high"],
					"mock/override": [],
				},
				guide: { task: "code that ships", cyber: "security research", outside: "off-policy work" },
				fallback: "within-policy",
				select: "on",
				...overrides,
			},
			modelRoles: {
				task: "anthropic/claude-opus-5-5:medium",
				cyber: "bifrost/vendor/sample-reasoner:free:max",
				outside: "mock/elsewhere",
				...roles,
			},
			"task.agentModelOverrides": { scout: "mock/override" },
		});
		const description = async (settings: Record<string, unknown>) => {
			mockDiscovery([]);
			return (await TaskTool.create(createSession({ settings }))).description;
		};

		it("lists the guide's roles at their configured values with their use notes", async () => {
			const text = await description(policySettings());
			expect(text).toContain(
				"Pick by the job (same names on every machine):\n- `@task` `anthropic/claude-opus-5-5:medium`: code that ships\n- `@cyber` `bifrost/vendor/sample-reasoner:free:max`: security research\n",
			);
			// The value comes from the operator's config, not the prompt text.
			const edited = await description(policySettings({}, { task: "anthropic/claude-opus-5-5:high" }));
			expect(edited).toContain("- `@task` `anthropic/claude-opus-5-5:high`: code that ships\n");
			expect(edited).not.toContain("claude-opus-5-5:medium");
		});

		it("hints that any in-policy exact id is accepted without enumerating the policy", async () => {
			const text = await description(policySettings());
			// The menu lists roles plus a hint; enumerating 4.5k policy ids would be unusable prompt weight.
			expect(text).toContain("Any exact model policy id with an allowed level is also accepted.\n");
			expect(text).not.toContain("Or an exact id with an allowed level:");
			expect(text).not.toContain("`openai/gpt-5.5`");
			expect(text).not.toContain("`@outside`");
			expect(text).not.toContain("mock/elsewhere");
			expect(text).not.toContain("`mock/override`");
			expect(text).not.toContain("Your own current model");
			expect(text).toContain("An unavailable pick may move to a fallback inside the policy;");
		});

		it("states report and enforce modes", async () => {
			const report = await description(policySettings());
			expect(report).toContain("Stay inside this menu: anything else is logged as a model policy violation.");
			expect(report).not.toContain("Anything else is refused, never substituted.");
			const enforce = await description(policySettings({ mode: "enforce", fallback: "off" }));
			expect(enforce).toContain("Anything else is refused, never substituted. The result's `<model>` line");
			expect(enforce).not.toContain("logged as a model policy violation");
			expect(enforce).not.toContain("An unavailable pick may move to a fallback");
		});
	});

	it("declares `model` as a candidate list only while modelPolicy.select accepts task calls", () => {
		const params = { agent: "scout", task: "Map.", solutionSpace: "focused", model: ["@review", "p/m"] };
		const fixed = getTaskSchema({ isolationEnabled: false, batchEnabled: false });
		const perCall = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			perCallModel: true,
		});
		expect(fixed(params) instanceof type.errors).toBe(true);
		expect(perCall(params) instanceof type.errors).toBe(false);
		expect(JSON.stringify(perCall.toJsonSchema())).toContain('"model":{"anyOf"');
	});
});

describe("explicit task image locator schema", () => {
	for (const isolationEnabled of [false, true]) {
		for (const batchEnabled of [false, true]) {
			it(`keeps images per spawn (isolation=${isolationEnabled}, batch=${batchEnabled})`, () => {
				const item = {
					task: "Inspect the selected image",
					solutionSpace: "one image",
					images: ["attachment://2", "https://example.test/photo.png"],
				};
				const schema = getTaskSchema({ isolationEnabled, batchEnabled, defaultAgent: "worker" });
				const parsed = schema(batchEnabled ? { context: "Shared text", tasks: [item] } : item);
				expect(parsed instanceof type.errors).toBe(false);
				if (parsed instanceof type.errors) throw new Error(parsed.summary);
				expect(parsed).toEqual(
					batchEnabled
						? { context: "Shared text", tasks: [{ ...item, agent: "worker" }] }
						: { ...item, agent: "worker" },
				);
			});
		}
	}

	it("strips batch-container images and rejects non-string image locators", () => {
		const schema = getTaskSchema({ isolationEnabled: false, batchEnabled: true });
		const parsed = schema({
			context: "Shared text",
			images: ["attachment://1"],
			tasks: [{ task: "Inspect", solutionSpace: "one image" }],
		});
		expect(parsed instanceof type.errors).toBe(false);
		expect(parsed).not.toHaveProperty("images");
		expect(
			taskSchema({
				task: "Inspect",
				solutionSpace: "one image",
				images: [42],
			}) instanceof type.errors,
		).toBe(true);
	});

	it.each([
		["permissive (default)", undefined, "default permissive"],
		["strict", "strict", "default strict"],
	] as const)("tells the model that subagents of a %s session inherit its schemaMode", async (_label, mode, line) => {
		mockDiscovery([]);
		const session = createSession({ settings: { "task.structured": true } });
		session.outputSchemaMode = mode;
		expect((await TaskTool.create(session)).description).toContain(line);
	});
});
