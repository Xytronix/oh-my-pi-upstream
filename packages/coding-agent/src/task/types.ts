import { type BaseType, type } from "@oh-my-pi/omptype";
import { type Usage } from "@oh-my-pi/pi-ai";
import type { AgentProgress, AgentSource, SingleResult } from "./task-details";
export { TASK_SUBAGENT_PROGRESS_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "./session-observer-registry";
export type { SubagentProgressPayload, SubagentLifecyclePayload, SubagentRunEnd } from "./session-observer-registry";
import { $env } from "@oh-my-pi/pi-utils";

import type { ServiceTierInheritSettingValue } from "../config/service-tier";
import type { AgentSessionEvent } from "../session/agent-session";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

export type { AgentProgress, AgentSource, SingleResult, TaskItem, TaskParams } from "./task-details";
export { LABEL_MAX, oneLineLabel } from "./task-details";

/**
 * Enforcement policy for a structured subagent output schema.
 *
 * `permissive` preserves legacy retry-budget overrides; `strict` turns every
 * invalid final payload, including an exhausted retry override, into a failed
 * `schema_violation` result.
 */
export type StructuredSubagentSchemaMode = "permissive" | "strict";

/** Origin of the schema selected for a structured subagent invocation. */
export type StructuredSubagentSchemaSource = "caller" | "agent" | "session" | "none";

/** Final validation state of a structured subagent invocation. */
export type StructuredSubagentValidationStatus = "valid" | "invalid" | "unavailable";

/**
 * Parsed structured completion and its schema-validation metadata.
 *
 * `data` is present whenever a payload could be assembled or parsed, even when
 * strict validation rejects it. `error` explains unavailable or invalid
 * validation without requiring consumers to parse presentation text.
 */
export interface StructuredSubagentOutput {
	source: StructuredSubagentSchemaSource;
	mode: StructuredSubagentSchemaMode;
	status: StructuredSubagentValidationStatus;
	data?: unknown;
	error?: string;
}

const parseNumber = (value: string | undefined, defaultValue: number): number => {
	if (value) {
		try {
			const number = Number.parseInt(value, 10);
			if (!Number.isNaN(number) && number > 0) {
				return number;
			}
		} catch {}
	}
	return defaultValue;
};

/** Maximum output bytes per agent */
export const MAX_OUTPUT_BYTES = parseNumber($env.PI_TASK_MAX_OUTPUT_BYTES, 500_000);

/** Maximum output lines per agent */
export const MAX_OUTPUT_LINES = parseNumber($env.PI_TASK_MAX_OUTPUT_LINES, 5000);

/** EventBus channel for raw subagent events */
export const TASK_SUBAGENT_EVENT_CHANNEL = "task:subagent:event";

/** Payload emitted on TASK_SUBAGENT_EVENT_CHANNEL */
export interface SubagentEventPayload {
	id: string;
	event: AgentSessionEvent;
}

// Keep this explicit: ArkType serializes `unknown` as a boolean subschema, which llama.cpp grammars reject.
const outputSchemaInputSchema = type("object | boolean | string | null");
// Opt-in typed worker report (`src/worker-result.ts`); replaces `outputSchema` for the spawn.
const workerResultInputSchema = type('"status" | "lean4"');

export const taskItemSchema = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"workerResult?": workerResultInputSchema,
	"images?": "string[]",
	"tools?": "string[]",
	"model?": "string",
	"fallback?": '"none"',
	"wake?": '"each" | "all"',
	"+": "reject",
});
const taskItemSchemaIsolated = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"workerResult?": workerResultInputSchema,
	"images?": "string[]",
	"tools?": "string[]",
	"model?": "string",
	"fallback?": '"none"',
	"isolated?": "boolean",
	"wake?": '"each" | "all"',
	"+": "reject",
});

export const taskSchema = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"workerResult?": workerResultInputSchema,
	"images?": "string[]",
	"tools?": "string[]",
	"model?": "string",
	"fallback?": '"none"',
	"isolated?": "boolean",
	"deliver?": '"now" | "idle"',
	"+": "reject",
});
const taskSchemaNoIsolation = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"workerResult?": workerResultInputSchema,
	"images?": "string[]",
	"tools?": "string[]",
	"model?": "string",
	"fallback?": '"none"',
	"deliver?": '"now" | "idle"',
	"+": "reject",
});
function guardBatchAgent(schema: BaseType): BaseType {
	// Inspect the input before undeclared-key rejection so a misplaced agent gets actionable guidance.
	return schema.in
		.onUndeclaredKey("ignore")
		.narrow((params, ctx) => {
			if (params !== null && typeof params === "object" && Object.hasOwn(params, "agent")) {
				return ctx.reject("a batch with `agent` specified in `tasks[].agent`, not at the top level");
			}
			return true;
		})
		.pipe(schema);
}

const taskSchemaBatch = guardBatchAgent(
	type.raw({
		context: "string",
		"wake?": '"each" | "all"',
		"deliver?": '"now" | "idle"',
		tasks: taskItemSchemaIsolated.array(),
		"+": "reject",
	}),
);
const taskSchemaBatchNoIsolation = guardBatchAgent(
	type.raw({
		context: "string",
		"wake?": '"each" | "all"',
		"deliver?": '"now" | "idle"',
		tasks: taskItemSchema.array(),
		"+": "reject",
	}),
);
const ALL_TASK_SCHEMAS = [taskSchema, taskSchemaNoIsolation, taskSchemaBatch, taskSchemaBatchNoIsolation] as const;

type DynamicTaskSchema = (typeof ALL_TASK_SCHEMAS)[number];
export type TaskSchema = typeof taskSchema;
/** Active task tool parameter schema for the current isolation / batch flags */
export type TaskToolSchemaInstance = DynamicTaskSchema | BaseType;

const TASK_AGENT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const taskSchemaCache = new Map<string, BaseType>();

function taskAgentSchemaRule(defaultAgent: string): string {
	const trimmed = defaultAgent.trim();
	if (TASK_AGENT_NAME_PATTERN.test(trimmed)) {
		return `string = '${trimmed}'`;
	}
	return "string";
}

function createTaskSchema(options: {
	isolationEnabled: boolean;
	batchEnabled: boolean;
	defaultAgent: string;
	evalToolsEnabled: boolean;
	structured: boolean;
	steps: boolean;
	perCallModel: boolean;
}): BaseType {
	const agent = taskAgentSchemaRule(options.defaultAgent);
	const taskFields = options.steps ? { steps: "string[]" } : { task: "string" };
	const schemaFields = options.structured
		? { "outputSchema?": outputSchemaInputSchema, "schemaMode?": '"permissive" | "strict"' }
		: {};
	// Declared regardless of `task.structured`: the opt-in forces its own strict result contract.
	const workerResultField = { "workerResult?": workerResultInputSchema };
	const toolsField = options.evalToolsEnabled ? { "tools?": "string[]" } : {};
	// Keep `model` declared even when disabled so preflight can explain the setting.
	// Widen it to a list only when task calls accept per-call models.
	const modelFields = { "model?": options.perCallModel ? "string | string[]" : "string" };
	// `fallback` stays declared for every shape: "none" pins a spawn to its resolved
	// primary even when no `model` selector is given.
	const fallbackField = { "fallback?": '"none"' };
	// Waves only exist across the items of one call, so the single-spawn
	// forms omit the field entirely (`"all"` would be a dead `"each"`).
	const wakeField = { "wake?": '"each" | "all"' };
	const deliverField = { "deliver?": '"now" | "idle"' };
	if (options.batchEnabled) {
		if (options.isolationEnabled) {
			const item = type.raw({
				"name?": "string",
				agent,
				...taskFields,
				solutionSpace: "string",
				...schemaFields,
				...workerResultField,
				"images?": "string[]",
				...toolsField,
				...modelFields,
				...fallbackField,
				"isolated?": "boolean",
				...wakeField,
				"+": "reject",
			});
			return guardBatchAgent(
				type.raw({
					context: "string",
					...wakeField,
					...deliverField,
					tasks: item.array(),
					"+": "reject",
				}),
			);
		}
		const item = type.raw({
			"name?": "string",
			agent,
			...taskFields,
			solutionSpace: "string",
			...schemaFields,
			...workerResultField,
			"images?": "string[]",
			...toolsField,
			...modelFields,
			...fallbackField,
			...wakeField,
			"+": "reject",
		});
		return guardBatchAgent(
			type.raw({
				context: "string",
				...wakeField,
				...deliverField,
				tasks: item.array(),
				"+": "reject",
			}),
		);
	}
	if (options.isolationEnabled) {
		return type.raw({
			"name?": "string",
			agent,
			...taskFields,
			solutionSpace: "string",
			...schemaFields,
			...workerResultField,
			"images?": "string[]",
			...toolsField,
			...modelFields,
			...fallbackField,
			"isolated?": "boolean",
			...deliverField,
			"+": "reject",
		});
	}
	return type.raw({
		"name?": "string",
		agent,
		...taskFields,
		solutionSpace: "string",
		...schemaFields,
		...workerResultField,
		"images?": "string[]",
		...toolsField,
		...modelFields,
		...fallbackField,
		...deliverField,
		"+": "reject",
	});
}

/** Build the task wire schema for the current settings and spawn policy. */
export function getTaskSchema(options: {
	isolationEnabled: boolean;
	batchEnabled: boolean;
	/** Ignored legacy option; thinking levels are selected through model selectors. */
	effortEnabled?: boolean;
	/** Advertise the `tools` field for eval-defined tools (`eval.tools.enabled`, default on). */
	evalToolsEnabled?: boolean;
	/** Advertise `outputSchema`/`schemaMode` (`task.structured`); default on. */
	structured?: boolean;
	/** Advertise `steps` instead of `task` (`task.steps`); default off. */
	steps?: boolean;
	defaultAgent?: string;
	/** `modelPolicy.select` accepts `model` on task calls: declare it as one selector or an ordered list. */
	perCallModel?: boolean;
}): TaskToolSchemaInstance {
	const defaultAgent = options.defaultAgent ?? "task";
	const evalToolsEnabled = options.evalToolsEnabled ?? true;
	const structured = options.structured ?? true;
	const steps = options.steps ?? false;
	const perCallModel = options.perCallModel ?? false;
	if (defaultAgent === "task" && evalToolsEnabled && structured && !steps && !perCallModel) {
		if (options.batchEnabled) return options.isolationEnabled ? taskSchemaBatch : taskSchemaBatchNoIsolation;
		return options.isolationEnabled ? taskSchema : taskSchemaNoIsolation;
	}
	const key = `${options.isolationEnabled ? "iso" : "flat"}:${options.batchEnabled ? "batch" : "single"}:${evalToolsEnabled ? "tools" : "notools"}:${structured ? "structured" : "prose"}:${steps ? "steps" : "task"}:${perCallModel ? "percall" : "fixed"}:${defaultAgent}`;
	const cached = taskSchemaCache.get(key);
	if (cached) return cached;
	const schema = createTaskSchema({
		isolationEnabled: options.isolationEnabled,
		batchEnabled: options.batchEnabled,
		steps,
		evalToolsEnabled,
		structured,
		defaultAgent,
		perCallModel,
	});
	taskSchemaCache.set(key, schema);
	return schema;
}

/**
 * Whether an agent at `taskDepth` may still spawn children — i.e. it currently
 * holds the `task` tool. Mirrors the task-tool availability gate;
 * `maxRecursionDepth < 0` disables the cap entirely.
 */
export function canSpawnAtDepth(maxRecursionDepth: number, taskDepth: number): boolean {
	return maxRecursionDepth < 0 || taskDepth < maxRecursionDepth;
}

/** Agent definition (bundled or discovered) */
export interface AgentDefinition {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	spawns?: string[] | "*";
	/**
	 * MCP servers (names as configured) whose tools, instructions and resources spawned sessions see,
	 * narrowed by the spawner's own. Absent = every server the spawner sees; empty = none.
	 */
	mcp?: string[];
	model?: string[];
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Service tier the user tagged on a model mention (`^model:fast`); outranks `task.agentServiceTierOverrides`. */
	serviceTier?: ServiceTierInheritSettingValue;
	output?: unknown;
	blocking?: boolean;
	/** `true` = task spawns keep this agent's `output` schema, and with it the `yield` tool, even when `task.structured` is off. */
	structured?: boolean;
	autoloadSkills?: string[];
	/**
	 * Allowlist of parent skills this agent's subagents receive: exact names or `Bun.Glob` patterns, matched like
	 * `skills.includeSkills`. Absent = every parent skill; empty = none. `autoloadSkills` load regardless, unlisted.
	 */
	skills?: string[];
	/** When `false`, the agent's `read` tool returns verbatim file content instead of structural summaries. */
	readSummarize?: boolean;
	/** When `false`, spawned sessions get no memory recall, memory tools, or autolearn, so they neither read nor write the memory bank. */
	memory?: boolean;
	/** Prewalk hand-off for the spawned session: `true` = switch to the default prewalk target at the first edit/write, string = custom target model pattern. */
	prewalk?: boolean | string;
	/** Advisor for spawned sessions of this agent: `true` = advise with the default advisor-role model, string = advise with that model pattern (optional `:level` suffix). Absent/`false` = no advisor. */
	advisor?: boolean | string;
	source: AgentSource;
	filePath?: string;
}

/** Details extracted from a subagent `yield` tool call for final-result assembly and task rendering. */
export interface YieldItem {
	data?: unknown;
	status?: "success" | "aborted";
	error?: string;
	/** A string label is terminal; a non-empty array of labels is incremental. */
	type?: string | string[];
	/** True when an incremental workpool yield completed every item in its batch. */
	complete?: boolean;
	/**
	 * Set by the in-tool yield validator when it exhausted its retry budget and
	 * accepted schema-invalid data anyway. The executor preserves that override
	 * during post-mortem validation.
	 */
	schemaOverridden?: boolean;
}

/** Tool details for TUI rendering */
export interface TaskToolDetails {
	projectAgentsDir: string | null;
	results: SingleResult[];
	totalDurationMs: number;
	/** Aggregated usage across all subagents. */
	usage?: Usage;
	outputPaths?: string[];
	progress?: AgentProgress[];
	async?: {
		state: "running" | "completed" | "failed";
		jobId: string;
		type: "task";
	};
}
