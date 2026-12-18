#!/usr/bin/env bun
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { discoverAuthStorage } from "../packages/coding-agent/src/session/auth-broker-config";
import { ModelRegistry } from "../packages/coding-agent/src/config/model-registry";
import { Settings } from "../packages/coding-agent/src/config/settings";
import {
	buildSkillCatalogueSnapshot,
	prepareSkillHint,
	retrieveSkillCandidates,
	retrieveSkillCandidatesWithContext,
} from "../packages/coding-agent/src/decision/inputs/skills";
import { buildSkillTaskContext } from "../packages/coding-agent/src/decision/skill-task-context";
import type { DecisionLogRecord } from "../packages/coding-agent/src/decision/types";
import {
	resolveFeatureConfig,
	resolveJudgmentEnabled,
	resolvePrivacyMode,
} from "../packages/coding-agent/src/decision/resolve";
import type { Skill } from "../packages/coding-agent/src/extensibility/skills";
import { taskRoutingCases, taskRoutingSkills } from "../packages/coding-agent/test/decision/task-routing-cases";

interface EvalCase {
	id: string;
	category: string;
	request: string;
	history: AgentMessage[];
	expected?: string[];
}
interface DeterministicEvaluation {
	case: EvalCase;
	baseline: string[];
	contextual: string[];
	row: Record<string, unknown>;
}
interface CliOptions {
	caseFile?: string;
	live: boolean;
}
interface SelectionObservation {
	expected?: string[];
	predicted: string[];
	precision: number | null;
	recall: number | null;
	abstained?: boolean;
	latencyMs?: number;
	pass?: boolean | null;
	skipped?: boolean;
	reasons?: string[];
}
function parseArgs(args: string[]): CliOptions {
	let caseFile: string | undefined;
	let live = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--live") {
			live = true;
			continue;
		}
		if (arg === "--cases") {
			caseFile = args[++index];
			if (!caseFile) throw new Error(`${arg} requires a JSON file`);
			continue;
		}
		throw new Error(`unknown argument: ${arg}`);
	}
	return { caseFile, live };
}
function parseHistory(value: unknown, caseId: string): AgentMessage[] {
	const rawMessages = Array.isArray(value)
		? value
		: isRecord(value) && Array.isArray(value.messages)
			? value.messages
			: [];
	return rawMessages.map((raw, index) => {
		if (typeof raw === "string")
			return { role: "user", content: raw, timestamp: index + 1 } as unknown as AgentMessage;
		if (!isRecord(raw) || (raw.role !== "user" && raw.role !== "assistant") || typeof raw.content !== "string")
			throw new Error(`case ${caseId} has an invalid history message at index ${index}`);
		return {
			role: raw.role,
			content: raw.content,
			...(raw.role === "assistant" ? { stopReason: "stop" as const } : {}),
			timestamp: typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : index + 1,
		} as unknown as AgentMessage;
	});
}
function parseCase(value: unknown, index: number): EvalCase {
	if (!isRecord(value) || typeof value.request !== "string" || value.request.length === 0)
		throw new Error(`case ${index} must contain a non-empty request`);
	const id = typeof value.id === "string" && value.id.length > 0 ? value.id : `provided-${index + 1}`;
	const labels = value.expected ?? value.labels;
	if (labels !== undefined && (!Array.isArray(labels) || !labels.every(label => typeof label === "string")))
		throw new Error(`case ${id} expected/labels must be an array of skill names`);
	return {
		id,
		category: typeof value.category === "string" ? value.category : "provided",
		request: value.request,
		history: parseHistory(value.history, id),
		...(labels === undefined ? {} : { expected: [...new Set(labels as string[])] }),
	};
}
function parseSkills(value: unknown, baseDir: string, requirePaths: boolean): Skill[] {
	if (!Array.isArray(value)) throw new Error("skills must be an array");
	const names = new Set<string>();
	return value.map((raw, index) => {
		if (!isRecord(raw) || typeof raw.name !== "string" || raw.name.length === 0)
			throw new Error(`skill ${index} must contain a non-empty name`);
		if (names.has(raw.name)) throw new Error(`duplicate skill name: ${raw.name}`);
		names.add(raw.name);
		const suppliedPath = typeof raw.filePath === "string" && raw.filePath.length > 0 ? raw.filePath : undefined;
		if (requirePaths && !suppliedPath)
			throw new Error(`live evaluation requires filePath for skill ${raw.name} so excerpts stay authoritative`);
		const filePath = suppliedPath ? path.resolve(baseDir, suppliedPath) : import.meta.path;
		const skill: Skill = {
			name: raw.name,
			description: typeof raw.description === "string" ? raw.description : "",
			filePath,
			baseDir:
				typeof raw.baseDir === "string"
					? path.resolve(baseDir, raw.baseDir)
					: suppliedPath
						? path.dirname(filePath)
						: import.meta.dir,
			source: typeof raw.source === "string" ? raw.source : "provided",
			...(raw.hide === true ? { hide: true } : {}),
			...(Array.isArray(raw.requiresSkills) && raw.requiresSkills.every(item => typeof item === "string")
				? { requiresSkills: [...new Set(raw.requiresSkills)] }
				: {}),
			...(Array.isArray(raw.categories) && raw.categories.every(item => typeof item === "string")
				? { categories: [...new Set(raw.categories)] }
				: {}),
		};
		return skill;
	});
}
async function loadCases(
	caseFile: string | undefined,
	live: boolean,
): Promise<{
	scope: "synthetic" | "provided";
	skills: Skill[];
	cases: EvalCase[];
}> {
	if (live && !caseFile) throw new Error("--live requires --cases with authoritative skill file paths");
	if (!caseFile)
		return {
			scope: "synthetic",
			skills: taskRoutingSkills,
			cases: taskRoutingCases.map(item => ({ ...item, history: [...item.history] })),
		};
	const resolved = path.resolve(caseFile);
	const parsed: unknown = JSON.parse(await Bun.file(resolved).text());
	const root = isRecord(parsed) ? parsed : undefined;
	const rawCases = Array.isArray(parsed) ? parsed : root?.cases;
	if (!Array.isArray(rawCases) || rawCases.length === 0)
		throw new Error("case JSON must contain a non-empty cases array");
	const rawSkills = root?.skills ?? root?.skillMetadata;
	if (live && rawSkills === undefined)
		throw new Error("--live requires a skills catalogue with filePath for every skill");
	return {
		scope: "provided",
		skills: rawSkills === undefined ? taskRoutingSkills : parseSkills(rawSkills, path.dirname(resolved), live),
		cases: rawCases.map(parseCase),
	};
}
function candidatePass(ids: readonly string[], expected: string[] | undefined): boolean | null {
	if (expected === undefined) return null;
	return expected.length > 0 ? expected.every(id => ids.includes(id)) : ids.length === 0;
}
function precisionRecall(
	predicted: readonly string[],
	expected: string[] | undefined,
): {
	precision: number | null;
	recall: number | null;
} {
	if (expected === undefined) return { precision: null, recall: null };
	const expectedSet = new Set(expected);
	const predictedSet = new Set(predicted);
	let truePositives = 0;
	for (const id of predictedSet) if (expectedSet.has(id)) truePositives++;
	return {
		precision: predictedSet.size > 0 ? truePositives / predictedSet.size : null,
		recall: expectedSet.size > 0 ? truePositives / expectedSet.size : null,
	};
}
function deterministicEvaluation(skills: readonly Skill[], cases: readonly EvalCase[]): DeterministicEvaluation[] {
	const snapshot = buildSkillCatalogueSnapshot(skills);
	return cases.map(item => {
		const baseline = retrieveSkillCandidates(snapshot, item.request).map(skill => skill.id);
		const taskContext = buildSkillTaskContext(item.request, { messages: item.history });
		const contextual = retrieveSkillCandidatesWithContext(snapshot, item.request, taskContext).map(skill => skill.id);
		return {
			case: item,
			baseline,
			contextual,
			row: {
				id: item.id,
				category: item.category,
				expected: item.expected ?? null,
				baselinePass: candidatePass(baseline, item.expected),
				contextualPass: candidatePass(contextual, item.expected),
				baselineCount: baseline.length,
				contextualCount: contextual.length,
				contextChars: taskContext ? JSON.stringify(taskContext).length : 0,
			},
		};
	});
}
function summarizeSelection(observations: readonly SelectionObservation[]) {
	let truePositives = 0;
	let predictedPositives = 0;
	let expectedPositives = 0;
	let labeledCases = 0;
	for (const observation of observations) {
		if (observation.expected === undefined) continue;
		labeledCases++;
		const expected = new Set(observation.expected);
		const predicted = new Set(observation.predicted);
		for (const id of predicted) {
			predictedPositives++;
			if (expected.has(id)) truePositives++;
		}
		expectedPositives += expected.size;
	}
	return {
		labeledCases,
		truePositives,
		predictedPositives,
		expectedPositives,
		precision: predictedPositives ? truePositives / predictedPositives : null,
		recall: expectedPositives ? truePositives / expectedPositives : null,
		abstentions: observations.filter(observation => observation.abstained).length,
	};
}
function percentile(values: readonly number[], fraction: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
}
const decidedReasons: Record<string, true> = {
	applied: true,
	policy_gate: true,
	abstain_no_candidate: true,
	suggest_only: true,
};
async function evaluateLive(skills: readonly Skill[], cases: readonly EvalCase[]) {
	const settings = await Settings.loadReadOnly();
	settings.override("decision.skills.log", "verbose");
	const effective = resolveFeatureConfig(settings, "skills");
	if (
		!resolveJudgmentEnabled(settings) ||
		effective.mode !== "automatic" ||
		effective.backendId === "off" ||
		effective.log === "off"
	) {
		throw new Error(
			`Live evaluation requires enabled judgments, automatic skill selection, an enabled backend and decision logging. Effective mode=${effective.mode}, backend=${effective.backendId}, log=${effective.log}. Configuration was not changed.`,
		);
	}
	const auth = await discoverAuthStorage(undefined, { sourceLabel: "skill-eval" });
	const records: DecisionLogRecord[] = [];
	const sink = {
		appendCustomEntry(type: string, data?: unknown): string {
			if (type === "decision" && isRecord(data)) records.push(data as unknown as DecisionLogRecord);
			return `eval-${records.length}`;
		},
	};
	const observations: SelectionObservation[] = [];
	try {
		const modelRegistry = new ModelRegistry(auth, undefined, { settings, cacheDbPath: ":memory:" });
		if (effective.backendId === "completion") await modelRegistry.refresh();
		for (const [index, item] of cases.entries()) {
			const before = records.length;
			const started = performance.now();
			const hint = await prepareSkillHint(
				skills,
				item.request,
				{
					settings,
					sessionId: `skill-eval-${item.id}`,
					generation: 0,
					sequence: index + 1,
					agentKind: "main",
					isAdvisorSession: false,
					depth: 0,
					sink,
					modelRegistry,
				},
				true,
				() => true,
				true,
				{ messages: item.history },
			);
			const latencyMs = performance.now() - started;
			const predicted = hint?.details?.autoloadSkills ?? [];
			const caseRecords = records.slice(before);
			const fit = precisionRecall(predicted, item.expected);
			const abstained = caseRecords.some(record => decidedReasons[record.reason] !== true);
			const expected = item.expected === undefined ? undefined : new Set(item.expected);
			observations.push({
				expected: item.expected,
				predicted,
				precision: fit.precision,
				recall: fit.recall,
				abstained,
				latencyMs,
				pass: expected ? predicted.length === expected.size && predicted.every(id => expected.has(id)) : null,
				skipped: caseRecords.length === 0,
				reasons: caseRecords.map(record => record.reason),
			});
		}
	} finally {
		auth.close();
	}
	const usage: Record<string, number> = {};
	let usageRecords = 0;
	let unknownUsageRecords = 0;
	for (const record of records) {
		if (record.cacheHit) continue;
		if (!record.usage || Object.keys(record.usage).length === 0) {
			unknownUsageRecords++;
			continue;
		}
		usageRecords++;
		for (const [key, value] of Object.entries(record.usage)) {
			if (typeof value === "number" && Number.isFinite(value) && value >= 0) usage[key] = (usage[key] ?? 0) + value;
		}
	}
	return {
		observations,
		records,
		summary: {
			effective: {
				mode: effective.mode,
				backend: effective.backendId,
				log: effective.log,
				privacy: resolvePrivacyMode(settings),
			},
			selection: summarizeSelection(observations),
			latencyMs: {
				p50: percentile(
					observations.map(observation => observation.latencyMs ?? 0),
					0.5,
				),
				p95: percentile(
					observations.map(observation => observation.latencyMs ?? 0),
					0.95,
				),
			},
			observedUsage: {
				recordsWithUsage: usageRecords,
				recordsWithoutUsage: unknownUsageRecords,
				...usage,
			},
			cacheHits: records.filter(record => record.cacheHit).length,
			modelVersions: [...new Set(records.map(record => record.modelVersion))],
			requestedModelVersions: [...new Set(records.map(record => record.requestedModelVersion))],
		},
	};
}
const options = parseArgs(process.argv.slice(2));
const input = await loadCases(options.caseFile, options.live);
const evaluations = deterministicEvaluation(input.skills, input.cases);
const outputRows = evaluations.map(evaluation => evaluation.row);
const baselineSelection = evaluations.map(evaluation => ({
	expected: evaluation.case.expected,
	predicted: evaluation.baseline,
	...precisionRecall(evaluation.baseline, evaluation.case.expected),
}));
const contextualSelection = evaluations.map(evaluation => ({
	expected: evaluation.case.expected,
	predicted: evaluation.contextual,
	...precisionRecall(evaluation.contextual, evaluation.case.expected),
}));
const live = options.live ? await evaluateLive(input.skills, input.cases) : undefined;
if (live) {
	for (const [index, observation] of live.observations.entries()) {
		const row = outputRows[index];
		if (row) outputRows[index] = { ...row, live: observation };
	}
}
const result = {
	scope:
		input.scope === "synthetic"
			? "Deterministic synthetic candidate-retrieval replay. Not Jev accuracy, task-completion quality, or a billing measurement."
			: options.live
				? "Provided labeled skill-selection replay against the configured backend."
				: "Provided labeled candidate-retrieval replay.",
	scopeKind: input.scope,
	mode: options.live ? "live" : "deterministic",
	note: "Selection metrics only; this does not measure task-completion accuracy or provider billing.",
	cases: outputRows.length,
	baselinePassed: outputRows.filter(row => row.baselinePass === true).length,
	contextualPassed: outputRows.filter(row => row.contextualPass === true).length,
	metrics: {
		baseline: summarizeSelection(baselineSelection),
		contextual: summarizeSelection(contextualSelection),
		...(live ? { live: live.summary.selection } : {}),
	},
	...(live ? { live: live.summary } : {}),
	rows: outputRows,
};
console.log(JSON.stringify(result, null, 2));
if (
	input.scope === "synthetic" &&
	!options.live &&
	evaluations.some(evaluation => evaluation.row.contextualPass !== true || evaluation.contextual.length > 64)
)
	process.exitCode = 1;
