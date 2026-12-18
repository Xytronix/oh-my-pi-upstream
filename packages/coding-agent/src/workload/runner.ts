/**
 * Workload execution: turn a validated {@link WorkloadSpec} into subagent
 * spawns and shell gates, wave by wave.
 *
 * The engine owns no agent machinery of its own. Steps that spawn go through
 * `runStructuredSubagent` — the same path the `task` tool and the eval
 * `agent()` bridge use — so per-step `model`/`effort`/`agent`/`isolated` are
 * resolved through the shared spawn path. A workload's `model` is host-provided.
 * Fan-out reuses `mapWithConcurrencyLimitAllSettled`; the parent session is
 * bootstrapped the way `omp cleanse` does it. With `OMP_WORKLOAD_SPAWN=supervisor`
 * agent steps instead become linked Supervisor jobs (`./supervisor`), observable
 * from the session that launched the workload.
 */
import * as path from "node:path";
import { getProjectDir, logger, ptree } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { formatModelString, resolveModelFromSettings } from "../config/model-resolver";
import { Settings } from "../config/settings";
import {
	resolveFeatureConfig,
	type DecisionBackend,
	type DecisionEntryContext,
	type DecisionProvenance,
	type DecisionReasonCode,
} from "../decision";
import { decideWorkloadBranch, workloadBranchSnapshot } from "../decision/workload-branch";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { discoverAuthStorage } from "../sdk";
import { SessionManager } from "../session/session-manager";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import { runStructuredSubagent, StructuredSubagentError } from "../task/structured-subagent";
import type { ToolSession } from "../tools";
import { EventBus } from "../utils/event-bus";
import type { WorkloadSpec, WorkloadStep } from "./spec";
import { type TemplateScope, type WorkloadStepOutput, interpolate, resolveReference } from "./template";
import {
	resolveWorkloadSupervisor,
	runSupervisorAgentStep,
	WORKLOAD_SPAWN_ENV,
	type WorkloadSupervisorDispatch,
	type WorkloadSupervisorOverrides,
} from "./supervisor";
/** The decision outcome retained in reports and the workload ledger. */
export interface WorkloadDecisionReport {
	choice: string;
	reason: DecisionReasonCode;
	applied: boolean;
	decisionId?: string;
	provenance?: DecisionProvenance;
}

/** One attempt's observable outcome, before it becomes template scope. */
interface StepAttempt {
	ok: boolean;
	/** Yielded text, parsed structured data, or a declared branch result. */
	output?: unknown;
	stdout?: string;
	exitCode?: number;
	error?: string;
	durationMs: number;
	/** Resolved `provider/model[:level]` actually used, for the ledger. */
	resolvedModel?: string;
	tokens?: number;
	decision?: WorkloadDecisionReport;
}

/** Terminal state of one step, as reported and persisted. */
export interface WorkloadStepReport {
	id: string;
	status: "ok" | "failed" | "skipped";
	/** `prompt` steps spawn; `run` steps execute argv; `decide` steps select a branch. */
	kind: "agent" | "shell" | "decision";
	attempts: number;
	durationMs: number;
	/** Number of fan-out items for a `for_each` step. */
	items?: number;
	resolvedModel?: string;
	tokens?: number;
	error?: string;
	/** Why the step never ran, when `status === "skipped"`. */
	skipReason?: string;
	/** True only for an unselected conditional branch; it does not fail a run. */
	intentional?: boolean;
	decision?: WorkloadDecisionReport;
}
export interface WorkloadRunOptions {
	cwd?: string;
	/** Overrides every step's `concurrency`. */
	concurrency?: number;
	signal?: AbortSignal;
	/** DI seam for isolated workload tests; runtime callers use Settings.init. */
	settings?: Settings;
	/** DI seam for decision tests; normal runs resolve the configured backend. */
	decisionBackend?: DecisionBackend;
	/** Progress sink; the CLI renders these as they arrive. */
	onEvent?: (event: WorkloadRunEvent) => void;
	/** Launch environment holding the dispatch contract (`OMP_WORKLOAD_SPAWN`, …); defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** DI seam for Supervisor dispatch tests: transport and poll cadence. */
	supervisor?: WorkloadSupervisorOverrides;
}

export interface WorkloadRunResult {
	name: string;
	runId: string;
	status: "ok" | "failed";
	steps: WorkloadStepReport[];
	durationMs: number;
	/** Absolute path of the persisted run ledger, when a session was created. */
	ledgerPath?: string;
	sessionFile?: string;
}

export type WorkloadRunEvent =
	| { kind: "wave"; index: number; total: number; steps: string[] }
	| { kind: "step-start"; id: string; description?: string; items?: number; model?: string }
	| { kind: "step-end"; report: WorkloadStepReport };

/**
 * Create the parent session that owns every spawn of the run. Mirrors
 * `createCleanseAgentRuntime`: a persisted session so subagent transcripts,
 * artifacts, and `local://` handoffs land somewhere inspectable afterwards.
 */
interface WorkloadBootstrap {
	session?: ToolSession;
	sessionFile: string;
	sessionManager: SessionManager;
	modelRegistry?: ModelRegistry;
	authStorage?: ToolSession["authStorage"];
}

async function createWorkloadSession(spec: WorkloadSpec, cwd: string): Promise<WorkloadBootstrap> {
	const sessionManager = SessionManager.create(cwd);
	try {
		await sessionManager.setSessionName(`Workload ${spec.name}`, "auto");
		sessionManager.appendCustomEntry("workload", { status: "running", name: spec.name, source: spec.sourcePath });
		await sessionManager.ensureOnDisk();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Workload session could not be persisted");
		return { sessionFile, sessionManager };
	} catch (error) {
		await sessionManager.close();
		throw error;
	}
}

/** Resolve chat credentials only once a selected step actually needs an agent. */
async function createWorkloadAgent(
	bootstrap: WorkloadBootstrap,
	cwd: string,
	settings: Settings,
	modelRegistry: ModelRegistry,
	authStorage: NonNullable<ToolSession["authStorage"]>,
): Promise<ToolSession> {
	await modelRegistry.refresh();
	const activeModel = resolveModelFromSettings({ settings, availableModels: modelRegistry.getAvailable() });
	if (!activeModel) {
		throw new Error(
			"No model with usable credentials. Run `omp models` to check discovery, or `omp login` to add a provider.",
		);
	}
	const modelSelector = formatModelString(activeModel);
	const { sessionManager, sessionFile } = bootstrap;
	return {
		cwd,
		hasUI: false,
		suppressSpawnAdvisory: true,
		enableLsp: true,
		enableIrc: true,
		enableMCP: false,
		eventBus: new EventBus(),
		getSessionFile: () => sessionFile,
		getSessionId: () => sessionManager.getSessionId(),
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getArtifactManager: () => sessionManager.getArtifactManager(),
		getAgentId: () => MAIN_AGENT_ID,
		getSessionSpawns: () => "*",
		getModelString: () => modelSelector,
		getActiveModelString: () => modelSelector,
		getActiveModel: () => activeModel,
		sessionManager,
		settings,
		authStorage,
		modelRegistry,
	};
}

/**
 * Run one shell gate step. Non-zero exit is a failure the policy then decides
 * on. `output` is the parsed value when stdout is a JSON document, so a shell
 * step can feed `for_each` (a script that lists targets) without a model in
 * the loop; `stdout` always stays the raw text.
 *
 * A spawn that never starts (missing executable, unexecutable file) is a
 * failed attempt rather than a thrown error, so it goes through `retries` and
 * `on_failure` like any non-zero exit. Aborting the run terminates the child's
 * process tree so cancelled shell work stops mutating the workspace.
 */
async function runShellStep(
	step: WorkloadStep,
	scope: TemplateScope,
	cwd: string,
	signal?: AbortSignal,
): Promise<StepAttempt> {
	const argv = (step.run ?? []).map(argument => interpolate(argument, scope));
	const started = Bun.nanoseconds();
	let result: ptree.ExecResult;
	try {
		result = await ptree.exec(argv, { cwd, signal, stderr: "full", allowNonZero: true, allowAbort: true });
	} catch (err) {
		return {
			ok: false,
			durationMs: Math.round((Bun.nanoseconds() - started) / 1_000_000),
			error: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
	const { stdout, stderr } = result;
	if (result.exitError?.aborted) {
		return { ok: false, stdout, durationMs, error: "aborted" };
	}
	const exitCode = result.exitCode ?? 1;
	let output: unknown = stdout;
	const trimmed = stdout.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			output = JSON.parse(trimmed);
		} catch {
			output = stdout;
		}
	}
	return {
		ok: exitCode === 0,
		output,
		stdout,
		exitCode,
		durationMs,
		...(exitCode === 0
			? {}
			: { error: `exit ${exitCode}${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)}` : ""}` }),
	};
}

/** Spawn one subagent for a step (or for one `for_each` item). */
async function runAgentStep(
	step: WorkloadStep,
	scope: TemplateScope,
	session: ToolSession,
	index: number,
	label: string,
	signal?: AbortSignal,
): Promise<StepAttempt> {
	const started = Bun.nanoseconds();
	try {
		const execution = await runStructuredSubagent({
			session,
			invocationKind: "task",
			assignment: interpolate(step.prompt ?? "", scope),
			agent: step.agent,
			...(step.model !== undefined ? { model: step.model } : {}),
			...(step.effort !== undefined ? { effort: step.effort } : {}),
			...(step.outputSchema !== undefined ? { outputSchema: step.outputSchema } : {}),
			...(step.isolated ? { isolation: { requested: true } } : {}),
			identity: { label },
			index,
			keepAlive: false,
			...(signal !== undefined ? { signal } : {}),
		});
		const { result } = execution;
		const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
		const structured = result.structuredOutput;
		// Same success condition as the `task` tool and the eval `agent()`
		// bridge: a capture or merge failure is reported in `result.error` with
		// exit code 0, and must still count as a failed attempt.
		const ok = result.exitCode === 0 && !result.error && !result.aborted;
		return {
			ok,
			output: structured?.data !== undefined ? structured.data : result.output,
			durationMs,
			...(result.resolvedModel !== undefined ? { resolvedModel: result.resolvedModel } : {}),
			...(result.tokens !== undefined ? { tokens: result.tokens } : {}),
			...(ok ? {} : { error: result.error ?? result.abortReason ?? `subagent exited ${result.exitCode}` }),
		};
	} catch (err) {
		const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
		const message = err instanceof StructuredSubagentError || err instanceof Error ? err.message : String(err);
		return { ok: false, durationMs, error: message };
	}
}

/** Dispatch one agent step (or `for_each` item) as a linked Supervisor job instead of an in-process subagent. */
async function runDispatchedAgentStep(
	step: WorkloadStep,
	scope: TemplateScope,
	supervisor: WorkloadSupervisorDispatch,
	context: StepExecutionContext,
	label: string,
): Promise<StepAttempt> {
	let assignment: string;
	try {
		assignment = interpolate(step.prompt ?? "", scope);
	} catch (err) {
		return { ok: false, durationMs: 0, error: err instanceof Error ? err.message : String(err) };
	}
	return runSupervisorAgentStep(supervisor, {
		assignment,
		agent: step.agent,
		...(step.model !== undefined ? { model: step.model } : {}),
		...(step.effort !== undefined ? { effort: step.effort } : {}),
		...(context.modelRegistry ? { modelRegistry: context.modelRegistry } : {}),
		...(step.outputSchema !== undefined ? { outputSchema: step.outputSchema } : {}),
		label,
		workloadName: context.workloadName,
		cwd: context.cwd,
		sessionId: context.sessionId,
		...(context.signal !== undefined ? { signal: context.signal } : {}),
	});
}
interface StepExecutionContext {
	session?: ToolSession;
	sessionManager?: SessionManager;
	modelRegistry?: ModelRegistry;
	decisionBackend?: DecisionBackend;
	sessionId: string;
	runId: string;
	workloadName: string;
	/** Set when agent steps dispatch through Supervisor (`OMP_WORKLOAD_SPAWN=supervisor`). */
	supervisor?: WorkloadSupervisorDispatch;
	generation: number;
	settings: Settings;
	cwd: string;
	concurrency: number;
	signal?: AbortSignal;
	index: number;
}

/** Run one interpolated, bounded decision step; it never receives executable commands. */
async function runDecisionStep(
	step: WorkloadStep,
	scope: TemplateScope,
	context: StepExecutionContext,
): Promise<StepAttempt> {
	const started = Bun.nanoseconds();
	const declaration = step.decide;
	if (!declaration) throw new Error(`Step "${step.id}" is missing its decision declaration`);
	const input = {
		instructions: interpolate(declaration.instructions, scope),
		state: interpolate(declaration.state, scope),
		choices: Object.fromEntries(
			Object.entries(declaration.choices).map(([choice, description]) => [choice, interpolate(description, scope)]),
		),
		fallback: declaration.fallback,
	};
	let decisionId: string | undefined;
	const generation = context.generation;
	const sequence = context.index;
	const entry: DecisionEntryContext = {
		settings: context.settings,
		sessionId: context.sessionId,
		generation,
		sequence,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		signal: context.signal,
		...(context.sessionManager ? { sink: context.sessionManager } : {}),
		...(context.modelRegistry ? { modelRegistry: context.modelRegistry } : {}),
		...(context.decisionBackend ? { backend: context.decisionBackend } : {}),
		onFinished: id => {
			decisionId = id;
		},
		currentSnapshot: () => ({
			...workloadBranchSnapshot(input, { generation, sequence, sessionId: context.sessionId }),
			generation,
			sequence,
		}),
	};
	const decision = await decideWorkloadBranch(input, entry);
	const provenance = decision.outcome.result?.provenance;
	const report: WorkloadDecisionReport = {
		choice: decision.choice,
		reason: decision.reason,
		applied: decision.applied,
		...(decisionId !== undefined ? { decisionId } : {}),
		...(provenance !== undefined ? { provenance } : {}),
	};
	const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
	const output = { choice: decision.choice, reason: decision.reason, applied: decision.applied };
	if (context.signal?.aborted) {
		return {
			ok: false,
			output,
			durationMs,
			decision: report,
			error: "decision cancelled",
		};
	}
	return { ok: true, output, durationMs, decision: report };
}

/**
 * Execute one step, expanding `for_each` into a bounded fan-out and applying
 * `retries`. A fan-out step's `output` is the array of per-item outputs in item
 * order, so a downstream step can consume the whole set.
 */
async function executeStep(
	step: WorkloadStep,
	scope: TemplateScope,
	context: StepExecutionContext,
): Promise<{ report: WorkloadStepReport; output: WorkloadStepOutput }> {
	const kind = step.decide ? "decision" : step.run ? "shell" : "agent";
	const items: unknown[] | undefined = step.forEach ? toFanOutItems(step, scope) : undefined;
	const attemptOnce = async (itemScope: TemplateScope, label: string, index: number): Promise<StepAttempt> => {
		if (step.decide) return runDecisionStep(step, itemScope, context);
		if (step.run) return runShellStep(step, itemScope, context.cwd, context.signal);
		if (context.supervisor) return runDispatchedAgentStep(step, itemScope, context.supervisor, context, label);
		if (!context.session) throw new Error("Workload agent steps require a session");
		return runAgentStep(step, itemScope, context.session, index, label, context.signal);
	};
	const runWithRetries = async (itemScope: TemplateScope, label: string, index: number): Promise<StepAttempt[]> => {
		const attempts: StepAttempt[] = [];
		for (let attempt = 0; attempt <= step.retries; attempt++) {
			const outcome = await attemptOnce(itemScope, attempt === 0 ? label : `${label}-retry${attempt}`, index);
			attempts.push(outcome);
			if (outcome.ok || context.signal?.aborted) break;
		}
		return attempts;
	};

	const started = Bun.nanoseconds();
	if (items === undefined) {
		const attempts = await runWithRetries(scope, step.id, context.index);
		const last = attempts.at(-1);
		const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
		return {
			report: {
				id: step.id,
				status: last?.ok ? "ok" : "failed",
				kind,
				attempts: attempts.length,
				durationMs,
				...(last?.resolvedModel !== undefined ? { resolvedModel: last.resolvedModel } : {}),
				...(last?.tokens !== undefined ? { tokens: last.tokens } : {}),
				...(last?.decision !== undefined ? { decision: last.decision } : {}),
				...(last?.ok ? {} : { error: last?.error ?? "step failed" }),
			},
			output: {
				...(last?.output !== undefined ? { output: last.output } : {}),
				...(last?.stdout !== undefined ? { stdout: last.stdout } : {}),
				...(last?.exitCode !== undefined ? { exitCode: last.exitCode } : {}),
			},
		};
	}

	const settled = await mapWithConcurrencyLimitAllSettled(
		items,
		context.concurrency,
		async (item, itemIndex) =>
			runWithRetries({ ...scope, item, itemIndex }, `${step.id}-${itemIndex + 1}`, context.index + itemIndex),
		context.signal,
	);
	const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
	const outputs: unknown[] = [];
	let failures = 0;
	let attemptCount = 0;
	let tokens = 0;
	let resolvedModel: string | undefined;
	let firstError: string | undefined;
	for (const entry of settled.results) {
		if (entry?.status !== "fulfilled") {
			failures++;
			firstError ??= entry?.status === "rejected" ? String(entry.reason) : "fan-out item never ran";
			outputs.push(undefined);
			continue;
		}
		const attempts = entry.value;
		attemptCount += attempts.length;
		const last = attempts.at(-1);
		outputs.push(last?.output);
		tokens += last?.tokens ?? 0;
		resolvedModel ??= last?.resolvedModel;
		if (!last?.ok) {
			failures++;
			firstError ??= last?.error ?? "fan-out item failed";
		}
	}
	return {
		report: {
			id: step.id,
			status: failures === 0 ? "ok" : "failed",
			kind,
			attempts: attemptCount,
			durationMs,
			items: items.length,
			...(resolvedModel !== undefined ? { resolvedModel } : {}),
			...(tokens > 0 ? { tokens } : {}),
			...(failures === 0 ? {} : { error: `${failures}/${items.length} items failed — ${firstError}` }),
		},
		output: { output: outputs },
	};
}

/** Resolve a `for_each` expression to the list it must fan out over. */
function toFanOutItems(step: WorkloadStep, scope: TemplateScope): unknown[] {
	const value = resolveReference(step.forEach ?? "", scope);
	if (!Array.isArray(value)) {
		throw new Error(
			`Step "${step.id}": \`for_each\` expression ${step.forEach} resolved to ${
				value === undefined ? "nothing" : typeof value
			}, but fan-out needs a list. Give the producing step an \`output_schema\` with an array property.`,
		);
	}
	return value;
}

/**
 * Execute a workload. Steps in one wave run concurrently; a failed step with
 * `on_failure: abort` stops the run and marks everything downstream skipped,
 * while `continue` lets independent branches finish. The ledger is written
 * whether the run passes or fails, so a failure is inspectable.
 */
export async function runWorkload(
	spec: WorkloadSpec,
	args: Record<string, string>,
	options: WorkloadRunOptions = {},
): Promise<WorkloadRunResult> {
	const cwd = options.cwd ?? getProjectDir();
	const settings = options.settings ?? (await Settings.init({ cwd }));
	const supervisor = resolveWorkloadSupervisor(settings, options.env ?? process.env, options.supervisor);
	const isolated = supervisor ? spec.steps.find(step => step.prompt !== undefined && step.isolated) : undefined;
	if (isolated) {
		throw new Error(
			`Step "${isolated.id}" is isolated; ${WORKLOAD_SPAWN_ENV}=supervisor cannot run worktree-isolated steps.`,
		);
	}
	const runId = Bun.randomUUIDv7().slice(0, 8);
	const needsAgent = spec.steps.some(step => step.prompt !== undefined);
	const needsSession = needsAgent || spec.steps.some(step => step.decide !== undefined);
	const started = Bun.nanoseconds();
	const bootstrap = needsSession ? await createWorkloadSession(spec, cwd) : undefined;
	const sessionId = bootstrap?.sessionManager.getSessionId() ?? `workload:${runId}`;
	const stepsById: Record<string, WorkloadStep> = {};
	for (const step of spec.steps) stepsById[step.id] = step;
	const scope: TemplateScope = { args, steps: {} };
	const reports: WorkloadStepReport[] = [];
	let aborted = false;
	let spawnIndex = 0;

	const stepKind = (step: WorkloadStep): WorkloadStepReport["kind"] =>
		step.decide ? "decision" : step.run ? "shell" : "agent";
	try {
		for (const [waveIndex, wave] of spec.waves.entries()) {
			if (aborted) {
				for (const id of wave) {
					reports.push({
						id,
						status: "skipped",
						kind: stepKind(stepsById[id]!),
						attempts: 0,
						durationMs: 0,
						skipReason: "an earlier step failed with on_failure: abort",
					});
				}
				continue;
			}
			options.onEvent?.({ kind: "wave", index: waveIndex + 1, total: spec.waves.length, steps: wave });
			const runnable: WorkloadStep[] = [];
			for (const id of wave) {
				const step = stepsById[id];
				if (!step) continue;
				const unmetNeeds = step.needs
					.map(need => ({ id: need, report: reports.find(report => report.id === need) }))
					.filter(need => need.report?.status !== "ok");
				if (unmetNeeds.length > 0) {
					const intentional = unmetNeeds.every(
						need => need.report?.status === "skipped" && need.report.intentional,
					);
					reports.push({
						id: step.id,
						status: "skipped",
						kind: stepKind(step),
						attempts: 0,
						durationMs: 0,
						skipReason: `needs "${unmetNeeds[0]!.id}", which did not succeed`,
						...(intentional ? { intentional: true } : {}),
					});
					continue;
				}
				if (step.when) {
					const prior = scope.steps[step.when.step]?.output;
					const choice =
						prior !== null && typeof prior === "object" && !Array.isArray(prior)
							? (prior as Record<string, unknown>).choice
							: undefined;
					if (choice !== step.when.is) {
						reports.push({
							id: step.id,
							status: "skipped",
							kind: stepKind(step),
							attempts: 0,
							durationMs: 0,
							skipReason: `condition "${step.when.step}" is not "${step.when.is}"`,
							intentional: true,
						});
						continue;
					}
				}
				runnable.push(step);
			}
			if (runnable.length === 0) continue;
			// Supervisor-dispatched steps run on the destination's credentials, so they need no local agent.
			const selectedAgent = !supervisor && runnable.some(step => step.prompt !== undefined);
			const decisionConfig = resolveFeatureConfig(settings, "workloadBranch");
			const needsJudgmentAuth =
				!options.decisionBackend &&
				runnable.some(step => step.decide !== undefined) &&
				decisionConfig.mode !== "off" &&
				(decisionConfig.backendId === "typesafe" || decisionConfig.backendId === "completion");
			if (bootstrap && (selectedAgent || needsJudgmentAuth)) {
				bootstrap.authStorage ??= await discoverAuthStorage();
				bootstrap.modelRegistry ??= new ModelRegistry(bootstrap.authStorage, undefined, { settings });
				if (selectedAgent && !bootstrap.session) {
					bootstrap.session = await createWorkloadAgent(
						bootstrap,
						cwd,
						settings,
						bootstrap.modelRegistry,
						bootstrap.authStorage,
					);
				} else if (needsJudgmentAuth && decisionConfig.backendId === "completion") {
					await bootstrap.modelRegistry.refresh();
				}
			}
			// Steps within a wave are independent by construction, so they run
			// together; each step's own `concurrency` still bounds its fan-out.
			const waveOutcomes = await mapWithConcurrencyLimitAllSettled(
				runnable,
				runnable.length,
				async step => {
					options.onEvent?.({
						kind: "step-start",
						id: step.id,
						...(step.description !== undefined ? { description: step.description } : {}),
						...(step.model !== undefined ? { model: step.model } : {}),
					});
					const index = spawnIndex;
					spawnIndex += 1024;
					return executeStep(step, scope, {
						...(bootstrap?.session ? { session: bootstrap.session } : {}),
						...(bootstrap ? { sessionManager: bootstrap.sessionManager } : {}),
						...(bootstrap?.modelRegistry ? { modelRegistry: bootstrap.modelRegistry } : {}),
						...(options.decisionBackend ? { decisionBackend: options.decisionBackend } : {}),
						sessionId,
						runId,
						workloadName: spec.name,
						...(supervisor ? { supervisor } : {}),
						generation: waveIndex + 1,
						cwd,
						settings,
						concurrency: options.concurrency ?? step.concurrency,
						...(options.signal !== undefined ? { signal: options.signal } : {}),
						index,
					});
				},
				options.signal,
			);
			for (const [position, entry] of waveOutcomes.results.entries()) {
				const step = runnable[position];
				if (!step) continue;
				if (entry?.status !== "fulfilled") {
					const error = entry?.status === "rejected" ? String(entry.reason) : "step never ran";
					const report: WorkloadStepReport = {
						id: step.id,
						status: "failed",
						kind: stepKind(step),
						attempts: 0,
						durationMs: 0,
						error,
					};
					reports.push(report);
					options.onEvent?.({ kind: "step-end", report });
					if (step.onFailure === "abort") aborted = true;
					continue;
				}
				scope.steps[step.id] = entry.value.output;
				reports.push(entry.value.report);
				options.onEvent?.({ kind: "step-end", report: entry.value.report });
				if (entry.value.report.status === "failed" && step.onFailure === "abort") aborted = true;
			}
		}

		const durationMs = Math.round((Bun.nanoseconds() - started) / 1_000_000);
		const status = reports.every(
			report => report.status === "ok" || (report.status === "skipped" && report.intentional),
		)
			? "ok"
			: "failed";
		const result: WorkloadRunResult = {
			name: spec.name,
			runId,
			status,
			steps: reports,
			durationMs,
			...(bootstrap ? { sessionFile: bootstrap.sessionFile } : {}),
		};
		if (bootstrap) {
			const artifactsDir = bootstrap.sessionManager.getArtifactsDir();
			if (artifactsDir) {
				const ledgerPath = path.resolve(artifactsDir, `workload-${spec.name}-${runId}.json`);
				try {
					await Bun.write(
						ledgerPath,
						`${JSON.stringify({ ...result, source: spec.sourcePath, args, outputs: scope.steps }, null, "\t")}\n`,
					);
					result.ledgerPath = ledgerPath;
				} catch (err) {
					logger.warn("Failed to write workload ledger", { ledgerPath, err: String(err) });
				}
			}
			bootstrap.sessionManager.appendCustomEntry("workload", { status, name: spec.name, runId, durationMs });
			await bootstrap.sessionManager.ensureOnDisk();
		}
		return result;
	} finally {
		bootstrap?.authStorage?.close();
		if (bootstrap) {
			try {
				await bootstrap.sessionManager.close();
			} catch (err) {
				logger.warn("Failed to close workload session", { err: String(err) });
			}
		}
	}
}
