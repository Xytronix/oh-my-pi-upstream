import { TOOL_PREFLIGHT_TRACE, type ToolPreflightTrace } from "../decision/tool-preflight";
import { sharedJudgmentStatus } from "../judgment/config";
import { judgeRoleModels } from "../judgment";
import type { Settings } from "../config/settings";
import {
	DECISION_FEATURES,
	DECISION_LOG_CUSTOM_TYPE,
	DECISION_OUTCOME_CUSTOM_TYPE,
	type DecisionLogRecord,
	getDecisionRuntime,
	resolveFeatureConfig,
	resolvePrivacyMode,
	thresholdsFor,
} from "../decision";
import type { SessionManager } from "../session/session-manager";
import type { AgentSession } from "../session/agent-session";
import { buildSkillPromptProjection } from "../decision/skill-projection";
import { estimateSkillsTokens } from "../session/context-usage";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";
import { cfgDecisionBackend, cfgDecisionLog, cfgDecisionSkillsVariant } from "../decision/settings";

/** Decision records from the session journal, oldest first. */
export function decisionRecords(sessionManager: SessionManager): DecisionLogRecord[] {
	const records: DecisionLogRecord[] = [];
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "custom" || entry.customType !== DECISION_LOG_CUSTOM_TYPE) continue;
		if (entry.data && typeof entry.data === "object") records.push(entry.data as DecisionLogRecord);
	}
	return records;
}

export function toolPreflightRecords(sessionManager: SessionManager): ToolPreflightTrace[] {
	return sessionManager
		.getBranch()
		.flatMap(entry =>
			entry.type === "custom" &&
			entry.customType === TOOL_PREFLIGHT_TRACE &&
			entry.data &&
			typeof entry.data === "object" &&
			"version" in entry.data &&
			entry.data.version === 1
				? [entry.data as ToolPreflightTrace]
				: [],
		);
}
export function toolPreflightLogLines(records: readonly ToolPreflightTrace[]): string[] {
	return records.map(record => {
		const remote = record.remoteAccounting;
		const accounting = remote
			? remote.known + remote.unknown > 0
				? ` remote-ranking=${remote.known} known/${remote.unknown} unknown` +
					(remote.known > 0
						? ` known-input=${remote.inputTokens ?? "unknown"} known-output=${remote.outputTokens ?? "unknown"}` +
							` known-estimated-USD=${remote.estimatedCostUsd ?? "unknown"}`
						: "")
				: ""
			: " remote-ranking=unrecorded";
		return (
			`tools ${record.mode}: local-candidates=${record.candidates} selected=${record.selected.length} ` +
			`loaded=${record.loaded.length} reused=${record.reused.length} omitted=${record.omitted.length} ${record.bytes} bytes ${record.durationMs}ms ` +
			`reason=${record.reason}${accounting}`
		);
	});
}

function outcomeCount(sessionManager: SessionManager): number {
	let count = 0;
	for (const entry of sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === DECISION_OUTCOME_CUSTOM_TYPE) count += 1;
	}
	return count;
}

/**
 * The `/decision status` card.
 *
 * Exported so the command's behavior is testable without a TUI: it is a pure
 * function of settings + session entries.
 */
export function decisionStatusReport(
	settings: Settings,
	sessionManager: SessionManager,
	session?: Pick<AgentSession, "skills" | "skillProjection" | "agent" | "modelRegistry">,
): string {
	const backend = cfgDecisionBackend.get(settings);
	const lines: string[] = [
		sharedJudgmentStatus(settings, session?.modelRegistry && judgeRoleModels(settings, session.modelRegistry)),
		`decision layer: backend=${backend} privacy=${resolvePrivacyMode(settings)} log=${cfgDecisionLog.get(settings)}`,
	];
	if (backend === "off") {
		lines.push("every feature is inert — enable with: omp config set decision.backend deterministic");
	}
	const active: string[] = [];
	for (const feature of DECISION_FEATURES) {
		const config = resolveFeatureConfig(settings, feature);
		if (config.mode === "off") continue;
		const calibrated = thresholdsFor(feature, config.backendId)
			? "experimental thresholds configured"
			: "no thresholds (shadow only)";
		active.push(
			`  ${feature}: mode=${config.mode} backend=${config.backendId} deadline=${config.deadlineMs}ms ` +
				`retries=${config.retries} fallback=${config.fallback} ${calibrated}`,
		);
	}
	lines.push(active.length > 0 ? `features:\n${active.join("\n")}` : "features: all off");
	if (session) {
		const roster = buildSkillPromptProjection(session.skills, {
			variant: "roster",
			mode: "suggest",
			hasSkillReader: true,
			listRoster: true,
		});
		const progressive = buildSkillPromptProjection(session.skills, {
			variant: "progressive",
			mode: "suggest",
			hasSkillReader: true,
			listRoster: true,
		});
		const tokenizer = session.agent.tokenizer;
		const rosterTokens = estimateSkillsTokens(roster.skills, tokenizer);
		const progressiveTokens =
			estimateSkillsTokens(progressive.skills, tokenizer) +
			(progressive.discoveryInstruction ? tokenizer.countTokens(progressive.discoveryInstruction) : 0);
		lines.push(
			`skills block estimate: roster=${rosterTokens} tokens, progressive=${progressiveTokens} tokens; ` +
				`session=${session.skillProjection.variant}, next-session=${cfgDecisionSkillsVariant.get(settings)}`,
		);
		for (const diagnostic of progressive.diagnostics) lines.push(`  skills: ${diagnostic}`);
	}
	const latestTools = toolPreflightRecords(sessionManager).slice(-1);
	lines.push(...toolPreflightLogLines(latestTools));
	const runtime = getDecisionRuntime(settings, session?.modelRegistry);
	const cache = runtime.cache.stats;
	lines.push(
		`cache: ${cache.size} entries, ${cache.hits} hits / ${cache.misses} misses` +
			(runtime.breaker.globalOpen ? " · GLOBAL BREAKER OPEN (credential/billing)" : ""),
	);
	lines.push(`records: ${decisionRecords(sessionManager).length} decision, ${outcomeCount(sessionManager)} outcome`);
	return lines.join("\n");
}

/** One line per decision, for `/decision log`. */
export function decisionLogLines(records: readonly DecisionLogRecord[]): string[] {
	return records.map(record => {
		const answered = record.scores.filter(score => !score.abstained).length;
		return (
			`${record.feature} ${record.mode}/${record.backend} ${record.reason} ` +
			`answers=${answered}/${record.scores.length} applied=${record.applied.length} ` +
			`proposed=${record.proposed.length} ${record.timing.durationMs}ms` +
			(record.cacheHit ? " cached" : "") +
			(record.failure ? ` failure=${record.failure.kind}` : "")
		);
	});
}

export const BUILTIN_DECISION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "decision",
		icon: "action",
		description: "Inspect the decision layer (status, tool preflight, recent decisions, raw records)",
		acpDescription: "Inspect the decision layer",
		acpInputHint: "[status|tools|log|dump]",
		subcommands: [
			{ name: "status", description: "Backend, privacy, active features, breaker and cache state" },
			{ name: "tools", description: "Actual tool preloads, reuse, omitted contracts and fallback reasons" },
			{ name: "log", description: "One line per decision recorded in this session" },
			{ name: "dump", description: "Full decision records as JSON" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const backend = cfgDecisionBackend.get(runtime.ctx.settings);
			return backend === "off" ? "Decision layer: off" : `Decision layer: ${backend}`;
		},
		handle: async (command, runtime) => {
			const { verb } = parseSubcommand(command.args);
			if (!verb || verb === "status") {
				await runtime.output(decisionStatusReport(runtime.settings, runtime.sessionManager, runtime.session));
				return commandConsumed();
			}
			if (verb === "tools") {
				const lines = toolPreflightLogLines(toolPreflightRecords(runtime.sessionManager));
				await runtime.output(
					lines.length ? lines.join("\n") : "No tool preflight deliveries recorded in this branch.",
				);
				return commandConsumed();
			}
			if (verb === "log") {
				const lines = decisionLogLines(decisionRecords(runtime.sessionManager));
				await runtime.output(lines.length > 0 ? lines.join("\n") : "No decisions recorded in this session.");
				return commandConsumed();
			}
			if (verb === "dump") {
				await runtime.output(JSON.stringify(decisionRecords(runtime.sessionManager), null, 2));
				return commandConsumed();
			}
			return usage("Usage: /decision [status|tools|log|dump]", runtime);
		},
	},
];
