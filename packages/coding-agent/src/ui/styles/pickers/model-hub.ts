/**
 * The /models hub's terminal look (`picker` with `term.role =
 * "omp.model-hub"`): the hub frame (`hub-frame`) with the scope sidebar, a
 * body showing the selection-scope row (Global, Session, Project, with the
 * status) over the Roles view, a signed-out provider's pane, the kind tabs
 * and the model list, or an open native Judge route form; and a footer of
 * key hints or the open strip (role chips, thinking levels, a name field).
 *
 * Its widget routes the pointer to {@link ModelHubState.routeMouse}.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import {
	COMPACTION_INPUT_HINT,
	compactionConfirmPending,
	MODEL_KIND_TABS,
	type ModelHubState,
	NAME_INPUT_HINT,
	policyEffortsLabel,
	policyGrantHint,
	ROLE_TABS,
	type RolesRow,
	roleFastLabel,
	roleFastStepLabel,
	scopeLabel,
	scopeRowRanges,
	type SidebarEntry,
	type StripState,
	tierStepLabel,
} from "../../overlays/pickers/model-hub-state";
import {
	nativeEditorSubmitLabel,
	nativeRequestPreview,
	type NativeRouteEditor,
	shownLine,
} from "../../overlays/pickers/model-hub-native-route";
import { getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { keyLabel } from "../../keys/hints";
import { bindingGlyph, keyLabels, selectNavGlyphs } from "../panels/common";
import { caretField } from "./common";
import {
	type HubChipRange,
	hubChipRow,
	hubChipWindowStart,
	hubFrameRows,
	hubGeometry,
	hubSidebarRows,
} from "./hub-frame";
import { modelBrowserRows, segmentTrack, themeThinkingGlyph } from "./model-browser";
import { providerGlyph } from "../provider-glyphs";

/** What the hub's picker carries in `term`. */
export type ModelHubTerm = {
	readonly role: "omp.model-hub";
	readonly hub: ModelHubState;
};

function spansText(theme: Theme, spans: readonly TspSpan[]): string {
	return spans.map(span => (span.s ? theme.style(span.s, span.t) : span.t)).join("");
}

function hubOf(node: UiNode): ModelHubState {
	// The role is set only by `ModelHub`, which always gives `term.hub`.
	const props = node.props() as { term: ModelHubTerm };
	return props.term.hub;
}

/** A sidebar entry's icon, annotation and dimming. */
function sidebarStyle(theme: Theme, hub: ModelHubState, entry: SidebarEntry, index: number, now: number) {
	const symbol = (key: string): string => theme.symbols.symbol(key);
	const counts = hub.searchCounts;
	let matches: number | undefined;
	if (counts) {
		if (entry.kind === "provider" && !entry.locked) matches = counts.get(entry.providerId ?? "") ?? 0;
		else if (entry.kind === "recent") matches = hub.recentSearchCount;
		else if (entry.kind === "all") matches = hub.searchTotal;
	}
	// Entries a search cannot reach dim but keep their place.
	const muted =
		entry.locked === true ||
		matches === 0 ||
		(counts !== null && (entry.kind === "roles" || entry.kind === "policy"));
	// A provider entry leads with its glyph; a locked one keeps the status symbol so it
	// stays distinct from a connected one without colour.
	const icon =
		entry.kind === "recent"
			? symbol("icon.time")
			: entry.kind === "roles"
				? symbol("icon.extensionSkill")
				: entry.kind === "policy"
					? symbol("status.success")
					: entry.kind === "all"
						? symbol("icon.model")
						: (!entry.locked && entry.providerId && providerGlyph(theme.symbols, entry.providerId)) ||
							symbol(muted ? "status.shadowed" : "status.enabled");
	const frames = theme.symbols.spinnerFrames;
	const annotation = hub.isRefreshing(entry.providerId)
		? theme.style("warning", frames[Math.floor(now / 80) % frames.length] ?? "")
		: theme.style("dim", matches !== undefined ? String(matches) : (entry.annotation ?? ""));
	return {
		icon: theme.style(muted ? "dim" : entry.kind === "provider" ? "success" : "accent", icon),
		annotation,
		muted,
		hovered: index === hub.sidebarHover,
	};
}

/** The body's status text: applying, a route test, a Judge warning, the pick in progress, else the scope. */
function statusRow(theme: Theme, hub: ModelHubState, width: number): string {
	const cut = (text: string): string => truncate(text, width, theme.symbols.ellipsis);
	if (hub.assignmentPending)
		return cut(theme.style("accent", hub.nativeEditor ? " Saving native route…" : " Applying model…"));
	const test = hub.nativeTestStatus();
	if (test) return cut(theme.style(test.style, ` ${test.text}`));
	const warning = hub.judgeWarning();
	if (warning) return cut(theme.style("error", ` ${warning}`));
	const assigning = hub.assigning;
	if (assigning !== null) {
		const enter = keyLabel(theme, "enter");
		const cancel = bindingGlyph("tui.select.cancel", "escape", theme);
		if (assigning.kind === "fallbackKey")
			return cut(
				theme.style("accent", ` New fallback chain — ${enter} picks the model it protects, ${cancel} cancels`),
			);
		if (assigning.kind === "grant")
			return cut(theme.style("accent", ` New task model: ${enter} grants the picked model, ${cancel} cancels`));
		const info = hub.source.getRoleInfo(assigning.role);
		const label = theme.style("accent strong", info.tag ?? info.name ?? assigning.role);
		if (assigning.kind === "fallback") {
			const verb = assigning.index === null ? "Adding fallback for" : "Replacing fallback of";
			return cut(
				`${theme.style("accent", ` ${verb} `)}${label}${theme.style("accent", ` — ${enter} picks the fallback model, ${cancel} cancels`)}`,
			);
		}
		const scope = hub.source.modelRoleStorage === "session" ? " (this session)" : "";
		return cut(
			`${theme.style("accent", " Assigning ")}${label}${theme.style("accent", `${scope} — ${enter} assigns, ${cancel} cancels`)}`,
		);
	}
	const entry = hub.activeEntry();
	const scoped = hub.scoped ? " · --models scope" : "";
	if (hub.configError && entry.kind !== "provider") return cut(theme.style("error", ` ${hub.configError}`));
	let text: string;
	switch (entry.kind) {
		case "recent":
			text = `Recently used models${scoped}`;
			break;
		case "roles": {
			// Project has no retry fallbacks.
			const fallbackHint =
				hub.selectionScope === "project"
					? ""
					: " — f adds a retry fallback, cleared roles fall back to auto-selection";
			text = `${hub.scopeSummary(true)}${fallbackHint}`;
			break;
		}
		case "policy":
			text = hub.policySummary();
			break;
		case "provider":
			text = entry.locked
				? `${entry.label} · not configured`
				: hub.isRefreshing(entry.providerId)
					? `${entry.label} · refreshing model list…`
					: `${entry.label} · ${entry.annotation ?? "0"} models${scoped}`;
			break;
		default:
			text = `${hub.scopeSummary(false)}${scoped}`;
	}
	return cut(theme.style("muted", ` ${text}`));
}

/** The body's first row: the selection scopes (the selected one highlighted, each clickable), then the status. */
function scopeRow(theme: Theme, hub: ModelHubState, width: number): string {
	let line = " ";
	for (const { scope } of scopeRowRanges(hub.selectionScopes())) {
		const label = ` ${scopeLabel(scope)} `;
		line +=
			scope === hub.selectionScope
				? theme.bg("selectedBg", theme.style("accent strong", label))
				: theme.style("muted", label);
		line += " ";
	}
	line += theme.style("dim", "Ctrl+S ·");
	const remaining = width - visibleWidth(line);
	if (remaining > 0) line += statusRow(theme, hub, remaining);
	return truncate(line, width, theme.symbols.ellipsis);
}

/** A rows-view row cut to `width`; the hover band fills it. */
function finishRow(theme: Theme, line: string, width: number, hovered: boolean): string {
	const out = truncate(line, width, theme.symbols.ellipsis);
	return hovered ? theme.bg("selectedBg", padTo(out, width)) : out;
}

const ROUTE_REQUIRED = " · native route required";

/** `◒ high`: an effort as the rows show it. */
function effortText(theme: Theme, level: ConfiguredThinkingLevel): string {
	const glyph = themeThinkingGlyph(theme, level);
	const label = getConfiguredThinkingLevelMetadata(level).label;
	return theme.style("dim", glyph ? `${glyph} ${label}` : label);
}

/** `line` with `right` pinned to the row's end at `width` when both fit. */
function withRight(line: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	const lineWidth = visibleWidth(line);
	return rightWidth > 0 && lineWidth + rightWidth + 2 <= width
		? `${line}${" ".repeat(width - lineWidth - rightWidth - 1)}${right}`
		: line;
}

/** A chain entry's row: its branch `indent` cells in, its model with a Judge or policy warning, its explicit effort right. */
function fallbackRowLine(
	theme: Theme,
	hub: ModelHubState,
	row: Extract<RolesRow, { kind: "fallback" }>,
	cursor: string,
	selected: boolean,
	indent: number,
	width: number,
): string {
	const branch = theme.style("dim", `${"".padEnd(indent)}↳`);
	const model = theme.style(selected ? "accent" : "muted", row.model);
	const outside = hub.fallbackPolicyWarning(row);
	const warning = hub.judgeRowError(row)
		? theme.style("error", ROUTE_REQUIRED)
		: outside
			? theme.style("dim", ` · ${outside}`)
			: "";
	const level = row.thinkingLevel === undefined ? "" : effortText(theme, row.thinkingLevel);
	return withRight(` ${cursor} ${branch} ${model}${warning}`, level, width);
}

/** The rows window's `↑ n more   ↓ m more` line; undefined while every row fits. */
function overflowLine(
	theme: Theme,
	hub: ModelHubState,
	window: { start: number; end: number; overflow: boolean },
	width: number,
): string | undefined {
	if (!window.overflow) return undefined;
	const parts: string[] = [];
	if (window.start > 0) parts.push(`↑ ${window.start} more`);
	if (hub.rolesRows.length > window.end) parts.push(`↓ ${hub.rolesRows.length - window.end} more`);
	return truncate(theme.style("dim", `   ${parts.join("   ")}`), width, theme.symbols.ellipsis);
}

/** The Roles view under the status row: role tabs, the rows window, the cycle line. */
function rolesView(theme: Theme, hub: ModelHubState, width: number, rows: number): string[] {
	const symbol = (key: string): string => theme.symbols.symbol(key);
	const cut = (text: string): string => truncate(text, width, theme.symbols.ellipsis);
	const { names, active } = hub.presets();
	const presetKeys =
		hub.browser.query.length > 0
			? keyLabels(theme, ["ctrl+left", "ctrl+right"])
			: `${keyLabels(theme, ["ctrl+left", "ctrl+right"])} · ${keyLabels(theme, ["p", "shift+p"])}`;
	const preset =
		names.length > 0
			? `   ${theme.style("dim", "Preset:")} ${active ? theme.style("accent", active) : theme.style("muted", "custom")}  ${theme.style("dim", presetKeys)}`
			: "";
	const tabs = segmentTrack(
		theme,
		ROLE_TABS.map(tab => (tab === "kind" ? "kinds" : tab)),
		Math.max(0, ROLE_TABS.indexOf(hub.roleTab)),
	);
	const lines = [
		cut(
			`${theme.style("dim", " Roles:")} ${tabs}  ${theme.style("dim", keyLabels(theme, ["alt+left", "alt+right"]))}${preset}`,
		),
	];
	let tagWidth = 0;
	for (const row of hub.rolesRows) {
		if (row.kind !== "role") continue;
		const info = hub.source.getRoleInfo(row.role);
		tagWidth = Math.max(tagWidth, visibleWidth(info.tag ?? info.name ?? row.role));
	}
	const cycle = hub.cycleOrder();
	const listFocused = hub.focus === "list";
	const window = hub.rolesWindow();
	const routeRequired = theme.style("error", ROUTE_REQUIRED);
	for (let i = window.start; i < window.end; i++) {
		const row = hub.rolesRows[i]!;
		const selected = i === hub.roleIndex;
		const hovered = i === hub.roleHover;
		// The unfocused pane draws no cursor; the accent text still marks the row.
		const cursor = selected && listFocused ? theme.style("accent", symbol("nav.cursor")) : " ";
		switch (row.kind) {
			case "separator":
				lines.push(`   ${theme.style("border", "─".repeat(Math.max(1, width - 6)))}`);
				continue;
			case "newRole":
			case "newFallback": {
				const label = row.kind === "newRole" ? "+ New role…" : "+ New fallback…";
				lines.push(
					finishRow(theme, ` ${cursor} ${theme.style(selected ? "accent" : "dim", label)}`, width, hovered),
				);
				continue;
			}
			case "chainKey": {
				const slash = row.role.lastIndexOf("/");
				const tail = row.role.slice(slash + 1);
				const key = `${theme.style("dim", row.role.slice(0, slash + 1))}${selected ? theme.style("accent", tail) : tail}`;
				lines.push(
					finishRow(theme, ` ${cursor} ${theme.style("dim", symbol("status.shadowed"))} ${key}`, width, hovered),
				);
				continue;
			}
			case "fallback":
				lines.push(
					finishRow(
						theme,
						fallbackRowLine(theme, hub, row, cursor, selected, tagWidth + 3, width),
						width,
						hovered,
					),
				);
				continue;
			case "grant":
				continue;
			case "role":
				break;
		}
		const info = hub.source.getRoleInfo(row.role);
		const assignment = hub.roles[row.role];
		const tag = (info.tag ?? info.name ?? row.role).padEnd(tagWidth);
		let dot: string;
		let tagStyled: string;
		let value: string;
		let level = "";
		if (assignment && !assignment.autoSelected) {
			const color = info.color ?? "muted";
			dot = theme.fg(color, symbol("status.enabled"));
			tagStyled = theme.fg(color, tag);
			value = `${theme.style("dim", `${assignment.model.provider}/`)}${selected ? theme.style("accent", assignment.model.id) : assignment.model.id}`;
			if (assignment.thinkingLevel !== ThinkingLevel.Inherit) level = effortText(theme, assignment.thinkingLevel);
		} else {
			dot = theme.style("dim", symbol("status.shadowed"));
			tagStyled = theme.style("dim", tag);
			// An unresolved Judge selector still shows what is configured.
			const unassigned = row.role === "judge" ? (hub.source.getModelRole("judge") ?? "—") : "—";
			value = theme.style(
				"dim",
				assignment ? `auto → ${assignment.model.provider}/${assignment.model.id}` : unassigned,
			);
		}
		if (hub.judgeRowError(row)) value += routeRequired;
		// The session's fast tier for the role's model, with the statusline's icons.
		const tier = assignment ? hub.fastTier(assignment.model) : undefined;
		if (tier) value += ` ${theme.style("accent", theme.symbols.icon(tier === "ultrafast" ? "rocket" : "fast"))}`;
		const fast = hub.roleFast(row.role);
		// Quick-cycle stop (`↻ 2` = second stop of the ctrl+p cycle).
		const stop = cycle.indexOf(row.role);
		const right = [
			fast === undefined ? "" : theme.style(fast ? "success" : "dim", roleFastLabel(fast)),
			level,
			stop >= 0 ? theme.style("accent", `${symbol("icon.loop")} ${stop + 1}`) : "",
		]
			.filter(part => part.length > 0)
			.join("  ");
		lines.push(finishRow(theme, withRight(` ${cursor} ${dot} ${tagStyled}  ${value}`, right, width), width, hovered));
	}
	const overflow = overflowLine(theme, hub, window, width);
	if (overflow) lines.push(overflow);
	while (lines.length < rows - 1) lines.push("");
	if (rows >= 2) {
		const cycleKey = keyLabel(theme, "ctrl+p");
		if (cycle.length > 0) {
			const selectedRow = hub.rolesRows[hub.roleIndex];
			const role =
				selectedRow && (selectedRow.kind === "role" || selectedRow.kind === "fallback") ? selectedRow.role : "";
			lines[rows - 1] = cut(
				`  ${theme.style("dim", `${cycleKey} cycle:`)} ${segmentTrack(theme, cycle, cycle.indexOf(role))}`,
			);
		} else lines[rows - 1] = cut(theme.style("dim", `  ${cycleKey} cycle is empty — press c on a role to add it`));
	}
	return lines.slice(0, rows);
}

/** The Task models view under the status row: the policy line, each grant over its fallbacks, where edits save. */
function policyView(theme: Theme, hub: ModelHubState, width: number, rows: number): string[] {
	const symbol = (key: string): string => theme.symbols.symbol(key);
	const cut = (text: string): string => truncate(text, width, theme.symbols.ellipsis);
	const policy = hub.policy;
	const mode = policy?.configured
		? `${theme.style("accent", policy.mode)}${theme.style("dim", `  ${policy.models.size} granted`)}`
		: theme.style("muted", "unconfigured");
	const lines = [cut(`${theme.style("dim", " Task models:")} modelPolicy ${mode}`)];
	if (hub.rolesRows.length === 0)
		lines.push(
			"",
			...wrap(hub.policyEmptyText(), Math.max(1, width - 4)).map(line => cut(theme.style("muted", `  ${line}`))),
		);
	const listFocused = hub.focus === "list";
	const window = hub.rolesWindow();
	for (let i = window.start; i < window.end; i++) {
		const row = hub.rolesRows[i]!;
		const selected = i === hub.roleIndex;
		const hovered = i === hub.roleHover;
		const cursor = selected && listFocused ? theme.style("accent", symbol("nav.cursor")) : " ";
		if (row.kind === "fallback") {
			lines.push(finishRow(theme, fallbackRowLine(theme, hub, row, cursor, selected, 3, width), width, hovered));
			continue;
		}
		const grant = row.kind === "grant" ? hub.policyGrant(row.id) : undefined;
		if (!grant) continue;
		// A grant this host cannot run stays listed, dimmed, with why.
		const hint = policyGrantHint(grant);
		const dot = hint
			? theme.style("dim", symbol("status.shadowed"))
			: theme.style("success", symbol("status.enabled"));
		const slash = grant.id.lastIndexOf("/");
		const tail = grant.id.slice(slash + 1);
		const id = `${theme.style("dim", grant.id.slice(0, slash + 1))}${selected ? theme.style("accent", tail) : hint ? theme.style("muted", tail) : tail}`;
		const badges = [
			grant.isDefault ? theme.style("accent", "default") : "",
			grant.chainOnly ? theme.style("dim", "chain-only") : "",
			grant.kind ? theme.style("dim", grant.kind) : "",
			hint ? theme.style("dim", hint) : "",
		]
			.filter(part => part.length > 0)
			.join(theme.style("dim", " · "));
		const line = ` ${cursor} ${dot} ${id}${badges ? `  ${badges}` : ""}`;
		lines.push(
			finishRow(
				theme,
				withRight(line, theme.style("dim", policyEffortsLabel(grant.efforts)), width),
				width,
				hovered,
			),
		);
	}
	const overflow = overflowLine(theme, hub, window, width);
	if (overflow) lines.push(overflow);
	while (lines.length < rows - 1) lines.push("");
	if (rows >= 2) {
		// Grants come from the operator's layers: every scope saves them to Global.
		const scope = hub.selectionScope;
		lines[rows - 1] = cut(
			theme.style(
				"dim",
				scope === "global"
					? "  Policy edits save to Global config"
					: `  Policy edits save to Global config, not ${scopeLabel(scope)}: grants come from the operator's layers`,
			),
		);
	}
	return lines.slice(0, rows);
}

/** A signed-out provider's pane: how to sign in, the login row, its catalog. */
function lockedView(theme: Theme, hub: ModelHubState, entry: SidebarEntry, width: number, rows: number): string[] {
	const cut = (text: string): string => truncate(text, width, theme.symbols.ellipsis);
	const lines = ["", cut(theme.style("warning", `  ${entry.label} has no credentials configured`)), ""];
	const envVars = hub.envVarsOf(entry.providerId);
	lines.push(
		cut(
			theme.style(
				"muted",
				envVars.length > 0
					? `  Set ${envVars.join(" or ")} in your environment, or add a key in config.`
					: "  Add an API key for this provider in config.",
			),
		),
	);
	if (entry.oauth)
		lines.push(
			cut(
				theme.style(
					"accent",
					`  ${theme.symbols.symbol("nav.cursor")} Log in with OAuth (${keyLabel(theme, "enter")})`,
				),
			),
		);
	lines.push("");
	const catalogCount = entry.catalogCount ?? 0;
	if (catalogCount > 0) {
		lines.push(cut(theme.style("dim", `  ${catalogCount} models in catalog:`)));
		for (const model of hub.lockedCatalog(entry)) {
			if (lines.length >= rows) break;
			lines.push(cut(theme.style("dim", `    ${model.id}`)));
		}
	}
	while (lines.length < rows) lines.push("");
	return lines.slice(0, rows);
}

/**
 * An open native route form under the scope row: the step's label and guidance, its field (a caret line,
 * bullets for a secret, or its choices), the request preview, the error and the route test. `choiceStart`
 * is the line of its first choice.
 */
export function nativeEditorRows(
	theme: Theme,
	hub: ModelHubState,
	editor: NativeRouteEditor,
	width: number,
): { lines: string[]; choiceStart: number } {
	const cut = (text: string): string => truncate(text, width, theme.symbols.ellipsis);
	const wrapped = (style: string, text: string): string[] =>
		wrap(text, Math.max(1, width - 2)).map(line => ` ${theme.style(style, line)}`);
	const field = editor.field;
	const lines = [cut(` ${theme.style("accent strong", field.label)}`), ...wrapped("muted", field.description), ""];
	const choiceStart = lines.length;
	if (field.kind === "select") {
		field.items.forEach((choice, index) => {
			const selected = index === field.index;
			const cursor = selected ? theme.style("accent", theme.symbols.symbol("nav.cursor")) : " ";
			lines.push(
				cut(
					` ${cursor} ${theme.style(selected ? "accent" : "muted", choice.label)}  ${theme.style("dim", choice.description)}`,
				),
			);
		});
	} else {
		const shown = shownLine(field);
		lines.push(` ${caretField(theme, "> ", shown.text, shown.cursor, Math.max(4, width - 2))}`);
	}
	const request = nativeRequestPreview(editor);
	if (request) {
		lines.push("", ...wrapped("dim", request.request));
		if (request.warning) lines.push(...wrapped("warning", request.warning));
	}
	if (field.error) lines.push("", ...wrapped("error", field.error));
	const test = hub.nativeTestStatus();
	if (test) lines.push("", ...wrapped(test.style, test.text));
	return { lines, choiceStart };
}

/** The body pane: the scope row, then the active view (or the open native route form). */
function bodyRows(theme: Theme, hub: ModelHubState, width: number, rows: number): string[] {
	const lines = [scopeRow(theme, hub, width)];
	const entry = hub.activeEntry();
	const editor = hub.nativeEditor;
	if (editor) lines.push(...nativeEditorRows(theme, hub, editor, width).lines);
	else if (hub.rolesView()) lines.push(...rolesView(theme, hub, width, rows - 1));
	else if (hub.policyView()) lines.push(...policyView(theme, hub, width, rows - 1));
	else if (hub.lockedView()) lines.push(...lockedView(theme, hub, entry, width, rows - 1));
	else {
		const kinds = segmentTrack(theme, MODEL_KIND_TABS, Math.max(0, MODEL_KIND_TABS.indexOf(hub.modelKindTab)));
		lines.push(
			truncate(
				` ${theme.style("dim", "Kind:")} ${kinds}  ${theme.style("dim", keyLabels(theme, ["alt+left", "alt+right"]))}`,
				width,
				theme.symbols.ellipsis,
			),
		);
		lines.push(
			...modelBrowserRows(
				theme,
				hub.browser.view(key => theme.symbols.symbol(key)),
				width,
			),
		);
	}
	while (lines.length < rows) lines.push("");
	const out = lines.slice(0, rows);
	// The Judge warning also takes the last row whole: the scope row cuts it short.
	const warning = editor ? undefined : hub.judgeWarning();
	if (warning && rows >= 3)
		out[rows - 1] = truncate(theme.style("error", ` ${warning}`), width, theme.symbols.ellipsis);
	return out;
}

/** The footer's key hints for the current view, with the native route keys where they apply. */
export function footerHint(theme: Theme, hub: ModelHubState): string {
	const editor = hub.nativeEditor;
	if (editor) return nativeEditorHint(theme, hub, editor);
	const route = hub.canEditNativeRoute() ? ` · ${keyLabel(theme, "ctrl+r")} native route · Global` : "";
	const create = hub.nativeJudgeCreateTarget()
		? ` · ${keyLabel(theme, "ctrl+n")} Add native Judge model · Global`
		: "";
	return `${viewHint(theme, hub)}${route}${create}`;
}

/** The open form's hints: move (choices), submit, test, cancel. */
function nativeEditorHint(theme: Theme, hub: ModelHubState, editor: NativeRouteEditor): string {
	const cancel = bindingGlyph("tui.select.cancel", "escape", theme);
	if (editor.kind === "create" && editor.metadataSaved)
		return `${cancel} close · reopen /model to finish configuration`;
	const move = editor.field.kind === "select" ? `${selectNavGlyphs(theme)} choose · ` : "";
	const test = hub.canTestNativeRoute() ? ` · ${keyLabel(theme, "ctrl+t")} test route` : "";
	return `${move}${keyLabel(theme, "enter")} ${nativeEditorSubmitLabel(editor).toLowerCase()}${test} · ${cancel} cancel`;
}

function viewHint(theme: Theme, hub: ModelHubState): string {
	const enter = keyLabel(theme, "enter");
	const cancel = bindingGlyph("tui.select.cancel", "escape", theme);
	const upDown = selectNavGlyphs(theme);
	const left = keyLabel(theme, "left");
	const enterRight = keyLabels(theme, ["enter", "right"]);
	const kind = keyLabels(theme, ["alt+left", "alt+right"]);
	const strip = hub.strip;
	if (strip) {
		if (strip.kind === "name") {
			if (strip.purpose === "compaction")
				return `${enter} ${compactionConfirmPending(strip) ? "accept" : "set"} compaction point · ${cancel} cancel`;
			if (strip.purpose === "preset") return `${enter} save preset · ${cancel} cancel`;
			return `${enter} create + pick model · ${cancel} cancel`;
		}
		const choose = keyLabels(theme, ["left", "right"]);
		if (strip.kind === "role") return `${choose} choose · ${enter} assign/clear · ${cancel} cancel`;
		if (strip.kind === "efforts")
			return `${choose} choose · ${keyLabel(theme, "space")} toggle · ${enter} save · ${cancel} cancel · none on = default effort only`;
		return `${choose} thinking level · ${enter} apply · ${cancel} keep`;
	}
	const assigning = hub.assigning;
	if (assigning !== null) {
		if (hub.focus === "scope")
			return `${enterRight} models · ${upDown} providers · type to search · ${kind} kind · ${cancel} cancel`;
		const browse = `${upDown} models · ${left} providers · type to search · ${kind} kind · ${cancel} cancel`;
		const pick =
			assigning.kind === "fallback"
				? "pick fallback"
				: assigning.kind === "fallbackKey"
					? "pick the protected model"
					: assigning.kind === "grant"
						? "grant to tasks"
						: "assign";
		const tierStep = hub.focus === "list" ? hub.serviceTierStep() : undefined;
		const tier =
			tierStep && hub.browser.query.length === 0 ? ` · F ${tierStepLabel(tierStep.tier).toLowerCase()}` : "";
		return `${enter} ${pick}${tier} · ${browse}`;
	}
	const entry = hub.activeEntry();
	if (entry.kind === "roles") {
		const presets = hub.presets().names.length > 0;
		if (hub.focus !== "list")
			return `${upDown} providers · ${enterRight} roles · ${kind} tabs${presets ? ` · ${keyLabels(theme, ["ctrl+left", "ctrl+right"])} preset` : ""} · ${cancel} close`;
		// A live query takes printable keys, so the letter commands rest.
		if (hub.browser.query.length > 0)
			return `${upDown} rows · ${enter} pick · type to search · ${left} providers · ${cancel} close`;
		const row = hub.rolesRows[hub.roleIndex];
		const compaction = hub.callbacks.onCompactionPointChange && hub.roleRowModel() ? " · k compaction limit" : "";
		if (row?.kind === "fallback") {
			// Advertise `t` only where a strip would open: Judge fallbacks and wildcards have no ladder.
			const thinking =
				row.role !== "judge" && hub.resolveFallbackEntry(row.role, row.chainIndex) ? " · t thinking" : "";
			return `${upDown} rows · ${enter} replace · f add another · x remove${thinking}${compaction} · [/] reorder · ${left} providers`;
		}
		if (row?.kind === "chainKey")
			return `${upDown} rows · ${keyLabels(theme, ["enter", "f"])} add fallback · x clear chain · ${left} providers`;
		if (row?.kind === "newFallback")
			return `${upDown} rows · ${enter} new model/provider fallback chain · ${left} providers`;
		const thinking = row?.kind === "role" && hub.roleThinkingTarget(row.role) ? " · t thinking" : "";
		const fast =
			row?.kind === "role" && hub.canSetRoleFast(row.role)
				? ` · F ${roleFastStepLabel(hub.roleFast(row.role)).toLowerCase()}`
				: "";
		// Session default switches the live model: it is not a persisted role write.
		if (hub.selectionScope === "session" && row?.kind === "role" && row.role === "default")
			return `${upDown} rows · ${enter} switch active model${thinking} · f fallback${fast} · c cycle`;
		const save = hub.callbacks.onSavePreset ? " · s save preset" : "";
		const switchPreset = presets ? ` · ${keyLabels(theme, ["p", "shift+p"])} preset` : "";
		return `${upDown} rows · ${enter} pick · f fallback${fast} · x clear${thinking}${compaction} · c cycle · [/] reorder · n new${save}${switchPreset}`;
	}
	if (entry.kind === "policy") {
		const grant = hub.canEditPolicy() ? " · G on a model grants it" : "";
		if (hub.focus !== "list") return `${upDown} providers · ${enterRight} task models${grant} · ${cancel} close`;
		// A live query takes printable keys, so the letter commands rest.
		if (hub.browser.query.length > 0)
			return `${upDown} rows · ${enter} pick · type to search · ${left} providers · ${cancel} close`;
		const row = hub.rolesRows[hub.roleIndex];
		const add = hub.canEditPolicy() ? " · n add" : "";
		if (row?.kind === "fallback") {
			const thinking = hub.resolveFallbackEntry(row.role, row.chainIndex) ? " · t thinking" : "";
			return `${upDown} rows · ${enter} replace · f add another · x remove${thinking} · [/] reorder${add} · ${left} providers`;
		}
		if (row?.kind !== "grant")
			return `${hub.canEditPolicy() ? "n add · " : ""}${left} providers${grant} · ${cancel} close`;
		const edits = hub.canEditPolicy()
			? ` · g efforts${hub.callbacks.onPolicyChainOnlyChange ? " · o chain-only" : ""} · x revoke`
			: "";
		const fallback = hub.selectionScope === "project" ? "" : " · f add fallback";
		// Grants are Global config whatever the scope; outside Global the hint says so.
		const global = hub.selectionScope === "global" ? "" : " · policy saves to Global";
		return `${upDown} rows · ${enter} task default${edits}${fallback}${add}${global} · ${left} providers`;
	}
	if (entry.kind === "provider" && entry.locked)
		return entry.oauth
			? `${enter} log in · ${upDown} providers · ${cancel} close`
			: `${upDown} providers · ${cancel} close`;
	const refresh = entry.kind === "provider" ? ` · ${keyLabel(theme, "f5")} refresh` : "";
	if (hub.focus === "scope")
		return `${enterRight} models · ${upDown} providers · type to search · ${kind} kind${refresh} · ${cancel} close`;
	const tierStep = hub.serviceTierStep();
	const tier = tierStep && hub.browser.query.length === 0 ? ` · F ${tierStepLabel(tierStep.tier).toLowerCase()}` : "";
	// `G` grants the selected model to the task-model policy (Global); a live query takes the letter.
	const model = hub.browser.selected()?.model;
	const grant =
		model && hub.canEditPolicy() && hub.browser.query.length === 0
			? ` · G ${hub.policyEntryOf(model) ? "task efforts" : "grant to tasks"}`
			: "";
	return `${enter} assign roles${tier}${grant} · ${upDown} models · ${left} providers · type to search · ${kind} kind${refresh} · ${cancel} close`;
}

/** The open strip's footer row (and its chips' columns). */
export function stripRow(
	theme: Theme,
	hub: ModelHubState,
	strip: StripState,
	width: number,
): { row: string; ranges: HubChipRange[] } {
	if (strip.kind === "name") {
		const label =
			strip.purpose === "compaction"
				? `${strip.model.id} limit:`
				: strip.purpose === "preset"
					? "Preset name:"
					: "New role name:";
		// A compaction point is a few characters: a narrow field leaves room for its notice.
		const max = strip.purpose === "compaction" ? 10 : 32;
		const fieldWidth = Math.max(8, Math.min(max, width - visibleWidth(label) - 24));
		const field = padTo(caretField(theme, "> ", strip.field.text, strip.field.cursor, fieldWidth), fieldWidth);
		const notice = strip.purpose === "compaction" ? compactionNotice(hub, strip) : nameNotice(strip);
		const hint = theme.style(notice.style, notice.text);
		return {
			row: truncate(`${theme.style("accent", label)} ${field} ${hint}`, width, theme.symbols.ellipsis),
			ranges: [],
		};
	}
	let prefix: string;
	if (strip.kind === "role") prefix = `${theme.style("accent", strip.item.id)}${theme.style("dim", " →")} `;
	else if (strip.kind === "efforts") prefix = `${theme.style("accent", strip.id)}${theme.style("dim", " efforts →")} `;
	else {
		const info = hub.source.getRoleInfo(strip.role ?? "");
		prefix = `${theme.fg(info.color ?? "muted", (info.tag ?? strip.role ?? "").toLowerCase())}${theme.style("dim", ` · ${strip.item.id} →`)} `;
	}
	const symbol = (key: string): string => theme.symbols.symbol(key);
	const chips = strip.chips.map(chip => spansText(theme, hub.chipSpans(chip, symbol)));
	const start = hubChipWindowStart(
		chips.map(chip => visibleWidth(` ${chip} `)),
		strip.index,
		Math.max(1, width - visibleWidth(prefix)),
	);
	const row = hubChipRow(theme, width, prefix, chips, strip.index, start);
	if (strip.kind !== "efforts") return row;
	// Space toggles, Enter saves; with every chip off the grant allows the default effort only.
	const hint = theme.style(
		"dim",
		`  ${keyLabel(theme, "space")} toggles · ${keyLabel(theme, "enter")} saves · none on = default effort only`,
	);
	return { row: truncate(`${row.row}${hint}`, width, theme.symbols.ellipsis), ranges: row.ranges };
}

/** The compaction field's note: the last error, a pending warning, the host's preview, else the input syntax. */
export function compactionNotice(
	hub: ModelHubState,
	strip: Extract<StripState, { purpose: "compaction" }>,
): { text: string; style: "error" | "warning" | "dim" } {
	if (strip.error) return { text: strip.error, style: "error" };
	if (strip.confirm && compactionConfirmPending(strip)) return { text: strip.confirm.message, style: "warning" };
	const value = strip.field.text;
	if (value.trim().length > 0) {
		const preview = hub.callbacks.previewCompactionPoint?.(strip.model, value);
		if (preview) return { text: preview, style: "dim" };
	}
	return { text: COMPACTION_INPUT_HINT, style: "dim" };
}

/** A role or preset name field's note: why the last name was refused, else the naming rule. */
export function nameNotice(strip: Extract<StripState, { purpose: "role" | "preset" }>): {
	text: string;
	style: "error" | "dim";
} {
	return strip.error ? { text: strip.error, style: "error" } : { text: NAME_INPUT_HINT, style: "dim" };
}

function paintHub(node: UiNode, cx: PaintContext) {
	const theme = cx.theme;
	const width = cx.width;
	const hub = hubOf(node);
	hub.version();
	const rows = hub.contentRows();
	const { sidebar, body } = hubGeometry(width, hub.entries);
	const now = hub.entries.some(entry => hub.isRefreshing(entry.providerId)) ? cx.now() : 0;
	const side = hubSidebarRows(
		theme,
		hub.entries,
		sidebar,
		rows,
		{ activeId: hub.activeEntryId, focused: hub.focus === "scope", scroll: hub.sidebarScroll() },
		(entry, index) => sidebarStyle(theme, hub, entry, index, now),
	);
	const pane = bodyRows(theme, hub, body, rows);
	// The open form keeps its hints in the footer: its field is in the body.
	const strip = hub.nativeEditor ? null : hub.strip;
	const footer = strip
		? stripRow(theme, hub, strip, width - 4).row
		: truncate(theme.style("dim", footerHint(theme, hub)), width - 4, theme.symbols.ellipsis);
	const out = hubFrameRows(theme, width, "Models", side, pane, footer, sidebar);
	const hits: Hit[] = [{ row: 0, col: 0, width, height: out.length, node }];
	return { rows: out, hits };
}

defineRolePainter("picker", "omp.model-hub", paintHub);

defineRoleWidget("picker", "omp.model-hub", {
	mouse(node, mouse, at, _cx, hit) {
		const hub = hubOf(node);
		const strip = hub.strip;
		hub.routeMouse(
			{ row: at.row, col: at.col, button: mouse.button, action: mouse.action },
			hit.width,
			col => {
				if (!strip || strip.kind === "name") return undefined;
				const { ranges } = stripRow(currentTheme(), hub, strip, hit.width - 4);
				return ranges.find(range => col >= range.start && col < range.end)?.index;
			},
			content => {
				// Content row 0 is the scope row; the form's lines follow it.
				const editor = hub.nativeEditor;
				if (!editor || editor.field.kind !== "select") return undefined;
				const { body } = hubGeometry(hit.width, hub.entries);
				const { choiceStart } = nativeEditorRows(currentTheme(), hub, editor, body);
				const index = content - 1 - choiceStart;
				return index >= 0 && index < editor.field.items.length ? index : undefined;
			},
		);
		return true;
	},
});
