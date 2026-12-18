import { type ChoiceAnswer, Effort, type JudgmentResult } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";

const ORDER: readonly string[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
/** Experimental deterministic policy, not empirical confidence calibration. */
export const UNCERTAIN_EFFORT_POLICY = Object.freeze({
	confidence: 0.5,
	maxMargin: 0.1,
	minPairMass: 0.8,
	maxThirdMass: 0.1,
});

/** Only an adjacent, concentrated native near-tie is resolved downward. Broad uncertainty is not evidence of an easy task. */
export function resolveUncertainEffort<L extends string>(
	answer: ChoiceAnswer<string>,
	allowed: readonly L[],
	confidenceKind: JudgmentResult["confidenceKind"],
): L | undefined {
	const choice = allowed.find(level => level === answer.choice);
	if (choice === undefined) return undefined;
	// Categorical fallbacks carry one-hot values for parsing compatibility, never measured confidence.
	if (confidenceKind !== "distribution") return choice;
	const probabilities = answer.probabilities;
	if (
		!probabilities ||
		typeof probabilities !== "object" ||
		Array.isArray(probabilities) ||
		!Number.isFinite(answer.confidence) ||
		answer.confidence < 0 ||
		answer.confidence > 1
	)
		return undefined;
	const keys = Object.keys(probabilities);
	if (keys.length !== allowed.length || keys.some(key => !allowed.includes(key as L))) return undefined;
	let sum = 0;
	for (const key of allowed) {
		const value = probabilities[key];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return undefined;
		sum += value;
	}
	if (Math.abs(sum - 1) > 0.02) return undefined;
	const ranked = [...allowed].sort(
		(a, b) => probabilities[b] - probabilities[a] || ORDER.indexOf(a) - ORDER.indexOf(b),
	);
	const first = ranked[0];
	const second = ranked[1];
	if (!first || probabilities[answer.choice] + 1e-6 < probabilities[first]) return undefined;
	if (!second || answer.confidence >= UNCERTAIN_EFFORT_POLICY.confidence) return choice;
	const margin = probabilities[first] - probabilities[second];
	const pairMass = probabilities[first] + probabilities[second];
	const thirdMass = ranked[2] === undefined ? 0 : probabilities[ranked[2]];
	const firstIndex = ORDER.indexOf(first);
	const secondIndex = ORDER.indexOf(second);
	if (
		firstIndex < 0 ||
		secondIndex < 0 ||
		Math.abs(firstIndex - secondIndex) !== 1 ||
		margin > UNCERTAIN_EFFORT_POLICY.maxMargin ||
		pairMass < UNCERTAIN_EFFORT_POLICY.minPairMass ||
		thirdMass > UNCERTAIN_EFFORT_POLICY.maxThirdMass
	)
		return choice;
	const resolved = firstIndex < secondIndex ? first : second;
	if (resolved !== answer.choice)
		logger.debug("Resolved an adjacent native effort near-tie", {
			choice: answer.choice,
			resolved,
			confidence: answer.confidence,
			margin,
			pairMass,
		});
	return resolved;
}
