import relevantCriteria from "../prompts/system/tool-discovery-relevant.md" with { type: "text" };
import irrelevantCriteria from "../prompts/system/tool-discovery-irrelevant.md" with { type: "text" };
import completeCriteria from "../prompts/system/tool-discovery-complete.md" with { type: "text" };
import incompleteCriteria from "../prompts/system/tool-discovery-incomplete.md" with { type: "text" };
import neededCriteria from "../prompts/system/tool-discovery-needed.md" with { type: "text" };
import needsToolsPrompt from "../prompts/system/tool-discovery-needs-tools.md" with { type: "text" };
import notNeededCriteria from "../prompts/system/tool-discovery-not-needed.md" with { type: "text" };
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import relevancePrompt from "../prompts/system/tool-discovery-relevance.md" with { type: "text" };
import sufficientPrompt from "../prompts/system/tool-discovery-sufficient.md" with { type: "text" };
import contractPrompt from "../prompts/system/tool-preflight-contract.md" with { type: "text" };
import hintPrompt from "../prompts/system/tool-preflight-hint.md" with { type: "text" };
import taskInstructions from "../prompts/system/skill-task-context.md" with { type: "text" };
import type { CustomMessage } from "../session/messages";
import { listToolCommands, type ToolCommandState, toolCommandHelp } from "../tools/tool-commands";
import { snapshotCodeModeSources, prepareCodeModeContracts, type CodeModeSource } from "./tool-codemode";
import { stateDigest } from "./cache";
import { isSkillGreeting } from "./inputs/skills";
import { lexicalRank } from "./deterministic-backend";
import { decide, getDecisionRuntime, resolveFeatureConfig, type DecisionEntryContext } from "./index";
import { DECISION_THRESHOLDS, TOOL_PREFLIGHT_POLICY } from "./policy";
import { OPTIONAL_PREFLIGHT_BYTES } from "./preflight-context";
import type { SkillTaskContext } from "./skill-task-context";
import type { DecisionPolicy, DecisionState } from "./types";

export const TOOL_PREFLIGHT_TRACE = "decision-tool-preflight";
export const TOOL_CONTRACT_MESSAGE = "decision-tool-contract";
export const TOOL_PREFLIGHT_LIMITS = { candidates: 64, contracts: 8, contractBytes: 16 * 1024 } as const;
export interface ToolPreflightSource {
	toolCommands?: ToolCommandState;
	enabledNames: readonly string[];
	getTool(name: string): AgentTool | undefined;
	identityFor?(name: string): AgentTool | undefined;
}
interface ToolCandidate {
	id: string;
	name: string;
	server: string;
	description: string;
	parameters: string[];
	revision: string;
	body(): string;
}
export interface ToolPreflightSnapshot {
	revision: string;
	candidates: ToolCandidate[];
	codeMode: CodeModeSource[];
}
export interface ToolContract {
	id: string;
	revision: string;
	source: string;
	body: string;
}
export interface ToolPreflightPreparation {
	snapshot: string;
	mode: string;
	contracts: ToolContract[];
	selected: string[];
	candidates: number;
	reason: string;
	durationMs: number;
	remoteAccounting: ToolPreflightAccounting;
}
export interface ToolPreflightAccounting {
	known: number;
	unknown: number;
	inputTokens?: number;
	outputTokens?: number;
	estimatedCostUsd?: number;
}
export interface ToolPreflightTrace {
	version: 1;
	mode: string;
	catalogueRevision: string;
	candidates: number;
	selected: string[];
	loaded: string[];
	reused: string[];
	omitted: string[];
	bytes: number;
	durationMs: number;
	reason: string;
	remoteAccounting: ToolPreflightAccounting;
}
const toolIdentities = new WeakMap<AgentTool, number>();
let nextToolIdentity = 0;
function identity(tool: AgentTool | undefined): number {
	if (!tool) return 0;
	let id = toolIdentities.get(tool);
	if (id === undefined) {
		id = ++nextToolIdentity;
		toolIdentities.set(tool, id);
	}
	return id;
}
export function snapshotToolPreflight(source: ToolPreflightSource, settings?: Settings): ToolPreflightSnapshot {
	const enabled = new Set(source.enabledNames);
	const toolCommands = source.toolCommands;
	const candidates: ToolCandidate[] = [];
	// Tool commands run through `bash`; without it no mounted command is callable.
	if (toolCommands && enabled.has("bash")) {
		for (const tool of listToolCommands(toolCommands)) {
			if (!enabled.has(tool.name)) continue;
			const schema = toolWireSchema(tool);
			const description = tool.description ?? "";
			candidates.push({
				id: tool.name,
				name: tool.name,
				server: "command",
				description: description.slice(0, 1024),
				parameters: Array.isArray(schema.required) ? schema.required.slice(0, 32) : [],
				revision: stateDigest([tool.name, description, schema]),
				body: () => toolCommandHelp(toolCommands, tool.name),
			});
		}
	}
	candidates.sort((a, b) => a.id.localeCompare(b.id));
	const codeMode = snapshotCodeModeSources(source, settings);
	const delegated = new Set(codeMode.filter(item => item.status === "ready").flatMap(item => item.interfaceNames));
	const rankable = candidates.filter(candidate => !delegated.has(candidate.id));
	const scopeIdentity = source.enabledNames.map(name => [
		name,
		identity(source.identityFor ? source.identityFor(name) : source.getTool(name)),
	]);
	return {
		candidates: rankable,
		codeMode,
		revision: stateDigest([
			candidates.map(candidate => [candidate.id, candidate.revision]),
			codeMode.map(item => [item.server, item.revision, item.status]),
			scopeIdentity,
			settings?.revision,
		]),
	};
}
/** Only a backticked exact name pins a tool; a bare word such as `debug` never does. */
function explicitlyNamed(query: string, candidate: ToolCandidate): boolean {
	return query.includes(`\`${candidate.id}\``);
}
export function retrieveToolCandidates(
	snapshot: ToolPreflightSnapshot,
	query: string,
	context?: SkillTaskContext,
): ToolCandidate[] {
	const exact = snapshot.candidates.filter(candidate => explicitlyNamed(query, candidate));
	const texts = snapshot.candidates.map(
		candidate => `${candidate.name} ${candidate.description} ${candidate.parameters.join(" ")}`,
	);
	const rank = (text: string) =>
		lexicalRank(text, texts, { maxDocumentFrequency: Math.max(5, Math.floor(texts.length * 0.25)) }).filter(
			item => item.score > 0,
		);
	const current = rank(query);
	const history = context ? rank(context.messages.map(message => message.text).join("\n")) : [];
	const selected = new Map(exact.map(candidate => [candidate.id, candidate]));
	for (
		let index = 0;
		index < Math.max(current.length, history.length) && selected.size < TOOL_PREFLIGHT_LIMITS.candidates;
		index++
	) {
		for (const item of [current[index], history[index]]) {
			if (item && selected.size < TOOL_PREFLIGHT_LIMITS.candidates) {
				const candidate = snapshot.candidates[item.index];
				selected.set(candidate.id, candidate);
			}
		}
	}
	return [...selected.values()].slice(0, TOOL_PREFLIGHT_LIMITS.candidates);
}
interface RankingInput {
	state: DecisionState;
	candidates: ToolCandidate[];
}
const toolPolicy: DecisionPolicy<RankingInput, string[]> = {
	feature: "tools",
	authority: "recommend",
	policyVersion: TOOL_PREFLIGHT_POLICY.version,
	thresholds: DECISION_THRESHOLDS.tools,
	buildState: input => input.state,
	buildQuestions: input => [
		...input.candidates.map((candidate, index) => ({
			id: `candidate${index}`,
			kind: "noul" as const,
			version: TOOL_PREFLIGHT_POLICY.version,
			cacheable: true,
			instructions: prompt.render(relevancePrompt, { index, server: candidate.server, name: candidate.name }),
			criteria: { true: relevantCriteria, false: irrelevantCriteria },
		})),
		{
			id: "sufficient",
			kind: "noul",
			version: TOOL_PREFLIGHT_POLICY.version,
			cacheable: true,
			instructions: sufficientPrompt,
			criteria: { true: completeCriteria, false: incompleteCriteria },
		},
		{
			id: "needsTools",
			kind: "noul",
			version: TOOL_PREFLIGHT_POLICY.version,
			cacheable: true,
			instructions: needsToolsPrompt,
			criteria: { true: neededCriteria, false: notNeededCriteria },
		},
	],
	decide(result, input) {
		const needsTools = result.results.needsTools?.answer;
		if (needsTools?.kind !== "noul" || needsTools.noul < TOOL_PREFLIGHT_POLICY.needsTools)
			return { proposed: [], reason: "not_needed" };
		const sufficient = result.results.sufficient?.answer;
		if (sufficient?.kind !== "noul" || sufficient.noul < TOOL_PREFLIGHT_POLICY.sufficiency)
			return { proposed: [], reason: "policy_gate" };
		const ranked = input.candidates
			.flatMap((candidate, index) => {
				const answer = result.results[`candidate${index}`]?.answer;
				return answer?.kind === "noul" && answer.noul >= TOOL_PREFLIGHT_POLICY.relevance
					? [{ id: candidate.id, score: answer.noul }]
					: [];
			})
			.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
		return { proposed: ranked.slice(0, TOOL_PREFLIGHT_LIMITS.contracts).map(item => item.id), reason: "applied" };
	},
	fallback: () => ({ proposed: [], reason: "abstain_no_candidate" }),
};
export async function prepareToolPreflight(
	snapshot: ToolPreflightSnapshot,
	query: string,
	entry: DecisionEntryContext,
	isCurrent: () => boolean,
	context?: SkillTaskContext,
): Promise<ToolPreflightPreparation> {
	const start = performance.now();
	const config = resolveFeatureConfig(entry.settings, "tools");
	const prepared: ToolPreflightPreparation = {
		snapshot: snapshot.revision,
		mode: config.mode,
		contracts: [],
		selected: [],
		candidates: 0,
		reason: "disabled",
		durationMs: 0,
		remoteAccounting: { known: 0, unknown: 0 },
	};
	if (entry.signal?.aborted || !isCurrent() || config.mode === "off" || config.backendId === "off") return prepared;
	if (isSkillGreeting(query)) {
		prepared.reason = "greeting";
		return prepared;
	}
	const runtime = getDecisionRuntime(entry.settings, entry.modelRegistry);
	const admission = runtime.guard.check({
		depth: entry.depth,
		decisionDepth: entry.decisionDepth ?? 0,
		isAdvisorSession: entry.isAdvisorSession,
		config,
	});
	if (!admission.allowed) {
		prepared.reason = "recursion_guard";
		return prepared;
	}
	const deadline = AbortSignal.any([
		...(entry.signal ? [entry.signal] : []),
		AbortSignal.timeout(Math.min(30_000, Math.max(0, Math.ceil(config.deadlineMs)))),
	]);
	const remotePending = runtime.guard.run(admission.depth, () =>
		Promise.all(
			snapshot.codeMode.map(source =>
				prepareCodeModeContracts(source, query, entry.settings, deadline, isCurrent, context),
			),
		),
	);
	const candidates = retrieveToolCandidates(snapshot, query, context);
	prepared.candidates = candidates.length;
	const pinned = candidates.filter(candidate => explicitlyNamed(query, candidate)).map(candidate => candidate.id);
	let selected = pinned;
	if (config.backendId !== "deterministic" && candidates.length > pinned.length) {
		const payload = {
			query,
			candidates: candidates.map(({ id, name, server, description, parameters }) => ({
				id,
				name,
				server,
				description,
				parameters,
			})),
			...(context ? { taskContext: context, taskContextInstructions: taskInstructions } : {}),
		};
		const state: DecisionState = {
			payload,
			bytes: Buffer.byteLength(JSON.stringify(payload)),
			tier: 3,
			redactedFields: [],
			snapshotId: stateDigest([snapshot.revision, query, context]),
			workspaceId: entry.sessionId,
			permissionScopeId: snapshot.revision,
		};
		const outcome = await decide(
			toolPolicy,
			{ state, candidates },
			{
				...entry,
				signal: deadline,
				catalogues: { ...entry.catalogues, toolCatalogueDigest: snapshot.revision },
				currentSnapshot: () =>
					isCurrent() ? { ...state, generation: entry.generation, sequence: entry.sequence } : undefined,
			},
		);
		selected = [...new Set([...pinned, ...(outcome.proposed ?? [])])];
		prepared.reason = outcome.reason;
	} else prepared.reason = selected.length ? "explicit" : "no_match";
	const remote = await remotePending;
	for (const item of remote) {
		const accounting = item.accounting;
		if (!accounting) continue;
		if (accounting.status === "unknown") {
			prepared.remoteAccounting.unknown++;
			continue;
		}
		prepared.remoteAccounting.known++;
		if (accounting.inputTokens !== undefined)
			prepared.remoteAccounting.inputTokens = (prepared.remoteAccounting.inputTokens ?? 0) + accounting.inputTokens;
		if (accounting.outputTokens !== undefined)
			prepared.remoteAccounting.outputTokens =
				(prepared.remoteAccounting.outputTokens ?? 0) + accounting.outputTokens;
		if (accounting.estimatedCostUsd !== undefined)
			prepared.remoteAccounting.estimatedCostUsd =
				(prepared.remoteAccounting.estimatedCostUsd ?? 0) + accounting.estimatedCostUsd;
	}
	prepared.durationMs = Math.round(performance.now() - start);
	if (remote.length) prepared.reason += "; " + remote.map(item => item.diagnostic).join(", ");
	if (entry.signal?.aborted || !isCurrent()) {
		prepared.reason = "stale_or_cancelled";
		return prepared;
	}
	if (config.mode === "shadow") {
		prepared.reason = "shadow";
		return prepared;
	}
	prepared.selected = [
		...selected.slice(0, TOOL_PREFLIGHT_LIMITS.contracts),
		...remote.flatMap(item => item.selected),
	];
	if (config.mode === "automatic") {
		for (const id of prepared.selected) {
			const candidate = snapshot.candidates.find(candidate => candidate.id === id);
			if (candidate) {
				try {
					prepared.contracts.push({ id, revision: candidate.revision, source: "command", body: candidate.body() });
				} catch {
					prepared.reason += "; contract_unavailable";
				}
			}
		}
		prepared.contracts.push(...remote.flatMap(item => item.contracts));
	}
	return prepared;
}
export function finalizeToolPreflight(
	prepared: ToolPreflightPreparation,
	messages: readonly AgentMessage[],
	budget = OPTIONAL_PREFLIGHT_BYTES,
): {
	messages: CustomMessage[];
	trace: ToolPreflightTrace;
} {
	const trace: ToolPreflightTrace = {
		version: 1,
		mode: prepared.mode,
		catalogueRevision: prepared.snapshot,
		candidates: prepared.candidates,
		selected: prepared.selected,
		loaded: [],
		reused: [],
		omitted: [],
		bytes: 0,
		durationMs: prepared.durationMs,
		reason: prepared.reason,
		remoteAccounting: prepared.remoteAccounting,
	};
	const existing = new Set(
		messages.flatMap(message =>
			message.role === "custom" && message.customType === TOOL_CONTRACT_MESSAGE && isRecord(message.details)
				? [`${message.details.id}:${message.details.revision}`]
				: [],
		),
	);
	const result: CustomMessage[] = [];
	for (const contract of prepared.contracts) {
		if (existing.has(`${contract.id}:${contract.revision}`)) {
			trace.reused.push(contract.id);
			continue;
		}
		const content = prompt.render(contractPrompt, { ...contract }).trim();
		const bytes = Buffer.byteLength(content);
		if (bytes > TOOL_PREFLIGHT_LIMITS.contractBytes || trace.bytes + bytes > Math.max(0, budget)) {
			trace.omitted.push(contract.id);
			continue;
		}
		result.push({
			role: "custom",
			customType: TOOL_CONTRACT_MESSAGE,
			content,
			details: { id: contract.id, revision: contract.revision, source: contract.source },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
		trace.loaded.push(contract.id);
		trace.bytes += bytes;
	}
	if ((prepared.mode === "suggest" && prepared.selected.length) || trace.omitted.length) {
		const content = prompt.render(hintPrompt, { names: prepared.selected.join(", ") }).trim();
		if (trace.bytes + Buffer.byteLength(content) <= budget) {
			result.push({
				role: "custom",
				customType: "decision-tool-hint",
				content,
				attribution: "agent",
				display: false,
				timestamp: Date.now(),
			});
			trace.bytes += Buffer.byteLength(content);
		}
	}
	return { messages: result, trace };
}
export function toolPreflightAllowed(settings: Settings, mode: string): boolean {
	const current = resolveFeatureConfig(settings, "tools");
	return current.backendId !== "off" && current.mode === mode;
}
