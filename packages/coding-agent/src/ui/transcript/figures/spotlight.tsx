/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Spotlight notice under a shaped tool result: one native line (role
 * `omp.tool.spotlight`, key `spotlight:<toolCallId>`) saying what shaping
 * saved, with a hover card charting the original's heat. Muted for a cut
 * that was held back (held out, or kept whole for editing) or carries no
 * original, accent with a pulsing star for an applied one. The terminal
 * shows nothing.
 *
 * A grouped read's files share one {@link GroupedSpotlightNotice}: the
 * applied savings summed apart from what held-back files would save, its
 * click opening the only file with an original directly or asking the host
 * to choose among several.
 */
import { formatNumber } from "@oh-my-pi/pi-utils";
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import type { TspPropNode, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import {
	type SpotlightDetails,
	type SpotlightOriginal,
	type SpotlightReason,
	spotlightDetails,
} from "../../../tools/details/spotlight";

/** The notice's action: open the result's Spotlight sheet. */
const SPOTLIGHT_ACT = "spotlight";
/** Bars at most in the hover card's chart; a longer original's lines share bars. */
const CARD_BARS = 120;
/** Heat digit from which a line counts as hot. */
const HOT_DIGIT = 9;
/** Nerd Font `fa-star`: shaping changed what the model saw. */
const STAR = "\uf005";
/** Nerd Font `md-star_shooting_outline`: past {@link SHOOTING_STAR_TOKENS} saved. */
const SHOOTING_STAR = "\u{f1742}";
const SHOOTING_STAR_TOKENS = 10_000;

/** Tones of the reasons that show a line. */
const SHOWN: Readonly<Record<string, TspTone>> = { a: "accent", s: "neutral", n: "user", c: "info" };
/** Bar tones, the most notable first (`muted`: a line hidden for no notable reason). */
const BAR_TONES: readonly TspTone[] = ["error", "accent", "user", "info", "neutral", "muted"];

function reasonAt(original: SpotlightOriginal, line: number): SpotlightReason | undefined {
	const c = original.why?.[line];
	return c !== undefined && "asncbrf-".includes(c) ? (c as SpotlightReason) : undefined;
}

/** A line's heat in 0–1, or undefined when Spotlight never scored it. */
function heatAt(heat: string, line: number): number | undefined {
	const c = heat.charCodeAt(line);
	return c >= 48 && c <= 57 ? (c - 48) / 9 : undefined;
}

/**
 * A line's tone: why it was shown (`accent` score, `neutral` structure, `user`
 * named, `info` context); a hidden line `error` when it scored hot, else
 * `muted`; none without a reason.
 */
function lineTone(original: SpotlightOriginal, line: number): TspTone | undefined {
	const reason = reasonAt(original, line);
	if (reason === undefined || reason === "-") return undefined;
	const shown = SHOWN[reason];
	if (shown) return shown;
	const c = original.heat.charCodeAt(line);
	return c >= 48 + HOT_DIGIT && c <= 57 ? "error" : "muted";
}

/** The hover card: the heat as bars (each its lines' hottest, toned by their most notable reason), then the counts. */
function heatCard(original: SpotlightOriginal, heldBack: boolean): TspPropNode {
	const lines = original.heat.length;
	const bars = Math.min(CARD_BARS, lines);
	const series: { value: number; tone?: TspTone }[] = [];
	for (let bar = 0; bar < bars; bar++) {
		let value = 0;
		let best = BAR_TONES.length;
		for (let line = Math.floor((bar * lines) / bars); line < Math.floor(((bar + 1) * lines) / bars); line++) {
			value = Math.max(value, heatAt(original.heat, line) ?? 0);
			const tone = lineTone(original, line);
			if (tone !== undefined) best = Math.min(best, BAR_TONES.indexOf(tone));
		}
		series.push(best < BAR_TONES.length ? { value, tone: BAR_TONES[best] } : { value });
	}
	let scored = 0;
	let hot = 0;
	for (let line = 0; line < (original.why?.length ?? 0); line++) {
		if (reasonAt(original, line) === "a") scored++;
		else if (lineTone(original, line) === "error") hot++;
	}
	const kept = original.kept.reduce((sum, [from, to]) => sum + to - from + 1, 0);
	const count = (n: number): string => n.toLocaleString("en-US");
	const facts = [`${heldBack ? "would keep" : "kept"} ${count(kept)} of ${count(original.lines)} lines`];
	if (scored > 0) facts.push(`${count(scored)} by score`);
	if (hot > 0) facts.push(`${count(hot)} cut though hot`);
	return {
		k: "col",
		p: { gap: "xs" },
		c: [
			{ k: "chart", p: { kind: "bars", size: "sm", min: 0, max: 1, series } },
			{ k: "text", p: { spans: [{ t: facts.join(" · "), s: "muted" }] } },
		],
	};
}

/** Tokens saved against the plain result (negative: it cost more). */
function savingOf(spotlight: SpotlightDetails): number {
	return spotlight.plainTokens === undefined ? spotlight.savedTokens : spotlight.plainTokens - spotlight.outTokens;
}

/** Whether shaping was held back (held out, or kept whole for editing): the model saw the original. */
function heldBackOf(spotlight: SpotlightDetails): boolean {
	return spotlight.holdout === true || spotlight.gated === true;
}

/** Tokens shaping actually kept from the model: zero for a held-back cut, one without an original, or one that cost more. */
export function appliedSpotlightSavings(spotlight: SpotlightDetails): number {
	if (!spotlight.original || heldBackOf(spotlight)) return 0;
	return Math.max(0, savingOf(spotlight));
}

/** One result's outcome in words (`saved 1.2K toks`, `held out · would save 300 toks`, …). */
export function spotlightOutcome(spotlight: SpotlightDetails): string {
	const saving = savingOf(spotlight);
	if (heldBackOf(spotlight)) {
		const why = spotlight.gated ? "kept whole for editing" : "held out";
		return `${why} · would save ${formatNumber(Math.max(0, saving))} toks`;
	}
	return saving > 0 ? `saved ${formatNumber(saving)} toks` : `reshaped, +${formatNumber(-saving)} toks`;
}

/** The notice line. */
function noticeSpans(spotlight: SpotlightDetails): TspSpan[] {
	if (heldBackOf(spotlight)) return [{ t: `spotlight: ${spotlightOutcome(spotlight)}` }];
	return [
		{ t: savingOf(spotlight) > SHOOTING_STAR_TOKENS ? SHOOTING_STAR : STAR, s: "icon", fx: "pulse" },
		{ t: `spotlight: ${spotlightOutcome(spotlight)}` },
	];
}

/** The notice of one shaped result. */
export function SpotlightNotice(props: {
	readonly toolCallId: string;
	readonly spotlight: SpotlightDetails;
	readonly hidden?: Reactive<boolean | undefined>;
	/** Open the result's Spotlight sheet: a notice with an original activates it (click, Enter). */
	readonly onOpen?: () => void;
}): JSXNode {
	const spotlight = props.spotlight;
	const heldBack = heldBackOf(spotlight);
	return (
		<text
			role="omp.tool.spotlight"
			propKey={`spotlight:${props.toolCallId}`}
			tone={spotlight.original && !heldBack ? "accent" : "muted"}
			spans={noticeSpans(spotlight)}
			hovercard={spotlight.original ? heatCard(spotlight.original, heldBack) : undefined}
			hidden={() => (read(props.hidden) ? true : undefined)}
			actions={spotlight.original && props.onOpen ? { click: SPOTLIGHT_ACT } : undefined}
			onAction={act => {
				if (act === SPOTLIGHT_ACT) props.onOpen?.();
			}}
		/>
	);
}

/** One file of a grouped read: its call, how the group names it, its trace and the text the model saw. */
export interface SpotlightGroupItem {
	readonly toolCallId: string;
	readonly label: string;
	readonly spotlight: SpotlightDetails;
	readonly reduced: string;
}

/** Results as Spotlight items: those shaping cut (with an original) or held back. */
function shapedItems(items: readonly SpotlightGroupItem[]): SpotlightGroupItem[] {
	return items.filter(item => item.spotlight.original !== undefined || heldBackOf(item.spotlight));
}

/** The totals of shaped `items`: the applied ones' savings (and net, negative when they cost more) apart from the held-back ones'. */
function totalsOf(items: readonly SpotlightGroupItem[]): {
	readonly applied: number;
	readonly held: number;
	readonly saved: number;
	readonly net: number;
	readonly wouldSave: number;
} {
	let applied = 0;
	let held = 0;
	let saved = 0;
	let net = 0;
	let wouldSave = 0;
	for (const { spotlight } of items) {
		if (heldBackOf(spotlight)) {
			held++;
			wouldSave += Math.max(0, savingOf(spotlight));
		} else {
			applied++;
			saved += appliedSpotlightSavings(spotlight);
			net += savingOf(spotlight);
		}
	}
	return { applied, held, saved, net, wouldSave };
}

/** The star of `saved` tokens: a shooting star past {@link SHOOTING_STAR_TOKENS}. */
function starSpan(saved: number): TspSpan {
	return { t: saved > SHOOTING_STAR_TOKENS ? SHOOTING_STAR : STAR, s: "icon", fx: "pulse" };
}

/** The grouped notice line: the applied savings first, then what the held-back files would save. */
function groupSpans(items: readonly SpotlightGroupItem[]): TspSpan[] {
	const files = (n: number): string => `${n.toLocaleString("en-US")} ${n === 1 ? "file" : "files"}`;
	const { applied, held, saved, net, wouldSave } = totalsOf(items);
	const heldText = `${files(held)} held back · would save ${formatNumber(wouldSave)} toks`;
	if (applied === 0) return [{ t: `spotlight: ${heldText}` }];
	const outcome =
		saved > 0 || net >= 0 ? `saved ${formatNumber(saved)} toks` : `reshaped, +${formatNumber(-net)} toks`;
	return [starSpan(saved), { t: `spotlight: ${outcome} in ${files(applied)}${held > 0 ? ` · ${heldText}` : ""}` }];
}

/** Where activating a Spotlight indicator goes. */
export interface SpotlightOpeners {
	/** Open one file's Spotlight sheet. */
	readonly onOpen?: (spotlight: SpotlightDetails, reduced: string) => void;
	/** Choose among several files with an original, then open the chosen one's sheet. */
	readonly onChoose?: (items: readonly SpotlightGroupItem[]) => void;
}

/** What activating shaped `items` does: open the only one with an original, or choose among several; none: nothing to open. */
function openerOf(items: readonly SpotlightGroupItem[], openers: SpotlightOpeners): (() => void) | undefined {
	const openable = items.filter(item => item.spotlight.original !== undefined);
	const only = openable.length === 1 ? openable[0] : undefined;
	if (only) return openers.onOpen && (() => openers.onOpen?.(only.spotlight, only.reduced));
	return openable.length > 1 && openers.onChoose ? () => openers.onChoose?.(openable) : undefined;
}

/** Each file's outcome, a line each. */
function filesCard(items: readonly SpotlightGroupItem[]): TspPropNode {
	return {
		k: "col",
		p: { gap: "xs" },
		c: items.map(item => ({
			k: "text",
			p: { spans: [{ t: item.label }, { t: ` · ${spotlightOutcome(item.spotlight)}`, s: "muted" }] },
		})),
	};
}

/**
 * The notice of a grouped read's shaped files (those with an original or held back; none: nothing).
 * One such file draws its own {@link SpotlightNotice}; several share one line keyed by the first, its
 * hover card listing each file's outcome. Activating it opens the only file with an original through
 * `onOpen`, or hands several to `onChoose`.
 */
export function GroupedSpotlightNotice(
	props: SpotlightOpeners & {
		readonly items: readonly SpotlightGroupItem[];
		readonly hidden?: Reactive<boolean | undefined>;
	},
): JSXNode {
	const items = shapedItems(props.items);
	const first = items[0];
	if (!first) return undefined;
	const open = openerOf(items, props);
	if (items.length === 1) {
		return (
			<SpotlightNotice
				toolCallId={first.toolCallId}
				spotlight={first.spotlight}
				hidden={props.hidden}
				onOpen={open}
			/>
		);
	}
	return (
		<text
			role="omp.tool.spotlight"
			propKey={`spotlight:${first.toolCallId}`}
			tone={items.some(item => !heldBackOf(item.spotlight)) ? "accent" : "muted"}
			spans={groupSpans(items)}
			hovercard={filesCard(items)}
			hidden={() => (read(props.hidden) ? true : undefined)}
			actions={open ? { click: SPOTLIGHT_ACT } : undefined}
			onAction={act => {
				if (act === SPOTLIGHT_ACT) open?.();
			}}
		/>
	);
}

/** A tool result as a Spotlight item when shaping cut it (it carries an original) or held it back; else undefined. */
export function spotlightItem(
	toolCallId: string,
	label: string,
	result: { readonly content: readonly { readonly text?: string }[]; readonly details?: unknown },
): SpotlightGroupItem | undefined {
	const spotlight = spotlightDetails(result.details);
	if (!spotlight || !(spotlight.original || heldBackOf(spotlight))) return undefined;
	return { toolCallId, label, spotlight, reduced: result.content.map(part => part.text ?? "").join("") };
}
