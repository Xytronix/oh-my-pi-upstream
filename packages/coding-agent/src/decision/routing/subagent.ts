import roleClassificationInstructions from "../../prompts/system/subagent-role-classification.md" with { type: "text" };
import { resolveMode } from "../resolve";
import { createHash } from "node:crypto";
import type { ModelRegistry } from "../../config/model-registry";
import type { ModelSelectionTier } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import { decide, type DecisionEntryContext } from "../index";
import { consumeChoice, DECISION_AUTHORITY, DECISION_THRESHOLDS } from "../policy";
import type {
	ChoiceQuestion,
	DecisionOutcome,
	DecisionPolicy,
	DecisionQuestion,
	DecisionResult,
	DecisionState,
} from "../types";
import { cfgTaskRoutingProfiles } from "../../config/fork-settings";

export const SUBAGENT_PROFILE_IDS = [
	"mechanical_edit",
	"investigation",
	"cross_file_refactor",
	"review",
	"vision",
] as const;
export type SubagentProfileId = (typeof SUBAGENT_PROFILE_IDS)[number];

export interface SubagentRoutingInput {
	assignment: string;
	context?: string;
	agentName: string;
	structured: boolean;
	imageCount: number;
	isolated: boolean;
	parentModel?: string;
	selectionTier: ModelSelectionTier | undefined;
	requiresTools: boolean;
}
export interface SubagentRoutingDecision {
	profile?: SubagentProfileId;
	tier: "off" | "shadow" | "suggest" | "automatic";
	reason: string;
	selector?: string;
	requiresVision?: boolean;
}

const LABELS: Record<SubagentProfileId, string> = {
	mechanical_edit: "Strictly mechanical edits or data collection where files and exact changes are named.",
	investigation: "Investigate behavior whose cause or affected files are unknown.",
	cross_file_refactor: "Implement or restructure behavior spanning multiple files or components.",
	review: "Review work for correctness, security, or quality.",
	vision: "Interpret an image, screenshot, or rendered output as primary evidence.",
};

function profileTable(settings: Settings): Record<string, string> {
	return cfgTaskRoutingProfiles.get(settings);
}
export function eligibleProfiles(
	settings: Settings,
	input?: Pick<SubagentRoutingInput, "structured" | "imageCount" | "requiresTools">,
	_modelRegistry?: ModelRegistry,
): SubagentProfileId[] {
	const rows = profileTable(settings);
	return SUBAGENT_PROFILE_IDS.filter(profile => {
		const selector = rows[profile];
		if (typeof selector !== "string" || selector.includes("/") || !selector.startsWith("@")) return false;
		if (input?.imageCount && profile !== "vision") return false;

		return true;
	});
}

function state(input: SubagentRoutingInput, eligible: readonly SubagentProfileId[]): DecisionState {
	const payload = {
		assignment: input.assignment,
		context: input.context?.slice(0, 12_000),
		structured: input.structured,
		imageCount: input.imageCount,
		isolated: input.isolated,
		requiresTools: input.requiresTools,
		eligibleProfiles: eligible,
	};
	const canonical = JSON.stringify(payload);
	return {
		snapshotId: createHash("sha256").update(canonical).digest("hex"),
		workspaceId: "subagent-routing",
		permissionScopeId: "subagent-routing",
		redactedFields: [],
		bytes: Buffer.byteLength(canonical),
		tier: 3,
		payload,
	};
}
function profileQuestion(eligible: readonly SubagentProfileId[]): ChoiceQuestion {
	return {
		kind: "choice",
		id: "worker_profile",
		version: 2,
		cacheable: true,
		instructions: roleClassificationInstructions,
		candidates: eligible.map(id => ({ id, label: id, text: LABELS[id] })),
	};
}
function questions(eligible: readonly SubagentProfileId[]): DecisionQuestion[] {
	return [
		profileQuestion(eligible),
		{
			kind: "score",
			id: "cross_file_dependence",
			version: 1,
			cacheable: true,
			instructions: "Rate how many files or components correctness depends on.",
			levels: ["One file or none.", "A few files in one component.", "Multiple components or unknown files."],
		},
		{
			kind: "score",
			id: "cost_of_a_wrong_result",
			version: 1,
			cacheable: true,
			instructions: "Rate the cost of a silently wrong or incomplete result.",
			levels: ["Cheap and obvious.", "One repeat cycle.", "Expensive or hard to detect."],
		},
		{
			kind: "noul",
			id: "requires_machine_readable_output",
			version: 1,
			cacheable: true,
			instructions: "Does success require a machine-readable result?",
			criteria: { true: "A schema or named fields are required.", false: "Free-form prose suffices." },
		},
		{
			kind: "noul",
			id: "requires_viewing_an_image",
			version: 1,
			cacheable: true,
			instructions: "Must the worker view an image?",
			criteria: { true: "Image evidence is required.", false: "Text suffices." },
		},
		{
			kind: "noul",
			id: "is_ambiguous",
			version: 1,
			cacheable: true,
			instructions: "Is the assignment's success condition ambiguous?",
			criteria: {
				true: "Competent workers could deliver materially different results.",
				false: "Success is clear.",
			},
		},
	];
}
function answer(result: DecisionResult, id: string) {
	return result.results[id]?.answer;
}
function consume(result: DecisionResult, eligible: readonly SubagentProfileId[]): DecisionOutcome<SubagentProfileId> {
	const picked = consumeChoice(
		result.results.worker_profile,
		profileQuestion(eligible),
		DECISION_THRESHOLDS.subagentRouting[result.provenance.backend],
	);
	if (!picked.ok) return { reason: picked.code };
	const candidate = picked.value as SubagentProfileId;
	const ambiguous = answer(result, "is_ambiguous");
	if (candidate === "mechanical_edit" && ambiguous?.kind === "noul" && ambiguous.noul >= 0.7)
		return { reason: "policy_gate" };
	const vision = answer(result, "requires_viewing_an_image");
	if (vision?.kind === "noul" && vision.noul >= 0.7 && candidate !== "vision") return { reason: "policy_gate" };
	return eligible.includes(candidate)
		? { applied: candidate, proposed: candidate, reason: "applied" }
		: { reason: "abstain_no_candidate" };
}

export async function routeSubagent(
	input: SubagentRoutingInput,
	ctx: DecisionEntryContext,
): Promise<SubagentRoutingDecision> {
	const configuredMode = resolveMode(ctx.settings, "subagentRouting");
	if (configuredMode === "off") return { profile: undefined, tier: "off", reason: "off" };
	const eligible = eligibleProfiles(ctx.settings, input, ctx.modelRegistry);
	if (eligible.length === 0) return { profile: undefined, tier: configuredMode, reason: "catalogue-empty" };
	const policy: DecisionPolicy<SubagentRoutingInput, SubagentProfileId> = {
		feature: "subagentRouting",
		policyVersion: 5,
		authority: DECISION_AUTHORITY.subagentRouting,
		thresholds: DECISION_THRESHOLDS.subagentRouting,
		buildState: () => state(input, eligible),
		buildQuestions: () => questions(eligible),
		decide: result => consume(result, eligible),
		fallback: () => ({ reason: "abstain_no_candidate" }),
	};
	const outcome = await decide(policy, input, ctx);
	const profile = (configuredMode === "automatic" ? outcome.applied : outcome.proposed) as
		| SubagentProfileId
		| undefined;
	const vision = outcome.result ? answer(outcome.result, "requires_viewing_an_image") : undefined;
	const requiresVision = input.imageCount > 0 || (vision?.kind === "noul" && vision.noul >= 0.7);
	if (!profile)
		return {
			requiresVision,
			profile: undefined,
			tier: configuredMode,
			reason: outcome.reason === "shadow_only" ? "shadow" : outcome.reason,
		};
	const selector = profileTable(ctx.settings)[profile];
	return {
		profile,
		requiresVision,
		tier: configuredMode,
		reason: outcome.reason,
		...(configuredMode === "automatic" ? { selector } : {}),
	};
}
