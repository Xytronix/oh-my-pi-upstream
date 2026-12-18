import { Effort, THINKING_EFFORTS } from "../effort";
import type { CursorRequestedModel, ThinkingConfig } from "../types";

type Parameters = CursorRequestedModel["parameters"];

interface AvailableVariant {
	parameters: Parameters;
	maxMode: boolean;
	defaultNonMax: boolean;
	defaultMax: boolean;
	legacySlug?: string;
	variantId?: string;
	name?: string;
}

interface CursorModelSelection {
	id: string;
	name?: string;
	contextWindow?: number;
	cursorRequestedModels: Record<string, CursorRequestedModel>;
	thinking?: ThinkingConfig;
}

const EFFORT_PARAMETERS: Readonly<Record<string, true>> = { reasoning_effort: true, effort: true, reasoning: true };
const EFFORT_VALUES: Readonly<Record<string, Effort | "off">> = {
	none: "off",
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	"extra-high": Effort.XHigh,
	max: Effort.Max,
};

function stringField(record: object, key: string): string | undefined {
	const value: unknown = Reflect.get(record, key);
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function tokenLimit(record: object, key: string): number | undefined {
	const value: unknown = Reflect.get(record, key);
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parametersFrom(raw: unknown): Parameters {
	if (!Array.isArray(raw)) return [];
	const parameters: Parameters = [];
	for (const value of raw) {
		if (typeof value !== "object" || value === null) continue;
		const id = stringField(value, "id");
		const parameterValue = stringField(value, "value");
		if (id !== undefined && parameterValue !== undefined) parameters.push({ id, value: parameterValue });
	}
	return parameters;
}

function variantEffort(variant: AvailableVariant): Effort | "off" | undefined {
	if (variant.parameters.some(parameter => parameter.id === "thinking" && parameter.value === "false")) return "off";
	const effort = variant.parameters.find(parameter => EFFORT_PARAMETERS[parameter.id]);
	if (effort) return EFFORT_VALUES[effort.value];
	return variant.parameters.some(parameter => parameter.id === "thinking" && parameter.value === "true")
		? Effort.High
		: undefined;
}

function cleanDisplayName(value: string): string {
	return value
		.replace(/[\p{Cf}\u0000-\u001f\u007f]/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

function laneQualifiers(variant: AvailableVariant): { id: string[]; name: string[]; fast: boolean } {
	const parameters = variant.parameters
		.filter(parameter => !EFFORT_PARAMETERS[parameter.id] && parameter.id !== "thinking")
		.toSorted((a, b) => {
			const aRank = a.id === "context" ? 0 : a.id === "fast" ? 1 : 2;
			const bRank = b.id === "context" ? 0 : b.id === "fast" ? 1 : 2;
			return aRank - bRank || a.id.localeCompare(b.id) || a.value.localeCompare(b.value);
		});
	const id: string[] = [];
	const name: string[] = [];
	let fast = false;
	for (const parameter of parameters) {
		if (parameter.id === "context") {
			id.push(parameter.value.toLowerCase());
			name.push(parameter.value.replace(/([km])$/i, (_, unit: string) => unit.toUpperCase()));
		} else if (parameter.id === "fast") {
			fast = parameter.value === "true";
			if (fast) name.push("Fast");
		} else {
			const key = parameter.id
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "");
			const value = parameter.value
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "");
			if (key && value) id.push(`${key}-${value}`);
			name.push(
				`${parameter.id.replace(/[_-]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase())}: ${parameter.value}`,
			);
		}
	}
	if (id.length === 0 && variant.maxMode) {
		id.push("max");
		name.push("Max");
	}
	if (fast) id.push("fast");
	return { id, name, fast };
}

function laneDisplayName(
	modelId: string,
	clientName: string | undefined,
	variant: AvailableVariant,
	includeQualifiers: boolean,
): string {
	const fallback = variant.name ?? modelId;
	let base = cleanDisplayName(clientName ?? fallback);
	if (clientName === undefined) {
		base = base.replace(/\s+(?:none|minimal|low|medium|high|xhigh|extra[- ]high|max)(?:\s+fast)?$/i, "").trim();
	}
	const qualifiers = laneQualifiers(variant);
	if (qualifiers.fast && !/\bfast\b/i.test(base)) base += " Fast";
	if (!includeQualifiers) return base;
	const labels = qualifiers.name.filter(
		label => label !== "Fast" && !base.toLowerCase().includes(label.toLowerCase()),
	);
	return labels.length ? `${base} (${labels.join(", ")})` : base;
}

function laneLogicalId(modelId: string, variant: AvailableVariant, usedIds: Set<string>): string {
	const qualifiers = laneQualifiers(variant).id;
	const base = `${modelId}-${qualifiers.length ? qualifiers.join("-") : "variant"}`;
	let id = base;
	let suffix = 2;
	while (usedIds.has(id)) id = `${base}-${suffix++}`;
	usedIds.add(id);
	return id;
}
function laneKey(variant: AvailableVariant): string {
	return JSON.stringify([
		variant.maxMode,
		variant.parameters
			.filter(parameter => !EFFORT_PARAMETERS[parameter.id] && parameter.id !== "thinking")
			.toSorted((a, b) => a.id.localeCompare(b.id)),
	]);
}

function contextWindow(record: object, variant: AvailableVariant): number | undefined {
	const context = variant.parameters.find(parameter => parameter.id === "context")?.value;
	const match = context === undefined ? undefined : /^(\d+)([km])$/i.exec(context);
	if (match) {
		const value = Number(match[1]) * (match[2]?.toLowerCase() === "m" ? 1_000_000 : 1_000);
		if (Number.isSafeInteger(value) && value > 0) return value;
	}
	return (
		(variant.maxMode ? tokenLimit(record, "contextTokenLimitForMaxMode") : undefined) ??
		tokenLimit(record, "contextTokenLimit")
	);
}

/**
 * Explode the official catalog into legacy selectors and friendly parameter lanes.
 * Only this discovery boundary understands AvailableModels metadata; downstream
 * code stores and sends the declared request tuple unchanged.
 */
export function cursorModelSelections(record: object): CursorModelSelection[] {
	const modelId = stringField(record, "name");
	const clientDisplayName = stringField(record, "clientDisplayName");
	const rawVariants: unknown = Reflect.get(record, "variants");
	if (!modelId || !Array.isArray(rawVariants)) return [];
	const variants: AvailableVariant[] = [];
	for (const raw of rawVariants) {
		if (typeof raw !== "object" || raw === null) continue;
		variants.push({
			parameters: parametersFrom(Reflect.get(raw, "parameterValues")),
			maxMode: Reflect.get(raw, "isMaxMode") === true || Reflect.get(record, "supportsNonMaxMode") === false,
			defaultNonMax: Reflect.get(raw, "isDefaultNonMaxConfig") === true,
			defaultMax: Reflect.get(raw, "isDefaultMaxConfig") === true,
			legacySlug: stringField(raw, "legacySlug"),
			variantId: stringField(raw, "variantStringRepresentation"),
			name: stringField(raw, "displayName"),
		});
	}
	const legacy = new Map<string, AvailableVariant>();
	for (const variant of variants) {
		if (!variant.legacySlug) continue;
		const previous = legacy.get(variant.legacySlug);
		// The same slug can occur at 256k and 500k. Ordinary selectors must
		// never acquire max mode merely because that variant arrived last.
		if (!previous || (previous.maxMode && !variant.maxMode)) legacy.set(variant.legacySlug, variant);
	}
	const officialDefault =
		variants.find(variant => variant.defaultNonMax) ?? variants.find(variant => variant.defaultMax);
	const officialEffort = officialDefault === undefined ? undefined : variantEffort(officialDefault);
	const selections: CursorModelSelection[] = [];
	const makeSelection = (id: string, variant: AvailableVariant, explicit: boolean): CursorModelSelection => {
		const lane = laneKey(variant);
		const candidates = explicit ? variants : [...legacy.values()];
		const laneVariants = candidates.filter(candidate => laneKey(candidate) === lane);
		const routes: Record<string, CursorRequestedModel> = {};
		const effortRouting: Partial<Record<Effort | "off", string>> = {};
		for (const candidate of laneVariants) {
			const key = explicit ? candidate.variantId : candidate.legacySlug;
			if (!key) continue;
			routes[key] = { modelId, parameters: candidate.parameters, maxMode: candidate.maxMode };
			const effort = variantEffort(candidate);
			if (effort !== undefined && effortRouting[effort] === undefined) effortRouting[effort] = key;
		}
		// Models without a legacy slug still have an official exact identity.
		routes[id] ??= { modelId, parameters: variant.parameters, maxMode: variant.maxMode };
		const efforts = THINKING_EFFORTS.filter(effort => effortRouting[effort] !== undefined);
		const preferredEffort = explicit ? variantEffort(variant) : officialEffort;
		const defaultLevel =
			preferredEffort === "off"
				? undefined
				: preferredEffort !== undefined && efforts.includes(preferredEffort)
					? preferredEffort
					: efforts.includes(Effort.High)
						? Effort.High
						: efforts[0];
		let thinking: ThinkingConfig | undefined;
		if (efforts.length > 0 && Reflect.get(record, "supportsThinking") !== false) {
			const requiresEffort = effortRouting.off === undefined;
			// Off/no effort on a mandatory-reasoning lane selects its official
			// default, not the first (often low) variant in server order.
			if (requiresEffort && defaultLevel !== undefined) effortRouting.off = effortRouting[defaultLevel];
			thinking = { mode: "effort", efforts, effortRouting, requiresEffort, defaultLevel };
		}
		const window = contextWindow(record, variant);
		return {
			id,
			name: laneDisplayName(modelId, clientDisplayName, variant, explicit),
			...(window === undefined ? {} : { contextWindow: window }),
			cursorRequestedModels: routes,
			...(thinking === undefined ? {} : { thinking }),
		};
	};
	for (const [slug, variant] of legacy) selections.push(makeSelection(slug, variant, false));
	// One extra row per non-legacy lane (for example 500k context). Its effort
	// siblings stay reachable through that row's effort routing, not as
	// separate picker entries.
	const lanes = new Set([...legacy.values()].map(laneKey));
	const explicitByLane = new Map<string, AvailableVariant>();
	for (const variant of variants) {
		if (!variant.variantId || lanes.has(laneKey(variant))) continue;
		const current = explicitByLane.get(laneKey(variant));
		if (!current || (variantEffort(current) !== officialEffort && variantEffort(variant) === officialEffort)) {
			explicitByLane.set(laneKey(variant), variant);
		}
	}
	const usedIds = new Set(selections.map(selection => selection.id));
	const friendlyLanes = [...explicitByLane.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [, variant] of friendlyLanes) {
		selections.push(makeSelection(laneLogicalId(modelId, variant, usedIds), variant, true));
	}
	return selections;
}
