import { prepareReviewChange, type ReviewEvidenceChange } from "./rule-review-context";
import { collectReviewSupport, reviewSupportUnchanged } from "./rule-review-support";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { escapeXmlText, prompt } from "@oh-my-pi/pi-utils";
import { decide, resolveFeatureConfig, type DecisionEntryContext } from "../decision";
import { stateDigest } from "../decision/cache";
import { redactDecisionText } from "../decision/redact";
import { resolvePrivacyMode } from "../decision/resolve";
import { RULE_REVIEW_POLICY_VERSION, ruleReviewPolicy, type ReviewVerdict } from "../decision/rule-review";
import {
	captureReviewBaseline,
	collectReviewChanges,
	loadReviewRules,
	reviewRulesUnchanged,
	ruleApplies,
	RULE_REVIEW_LIMITS,
	type ReviewBaseline,
	type ReviewRule,
	type ReviewChange,
} from "./rule-review-evidence";
import reportTemplate from "../prompts/system/rule-review-report.md" with { type: "text" };

export interface RuleReviewReport {
	version: 1;
	reviewId: string;
	sessionId?: string;
	baseRevision?: string;
	observedRevision?: string;
	createdAtMs: number;
	workspaceId: string;
	ruleIds: string[];
	policyVersion: number;
	status: "reviewed" | "skipped" | "no_changes";
	reason?: string;
	ruleDigest?: string;
	evidenceDigest?: string;
	verdicts: ReviewVerdict[];
	models: string[];
	durationMs: number;
	coverage?: Array<{
		path: string;
		mode: ReviewEvidenceChange["coverage"];
		beforeLines: number;
		afterLines: number;
		beforeRanges: number[][];
		afterRanges: number[][];
	}>;
	supportingFiles?: Array<{ path: string; digest: string }>;
}
export interface RuleReviewTurn {
	workspaceId?: string;
	ruleIds?: string[];
	request: string;
	baseline?: ReviewBaseline;
	skipped?: string;
	isCurrent: () => boolean;
	consumed: boolean;
}
export function ruleReviewEnabled(entry: DecisionEntryContext): boolean {
	const config = resolveFeatureConfig(entry.settings, "ruleReview");
	return (
		config.mode === "suggest" &&
		config.backendId === "typesafe" &&
		resolvePrivacyMode(entry.settings) === "full-context" &&
		!entry.signal?.aborted &&
		entry.agentKind === "main" &&
		!entry.isAdvisorSession
	);
}
export async function beginRuleReview(
	cwd: string,
	request: string,
	entry: DecisionEntryContext,
	isCurrent: () => boolean = () => true,
): Promise<RuleReviewTurn | undefined> {
	if (!isCurrent() || !ruleReviewEnabled(entry)) return;
	const signal = entry.signal
		? AbortSignal.any([entry.signal, AbortSignal.timeout(RULE_REVIEW_LIMITS.snapshotMs)])
		: AbortSignal.timeout(RULE_REVIEW_LIMITS.snapshotMs);
	const turn: RuleReviewTurn = { request: redactDecisionText(request), isCurrent, consumed: false };
	let rulesLoaded = false;
	try {
		if (vcs.isPureJj(cwd)) return;
		const repo = vcs.git(cwd);
		if (!repo) return;
		const root = repo.info().repoRoot;
		turn.workspaceId = stateDigest(root);
		const rules = await loadReviewRules(root, signal);
		if (!rules?.rules.length) return;
		rulesLoaded = true;
		turn.ruleIds = rules.rules.map(rule => rule.id);
		if (turn.request.length > 8000) return { ...turn, skipped: "task-too-large" };
		turn.baseline = await captureReviewBaseline(root, repo, rules, signal);
	} catch {
		if (entry.signal?.aborted || !isCurrent()) return;
		turn.skipped = rulesLoaded ? "incomplete-baseline" : "invalid-rules";
	}
	return isCurrent() ? turn : undefined;
}
export async function finishRuleReview(
	turn: RuleReviewTurn,
	entry: DecisionEntryContext,
): Promise<RuleReviewReport | undefined> {
	if (turn.consumed || !turn.isCurrent() || !ruleReviewEnabled(entry)) return;
	turn.consumed = true;
	const started = performance.now();
	const report: RuleReviewReport = {
		version: 1,
		reviewId: "rr-" + crypto.randomUUID(),
		sessionId: entry.sessionId,
		createdAtMs: Date.now(),
		workspaceId: turn.workspaceId ?? "unknown",
		ruleIds: turn.ruleIds ?? [],
		policyVersion: RULE_REVIEW_POLICY_VERSION,
		status: "skipped",
		verdicts: [],
		models: [],
		durationMs: 0,
	};
	const done = () => {
		report.durationMs = Math.round(performance.now() - started);
		return turn.isCurrent() && !entry.signal?.aborted && ruleReviewEnabled(entry) ? report : undefined;
	};
	if (turn.skipped || !turn.baseline) {
		report.reason = turn.skipped ?? "incomplete-baseline";
		return done();
	}
	const base = turn.baseline;
	report.ruleDigest = base.rules.digest;
	report.baseRevision = base.head;
	const signal = entry.signal
		? AbortSignal.any([entry.signal, AbortSignal.timeout(RULE_REVIEW_LIMITS.reviewMs)])
		: AbortSignal.timeout(RULE_REVIEW_LIMITS.reviewMs);
	try {
		if (!(await reviewRulesUnchanged(base, signal))) {
			report.reason = "rules-changed";
			return done();
		}
		const changes = await collectReviewChanges(base, signal);
		if (!changes.length) {
			report.status = "no_changes";
			return done();
		}
		const digest = stateDigest(changes);
		const prepared = new Map<string, ReviewEvidenceChange>();
		for (const change of changes) prepared.set(change.path, await prepareReviewChange(change, signal));
		if (Buffer.byteLength(JSON.stringify([...prepared.values()])) > RULE_REVIEW_LIMITS.totalBytes)
			throw new Error("evidence-byte-budget");
		report.coverage = [...prepared.values()].map(change => ({
			path: change.path,
			mode: change.coverage,
			beforeLines: change.before.lines,
			afterLines: change.after.lines,
			beforeRanges: change.before.sections.map(s => [s.startLine, s.endLine]),
			afterRanges: change.after.sections.map(s => [s.startLine, s.endLine]),
		}));
		const supportDigests = new Map<string, string>();
		report.evidenceDigest = digest;
		const groups = new Map<string, { rules: ReviewRule[]; changes: ReviewChange[] }>();
		for (const rule of base.rules.rules) {
			const scoped = changes.filter(change => ruleApplies(rule, change.path));
			if (!scoped.length) continue;
			const key = stateDigest(scoped.map(change => change.path));
			const group = groups.get(key) ?? { rules: [], changes: scoped };
			group.rules.push(rule);
			groups.set(key, group);
		}
		for (const group of groups.values()) {
			signal.throwIfAborted();
			if (!turn.isCurrent()) return;
			const evidence = group.changes.map(change => prepared.get(change.path)!);
			const support = await collectReviewSupport(base, group.rules, group.changes, evidence, signal);
			for (const [file, hash] of support.digests) {
				if (supportDigests.has(file) && supportDigests.get(file) !== hash) throw new Error("support-changed");
				supportDigests.set(file, hash);
			}
			const outcome = await decide(
				ruleReviewPolicy,
				{
					rules: group.rules,
					changes: evidence,
					support: support.state,
					request: turn.request,
					ruleDigest: base.rules.digest,
					sessionId: entry.sessionId,
					generation: entry.generation,
					sequence: entry.sequence,
				},
				{ ...entry, signal },
			);
			if (!outcome.proposed) {
				report.reason = "judgment-unavailable";
				report.verdicts = [];
				return done();
			}
			report.verdicts.push(...outcome.proposed.verdicts);
			report.models.push(outcome.proposed.model);
		}
		if (!(await reviewRulesUnchanged(base, signal))) {
			report.reason = "rules-changed";
			report.verdicts = [];
			return done();
		}
		if (
			stateDigest(await collectReviewChanges(base, signal)) !== digest ||
			!(await reviewSupportUnchanged(base, supportDigests, signal))
		) {
			report.reason = "evidence-changed";
			report.verdicts = [];
			return done();
		}
		report.evidenceDigest = stateDigest({ changes: digest, support: [...supportDigests] });
		report.supportingFiles = [...supportDigests].map(([path, digest]) => ({ path, digest }));
		report.models = [...new Set(report.models)];
		report.observedRevision = (await base.repo.head(signal)).commit ?? undefined;
		report.status = "reviewed";
	} catch {
		report.verdicts = [];
		report.reason = signal.aborted ? "deadline" : "incomplete-evidence";
	}
	return done();
}
export function formatRuleReview(report: RuleReviewReport): string {
	return prompt
		.render(reportTemplate, {
			reviewId: report.reviewId,
			skipped: report.status === "skipped",
			reason: escapeXmlText(report.reason ?? "unknown"),
			verdicts: report.verdicts.map(v => ({
				id: escapeXmlText(v.ruleId),
				source: escapeXmlText(v.source),
				files: v.files.map(escapeXmlText).join(", "),
				label:
					v.verdict === "violation"
						? "Possible new rule violation"
						: v.verdict === "insufficient"
							? "Insufficient evidence"
							: "No new violation demonstrated",
			})),
		})
		.trim();
}
