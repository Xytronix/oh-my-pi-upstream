/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The fullscreen /models hub as a `lg` picker sheet: the sidebar is the
 * picker's scopes (Roles, All models, providers), the model list or the
 * Roles view its rows, the open chip strip or name field its `strip`, the
 * selection's facts its side preview. An open native Judge route form takes
 * the strip (its field) and the preview (its guidance, request preview and
 * test status). State and behaviour live in {@link ModelHubState}; the
 * terminal look is `omp.model-hub`.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { computed, effect, type JSXNode, onCleanup } from "@oh-my-pi/pi-tui";
import type {
	TspPickerAction,
	TspPickerColumn,
	TspPickerGroup,
	TspPickerItem,
	TspPickerProps,
	TspPickerScope,
	TspSpan,
} from "@oh-my-pi/pi-wire";
import {
	MODEL_PICKER_COLUMNS,
	type ModelBrowserItem,
	modelMark,
	providerMark,
	thinkingDotToken,
} from "../../../modes/view-model/overlays/model-browser";
import {
	type ModelHubCallbacks,
	type ModelHubOptions,
	type ModelHubRegistry,
	type ModelHubSource,
	nativeJudgeEligibilityError,
	type ScopedModelItem,
} from "../../../modes/view-model/overlays/model-hub";
import { formatModelSelectorLabel } from "../../../config/model-selector";
import { getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import "../../styles/pickers/model-hub";
import { compactionNotice, type ModelHubTerm, nameNotice } from "../../styles/pickers/model-hub";
import { modelPreview } from "./model-browser";
import { fastTierBadge } from "./model-browser-state";
import {
	compactionConfirmPending,
	MODEL_KIND_LABELS,
	MODEL_KIND_TABS,
	ModelHubState,
	policyEffortsLabel,
	policyGrantHint,
	ROLE_TABS,
	type RolesAction,
	type RolesRow,
	roleFastLabel,
	roleFastStepLabel,
	rolesRowKey,
	scopeLabel,
	type StripState,
	tierStepLabel,
} from "./model-hub-state";
import {
	nativeEditorHead,
	nativeEditorSubmitLabel,
	nativeRequestPreview,
	type NativeRouteEditor,
	shownLine,
} from "./model-hub-native-route";
import { closeAction, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";

/** Fact columns of the Roles view. */
const ROLE_PICKER_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "model", head: "Model", format: "text", priority: 2 },
	{ id: "thinking", head: "Thinking", format: "dim", priority: 1 },
];

/** Fact columns of the Task models view: the label is the model, the column its granted efforts. */
const POLICY_PICKER_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "thinking", head: "Thinking", format: "dim", priority: 1 },
];

export interface ModelHubProps {
	readonly source: ModelHubSource;
	readonly registry: ModelHubRegistry;
	readonly scopedModels: ReadonlyArray<ScopedModelItem>;
	readonly callbacks: ModelHubCallbacks;
	readonly options?: ModelHubOptions;
	/** Terminal height (the hub fills it; default 40 rows). */
	readonly terminalRows?: () => number;
	/** Terminal width: a wide one shows the frontier chart in the preview (default none). */
	readonly terminalColumns?: () => number;
	/** Receives the hub's state (hosts call `refreshAfterExternalMutation` after async writes). */
	readonly onState?: (hub: ModelHubState) => void;
}

/** The sidebar as picker scopes: Roles, All models, then signed-in and signed-out providers. */
function pickerScopes(hub: ModelHubState): TspPickerScope[] {
	const counts = hub.searchCounts;
	const oauth = new Set(getOAuthProviders().map(provider => provider.id));
	const scopes: TspPickerScope[] = [];
	for (const entry of hub.entries) {
		switch (entry.kind) {
			case "separator":
				break;
			case "roles":
				scopes.push({ id: entry.id, label: "Roles", icon: "sparkles", count: hub.visibleRoleIds().length });
				break;
			case "all": {
				const count = counts ? hub.searchTotal : hub.availableItems.length;
				scopes.push({ id: entry.id, label: "All models", icon: "list", count });
				break;
			}
			case "policy":
				scopes.push({ id: entry.id, label: "Task models", icon: "check", count: hub.policy?.models.size ?? 0 });
				break;
			case "recent": {
				const count = counts ? hub.recentSearchCount : hub.recentItems.length;
				scopes.push({ id: entry.id, label: "Recent", icon: "clock", count });
				break;
			}
			case "provider": {
				const providerId = entry.providerId ?? entry.label;
				const mark = providerMark(providerId);
				if (entry.locked) {
					const envVars = hub.envVarsOf(providerId);
					scopes.push({
						id: entry.id,
						label: entry.label,
						mark,
						group: "Not signed in",
						disabled: oauth.has(providerId)
							? "Sign in with /login"
							: envVars.length > 0
								? `Set ${envVars.join(" or ")} to sign in`
								: "Add an API key in config to sign in",
						dot: "muted",
					});
					break;
				}
				const dot = providerDot(hub, providerId);
				scopes.push({
					id: entry.id,
					label: entry.label,
					mark,
					group: "Providers",
					count: counts ? (counts.get(providerId) ?? 0) : Number(entry.annotation ?? 0),
					...(dot ? { dot } : {}),
				});
				break;
			}
		}
	}
	return scopes;
}

const DISCOVERY_DOTS: Readonly<Record<string, TspPickerScope["dot"]>> = {
	ok: "success",
	cached: "warning",
	empty: "warning",
	unavailable: "error",
	unauthenticated: "muted",
};

/** Discovery state as a scope dot: refreshing, ok, cached/empty, unavailable, signed out. */
function providerDot(hub: ModelHubState, providerId: string): TspPickerScope["dot"] {
	if (hub.isRefreshing(providerId)) return "pending";
	const status = hub.registry.getProviderDiscoveryState(providerId)?.status;
	return status && Object.hasOwn(DISCOVERY_DOTS, status) ? DISCOVERY_DOTS[status] : undefined;
}

/** `actions` without the ones the view leaves out. */
function present(actions: readonly (TspPickerAction | undefined)[]): TspPickerAction[] {
	return actions.filter((action): action is TspPickerAction => action !== undefined);
}

/** The action bar for the current view; each button runs the path of the key it shows. */
function pickerActions(hub: ModelHubState): TspPickerAction[] {
	const strip = hub.strip;
	if (hub.assignmentPending) return [closeAction()];
	const editor = hub.nativeEditor;
	if (editor) {
		// Saved-but-unreloadable metadata leaves only Close.
		const closeOnly = editor.kind === "create" && editor.metadataSaved === true;
		return present([
			hub.canTestNativeRoute() ? pickerAction("nativeRouteTest", "Test route", "ctrl+t") : undefined,
			closeOnly
				? undefined
				: pickerAction("nativeRouteSubmit", nativeEditorSubmitLabel(editor), "enter", { primary: true }),
			closeAction(closeOnly ? "Close" : "Cancel"),
		]);
	}
	const route = hub.canEditNativeRoute()
		? pickerAction(
				"nativeRoute",
				"Native route",
				"ctrl+r",
				hub.selectionScope === "global"
					? undefined
					: { disabled: "Native routes are Global provider metadata; switch to Global with Ctrl+S." },
			)
		: undefined;
	const create = hub.nativeJudgeCreateTarget()
		? pickerAction("nativeJudgeCreate", "Add native Judge model", "ctrl+n")
		: undefined;
	const scope = pickerAction("selectionScope", `Scope: ${scopeLabel(hub.selectionScope)}`, "ctrl+s");
	if (strip) {
		const apply =
			strip.kind === "name"
				? strip.purpose === "compaction"
					? pickerAction(
							"compactionPoint",
							compactionConfirmPending(strip) ? "Accept compaction point" : "Set compaction point",
							"enter",
							{ primary: true },
						)
					: pickerAction(
							strip.purpose === "preset" ? "presetName" : "roleName",
							strip.purpose === "preset" ? "Save preset" : "Create role",
							"enter",
							{ primary: true },
						)
				: pickerAction(
						"stripApply",
						strip.kind === "thinking" ? "Apply" : strip.kind === "efforts" ? "Save efforts" : "Assign / clear",
						"enter",
						{ primary: true },
					);
		const toggle = strip.kind === "efforts" ? pickerAction("stripToggle", "Toggle effort", "space") : undefined;
		return present([apply, toggle, route, create, closeAction(strip.kind === "thinking" ? "Keep" : "Cancel")]);
	}
	const entry = hub.activeEntry();
	const refresh =
		entry.kind === "provider" && !entry.locked ? pickerAction("refresh", "Refresh provider", "f5") : undefined;
	const manage = hub.manageUrl() ? pickerAction("manage", "Manage access", "f6") : undefined;
	const icon = hub.iconProviderId() ? pickerAction("icon", "Set icon", "f7") : undefined;
	// `F` steps the selected model's family tier; a live query takes the letter (the button still works).
	const tierStep = hub.serviceTierStep();
	const tier = tierStep
		? pickerAction("tier", tierStepLabel(tierStep.tier), hub.browser.query.length > 0 ? undefined : "F")
		: undefined;
	const assigning = hub.assigning;
	if (assigning !== null) {
		const label =
			assigning.kind === "fallback"
				? "Pick fallback"
				: assigning.kind === "fallbackKey"
					? "Pick protected model"
					: assigning.kind === "grant"
						? "Grant to tasks"
						: "Assign";
		// A Judge pick names why the selected model cannot judge.
		const invalid =
			"role" in assigning && assigning.role === "judge"
				? nativeJudgeEligibilityError(hub.browser.selected()?.model)
				: undefined;
		return present([
			pickerAction("assign", label, confirmKbd(), { primary: true, ...(invalid ? { disabled: invalid } : {}) }),
			tier,
			route,
			create,
			refresh,
			closeAction("Cancel"),
		]);
	}
	// A live query takes the letter keys: those buttons keep working without keycaps.
	const searching = hub.browser.query.length > 0;
	const action = (id: RolesAction, label: string, key: string, primary = false): TspPickerAction =>
		pickerAction(
			`roles:${id}`,
			label,
			searching && key !== "enter" ? undefined : key,
			primary ? { primary: true } : undefined,
		);
	if (hub.policyView()) {
		const row = hub.rolesRows[hub.roleIndex];
		const actions: (TspPickerAction | undefined)[] = [];
		if (row?.kind === "grant") {
			const edits = hub.canEditPolicy();
			actions.push(
				action("pick", "Make task default", "enter", true),
				edits ? action("grant", "Efforts", "g") : undefined,
				edits && hub.callbacks.onPolicyChainOnlyChange
					? action("chainOnly", hub.policyGrant(row.id)?.chainOnly ? "Allow per-call" : "Chain-only", "o")
					: undefined,
				hub.selectionScope === "project" ? undefined : action("fallback", "Add fallback", "f"),
				edits ? action("clear", "Revoke", "x") : undefined,
			);
		} else if (row?.kind === "fallback") {
			actions.push(
				action("pick", "Replace", "enter", true),
				action("fallback", "Add another", "f"),
				action("clear", "Remove", "x"),
				hub.resolveFallbackEntry(row.role, row.chainIndex) ? action("thinking", "Thinking", "t") : undefined,
				action("earlier", "Earlier", "["),
				action("later", "Later", "]"),
			);
		}
		if (hub.canEditPolicy()) actions.push(action("addGrant", "Add task model", "n"));
		return present([...actions, scope, closeAction()]);
	}
	if (hub.rolesView()) {
		const row = hub.rolesRows[hub.roleIndex];
		const compaction =
			hub.callbacks.onCompactionPointChange && hub.roleRowModel()
				? action("compaction", "Compaction limit", "k")
				: undefined;
		const actions: (TspPickerAction | undefined)[] = [];
		switch (row?.kind) {
			case "role": {
				const assigned = hub.roles[row.role];
				// Session default is the live model: Enter switches it.
				const switchesModel = row.role === "default" && hub.selectionScope === "session";
				actions.push(
					action("pick", switchesModel ? "Switch active model" : "Pick model", "enter", true),
					action("fallback", "Add fallback", "f"),
					hub.canSetRoleFast(row.role)
						? action("fast", roleFastStepLabel(hub.roleFast(row.role)), "F")
						: undefined,
					(assigned && !assigned.autoSelected) || (row.role === "judge" && hub.source.getModelRole("judge"))
						? action("clear", "Clear", "x")
						: undefined,
					hub.roleThinkingTarget(row.role) ? action("thinking", "Thinking", "t") : undefined,
					compaction,
					action("cycle", hub.cycleOrder().includes(row.role) ? "Leave cycle" : "Add to cycle", "c"),
					action("new", "New role", "n"),
					hub.callbacks.onSavePreset ? action("save", "Save preset", "s") : undefined,
					hub.presets().names.length > 0 ? action("nextPreset", "Next preset", "p") : undefined,
				);
				break;
			}
			case "fallback":
				actions.push(
					action("pick", "Replace", "enter", true),
					action("fallback", "Add another", "f"),
					action("clear", "Remove", "x"),
					row.role !== "judge" && hub.resolveFallbackEntry(row.role, row.chainIndex)
						? action("thinking", "Thinking", "t")
						: undefined,
					compaction,
					action("earlier", "Earlier", "["),
					action("later", "Later", "]"),
				);
				break;
			case "chainKey":
				actions.push(action("pick", "Add fallback", "enter", true), action("clear", "Clear chain", "x"));
				break;
			case "newFallback":
				actions.push(action("pick", "New fallback chain", "enter", true));
				break;
			case "newRole":
				actions.push(action("pick", "New role", "enter", true));
				break;
		}
		return present([...actions, route, create, scope, closeAction()]);
	}
	if (hub.lockedView())
		return present([
			entry.oauth ? pickerAction("login", "Log in", confirmKbd(), { primary: true }) : undefined,
			icon,
			scope,
			closeAction(),
		]);
	// `G` grants the selected model to the task-model policy; a live query takes the letter (the button still works).
	const selectedModel = hub.browser.selected()?.model;
	const grant =
		selectedModel && hub.canEditPolicy()
			? pickerAction(
					"grant",
					hub.policyEntryOf(selectedModel) ? "Task efforts" : "Grant to tasks",
					hub.browser.query.length > 0 ? undefined : "G",
				)
			: undefined;
	return present([
		pickerAction(
			"assign",
			"Assign role",
			"enter",
			hub.browser.pickerSelected ? { primary: true } : { primary: true, disabled: "No model selected" },
		),
		tier,
		grant,
		refresh,
		scope,
		manage,
		icon,
		closeAction(hub.browser.query.length > 0 ? "Clear search" : undefined),
	]);
}

/** The open strip as the picker's chip strip (or its name field). */
function pickerStrip(hub: ModelHubState, strip: StripState): NonNullable<TspPickerProps["strip"]> {
	if (strip.kind === "name") {
		if (strip.purpose === "compaction") {
			const notice = compactionNotice(hub, strip);
			return {
				label: [
					{ s: "mono", t: strip.model.id },
					{ s: "muted", t: " limit " },
					{ s: "mono", t: strip.field.text },
					{ s: "accent", t: "▏" },
					{ s: notice.style, t: `  ${notice.text}` },
				],
				items: [],
			};
		}
		const notice = nameNotice(strip);
		return {
			label: [
				{ s: "muted", t: strip.purpose === "preset" ? "Preset name " : "New role name " },
				{ s: "mono", t: strip.field.text },
				{ s: "accent", t: "▏" },
				{ s: notice.style, t: `  ${notice.text}` },
			],
			items: [],
		};
	}
	if (strip.kind === "efforts") {
		return {
			label: [
				{ s: "muted", t: "Efforts for " },
				{ s: "mono", t: strip.id },
				{ s: "dim", t: " · none on = default effort only" },
			],
			items: strip.chips.map((chip, index) => {
				const dot = chip.thinkingLevel !== undefined ? thinkingDotToken(chip.thinkingLevel) : undefined;
				return { id: String(index), label: chip.label, ...(chip.on ? { on: true } : {}), ...(dot ? { dot } : {}) };
			}),
			selected: String(strip.index),
		};
	}
	let label: TspSpan[];
	if (strip.kind === "role") {
		// The second step of "New fallback chain…" reuses the role strip with key chips only.
		label = strip.chips.every(chip => chip.label.startsWith("for "))
			? [{ s: "muted", t: "New fallback chain" }]
			: [
					{ s: "muted", t: "Assign " },
					{ s: "mono", t: strip.item.id },
					{ s: "muted", t: " to" },
				];
	} else {
		const info = hub.source.getRoleInfo(strip.role ?? "");
		label = [
			{ s: "muted", t: "Thinking for " },
			{ s: "strong", t: (info.tag ?? strip.role ?? "").toLowerCase() },
			{ s: "muted", t: " · " },
			{ s: "mono", t: strip.item.id },
		];
	}
	return {
		label,
		items: strip.chips.map((chip, index) => {
			const assigned = chip.role ? hub.roles[chip.role] : undefined;
			const holds = chip.action === "unassign" || chip.assigned === true;
			const level =
				chip.action === "thinking"
					? chip.thinkingLevel
					: holds && assigned && !assigned.autoSelected
						? assigned.thinkingLevel
						: undefined;
			const dot = level !== undefined ? thinkingDotToken(level) : undefined;
			const on =
				holds ||
				(strip.kind === "thinking" &&
					chip.thinkingLevel !== undefined &&
					chip.thinkingLevel === strip.initialThinkingLevel);
			return { id: String(index), label: chip.label, ...(on ? { on: true } : {}), ...(dot ? { dot } : {}) };
		}),
		selected: String(strip.index),
	};
}

/** The open native route form's field as the picker's strip: the protocol chips or the typed text. */
function editorStrip(editor: NativeRouteEditor): NonNullable<TspPickerProps["strip"]> {
	const field = editor.field;
	if (field.kind === "select")
		return {
			label: [{ s: "muted", t: `${field.label} ` }],
			items: field.items.map((choice, index) => ({ id: String(index), label: choice.label })),
			selected: String(field.index),
		};
	return {
		label: [
			{ s: "muted", t: `${field.label} ` },
			{ s: "mono", t: shownLine(field).text },
			{ s: "accent", t: "▏" },
		],
		items: [],
	};
}

/** A chain entry's row: its model and explicit effort apart, its Judge warning, its policy note (model-keyed chains). */
function fallbackPickerItem(
	hub: ModelHubState,
	row: Extract<RolesRow, { kind: "fallback" }>,
	id: string,
): TspPickerItem {
	const warning = hub.judgeRowError(row);
	const outside = hub.fallbackPolicyWarning(row);
	const resolved = hub.resolveFallbackEntry(row.role, row.chainIndex);
	return {
		id,
		label: row.model,
		mono: true,
		...(resolved ? { mark: modelMark(resolved.item.model) } : {}),
		depth: 1,
		detail: warning ?? `fallback ${row.chainIndex + 1}`,
		...(row.thinkingLevel !== undefined
			? { facts: { thinking: getConfiguredThinkingLevelMetadata(row.thinkingLevel).label } }
			: {}),
		...(outside
			? {
					badges: [
						{
							text: outside,
							tone: "warning" as const,
							title: "Outside modelPolicy.models; checked again when the fallback runs",
						},
					],
				}
			: {}),
		...(warning ? { tone: "error" as const } : {}),
	};
}

/** Roles-view rows as picker items. */
function rolePickerItems(hub: ModelHubState): TspPickerItem[] {
	const cycle = hub.cycleOrder();
	const items: TspPickerItem[] = [];
	hub.rolesRows.forEach((row, index) => {
		const id = rolesRowKey(row, index);
		switch (row.kind) {
			case "separator":
				return;
			case "newRole":
				items.push({ id, label: "New role…", icon: "plus", tone: "muted" });
				return;
			case "newFallback":
				items.push({ id, label: "New fallback chain…", icon: "plus", tone: "muted" });
				return;
			case "chainKey":
				items.push({ id, label: row.role, mono: true, icon: "git-branch", detail: "fallback chain" });
				return;
			case "fallback":
				items.push(fallbackPickerItem(hub, row, id));
				return;
			case "grant":
				return;
			case "role":
				break;
		}
		const info = hub.source.getRoleInfo(row.role);
		const tag = info.tag ?? info.name ?? row.role;
		const assignment = hub.roles[row.role];
		const facts: Record<string, string> = {};
		if (assignment) {
			const selector = `${assignment.model.provider}/${assignment.model.id}`;
			facts.model = assignment.autoSelected ? `auto → ${selector}` : selector;
			if (assignment.thinkingLevel !== ThinkingLevel.Inherit)
				facts.thinking = getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label;
		} else facts.model = row.role === "judge" ? (hub.source.getModelRole("judge") ?? "—") : "—";
		const warning = hub.judgeRowError(row);
		const stop = cycle.indexOf(row.role);
		const tier = assignment ? hub.fastTier(assignment.model) : undefined;
		const fast = hub.roleFast(row.role);
		const badges = [
			...(tier ? [fastTierBadge(tier)] : []),
			...(fast !== undefined
				? [
						{
							text: roleFastLabel(fast),
							tone: fast ? ("success" as const) : ("muted" as const),
							title: `Switching to this role turns fast mode ${fast ? "on" : "off"}`,
						},
					]
				: []),
			...(stop >= 0
				? [
						{
							text: `cycle ${stop + 1}`,
							tone: "accent" as const,
							title: `Stop ${stop + 1} of the quick-switch cycle`,
						},
					]
				: []),
		];
		items.push({
			id,
			label: tag,
			...(assignment ? { mark: modelMark(assignment.model) } : {}),
			...(warning ? { detail: warning } : info.name && info.name !== tag ? { detail: info.name } : {}),
			facts,
			...(warning
				? { tone: "error" as const }
				: assignment && !assignment.autoSelected
					? {}
					: { tone: "muted" as const }),
			...(badges.length > 0 ? { badges } : {}),
		});
	});
	return items;
}

/** Roles-view order: separators become group heads (chat roles, kind roles, model fallback chains). */
function rolePickerOrder(hub: ModelHubState): (string | TspPickerGroup)[] {
	const order: (string | TspPickerGroup)[] = [];
	let head: { group: string; label: string; count: number } | undefined;
	const open = (group: string, label: string): void => {
		head = { group, label, count: 0 };
		order.push(head);
	};
	open(hub.roleTab === "kind" ? "kind" : "chat", hub.roleTab === "kind" ? "Kind roles" : "Chat roles");
	hub.rolesRows.forEach((row, index) => {
		if (row.kind === "separator") {
			if (hub.rolesRows[index - 1]?.kind === "newRole") open("chains", "Model fallback chains");
			else open("kind", "Kind roles");
			return;
		}
		order.push(rolesRowKey(row, index));
		// Heads count roles and chains, not their entries or the "new" rows.
		if (head && (row.kind === "role" || row.kind === "chainKey")) head.count++;
	});
	return order;
}

/** Task models rows as picker items: each grant (its efforts in the Thinking column) over its fallbacks. */
function policyPickerItems(hub: ModelHubState): TspPickerItem[] {
	const items: TspPickerItem[] = [];
	hub.rolesRows.forEach((row, index) => {
		const id = rolesRowKey(row, index);
		if (row.kind === "fallback") {
			items.push(fallbackPickerItem(hub, row, id));
			return;
		}
		const grant = row.kind === "grant" ? hub.policyGrant(row.id) : undefined;
		if (!grant) return;
		const hint = policyGrantHint(grant);
		const badges = [
			...(grant.isDefault
				? [{ text: "default", tone: "accent" as const, title: "modelRoles.task runs this model" }]
				: []),
			...(grant.chainOnly
				? [
						{
							text: "chain-only",
							tone: "muted" as const,
							title: "Role values and fallbacks only, never a per-call pick",
						},
					]
				: []),
			...(grant.kind
				? [{ text: grant.kind, tone: "info" as const, title: `modelPolicy.kinds records it as ${grant.kind}` }]
				: []),
		];
		items.push({
			id,
			label: grant.id,
			mono: true,
			// A grant this host's catalog lacks still shows the provider its id names.
			mark: grant.model ? modelMark(grant.model) : providerMark(grant.id.split("/", 1)[0]!),
			facts: { thinking: policyEffortsLabel(grant.efforts) },
			...(hint ? { detail: hint, tone: "muted" as const } : {}),
			...(badges.length > 0 ? { badges } : {}),
		});
	});
	return items;
}

/** Task models order: one group of grants, each followed by its fallbacks. */
function policyPickerOrder(hub: ModelHubState): (string | TspPickerGroup)[] {
	if (hub.rolesRows.length === 0) return [];
	const order: (string | TspPickerGroup)[] = [
		{ group: "grants", label: "Task models", count: hub.policy?.models.size ?? 0 },
	];
	hub.rolesRows.forEach((row, index) => {
		order.push(rolesRowKey(row, index));
	});
	return order;
}

/** The rows' chain under `key` as a preview section; undefined while it has no entries. */
function chainSection(hub: ModelHubState, key: string): JSXNode | undefined {
	const lines: string[] = [];
	for (const entry of hub.rolesRows) {
		if (entry.kind !== "fallback" || entry.role !== key) continue;
		lines.push(`${entry.chainIndex + 1}. ${formatModelSelectorLabel(`\`${entry.model}\``, entry.thinkingLevel)}`);
	}
	if (lines.length === 0) return undefined;
	return (
		<section head="Fallback chain">
			<md text={lines.join("\n")} />
		</section>
	);
}

/** The selected Task models row's preview: its model, grant and fallback chain, then the policy mode and where edits save. */
function policyPreview(hub: ModelHubState, row: RolesRow | undefined): JSXNode[] {
	const children: JSXNode[] = [];
	if (row?.kind === "grant") {
		const grant = hub.policyGrant(row.id);
		if (grant?.model) children.push(...modelPreview(hub.browser, itemOf(grant.model), "full", hub.currentSelector));
		else children.push(<text spans={[{ s: "mono", t: row.id }]} role="omp.picker.title" />);
		if (grant) {
			const hint = policyGrantHint(grant);
			children.push(
				<kv
					items={[
						{ k: [{ s: "muted", t: "Efforts" }], v: policyEffortsLabel(grant.efforts) },
						{
							k: [{ s: "muted", t: "Task role" }],
							v: grant.isDefault ? "default (modelRoles.task)" : "not the default",
						},
						{
							k: [{ s: "muted", t: "Per-call" }],
							v: grant.chainOnly ? "chain-only: role values and fallbacks" : "task and eval picks",
						},
						...(grant.kind ? [{ k: [{ s: "muted", t: "Kind" }], v: grant.kind }] : []),
						...(hint ? [{ k: [{ s: "muted", t: "Host" }], v: hint }] : []),
					]}
				/>,
			);
		}
	} else if (row?.kind === "fallback") {
		const resolved = hub.resolveFallbackEntry(row.role, row.chainIndex);
		if (resolved) children.push(...modelPreview(hub.browser, resolved.item, "full", hub.currentSelector));
		else children.push(<text spans={[{ s: "mono", t: row.model }]} role="omp.picker.title" />);
		const outside = hub.fallbackPolicyWarning(row);
		if (outside)
			children.push(
				<text spans={[{ s: "muted", t: `${outside}: checked again when the fallback runs` }]} wrap="word" />,
			);
	} else {
		children.push(
			<text role="omp.picker.title" text="Task models" />,
			<text spans={[{ s: "muted", t: hub.policyEmptyText() }]} wrap="word" />,
		);
	}
	if (row?.kind === "grant" || row?.kind === "fallback") {
		const section = chainSection(hub, row.role);
		if (section) children.push(section);
	}
	children.push(<text spans={[{ s: "muted", t: hub.policySummary() }]} wrap="word" />);
	return children;
}

function itemOf(model: ModelBrowserItem["model"]): ModelBrowserItem {
	return { provider: model.provider, id: model.id, model, selector: `${model.provider}/${model.id}` };
}

/** The selected Roles row's preview: its Judge warning, its model's facts and its fallback chain. */
function rolePreview(hub: ModelHubState, row: RolesRow | undefined): JSXNode[] {
	const children: JSXNode[] = [];
	const warning = hub.judgeRowError(row);
	if (warning) children.push(<text spans={[{ s: "error", t: warning }]} wrap="word" />);
	const chain = (key: string): void => {
		const section = chainSection(hub, key);
		if (section) children.push(section);
	};
	switch (row?.kind) {
		case "role": {
			const info = hub.source.getRoleInfo(row.role);
			const assignment = hub.roles[row.role];
			const tierText = hub.roleTierText(row.role);
			if (assignment) {
				children.push(...modelPreview(hub.browser, itemOf(assignment.model), "full", hub.currentSelector));
				children.push(
					<kv
						items={[
							{ k: [{ s: "muted", t: "Role" }], v: info.name },
							{
								k: [{ s: "muted", t: "Thinking" }],
								v: getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label,
							},
							{ k: [{ s: "muted", t: "Source" }], v: assignment.autoSelected ? "auto-selected" : "configured" },
							...(tierText ? [{ k: [{ s: "muted", t: "Tier" }], v: tierText }] : []),
						]}
					/>,
				);
			} else {
				children.push(
					<text role="omp.picker.title" text={info.name} />,
					<text spans={[{ s: "muted", t: "Not assigned; no available model fits this role." }]} wrap="word" />,
				);
			}
			chain(row.role);
			break;
		}
		case "fallback": {
			const resolved = hub.resolveFallbackEntry(row.role, row.chainIndex);
			if (resolved) children.push(...modelPreview(hub.browser, resolved.item, "full", hub.currentSelector));
			else children.push(<text spans={[{ s: "mono", t: row.model }]} role="omp.picker.title" />);
			chain(row.role);
			break;
		}
		case "chainKey":
			children.push(<text spans={[{ s: "mono", t: row.role }]} role="omp.picker.title" />);
			chain(row.role);
			break;
		case "newRole":
			children.push(
				<text role="omp.picker.title" text="New role" />,
				<text spans={[{ s: "muted", t: "Name a custom role, then pick the model it runs on." }]} wrap="word" />,
			);
			break;
		case "newFallback":
			children.push(
				<text role="omp.picker.title" text="New fallback chain" />,
				<text
					spans={[{ s: "muted", t: "Pick the model (or provider) a new retry fallback chain protects." }]}
					wrap="word"
				/>,
			);
			break;
	}
	return children;
}

/** A signed-out provider's preview: how to sign in and its catalog. */
function lockedPreview(hub: ModelHubState): JSXNode[] {
	const entry = hub.activeEntry();
	const children: JSXNode[] = [
		<text role="omp.picker.title" text={entry.label} />,
		<text spans={[{ s: "muted", t: hub.lockedMessage(entry) }]} wrap="word" />,
	];
	const count = entry.catalogCount ?? 0;
	const models = hub.lockedCatalog(entry);
	if (count > 0 && !hub.scoped)
		children.push(
			<section head={`${count} models in catalog`}>
				<md text={models.map(model => `- \`${model.id}\``).join("\n")} />
			</section>,
		);
	return children;
}

/** The open native route form's preview: the step's guidance, the request it sends, its error and test. */
function editorPreview(hub: ModelHubState, editor: NativeRouteEditor): JSXNode[] {
	const field = editor.field;
	const children: JSXNode[] = [
		<text role="omp.picker.title" text={field.label} />,
		<text spans={[{ s: "muted", t: field.description }]} wrap="word" />,
	];
	if (field.kind === "select") {
		const choice = field.items[field.index];
		if (choice) children.push(<text spans={[{ s: "mono", t: choice.description }]} wrap="word" />);
	}
	const request = nativeRequestPreview(editor);
	if (request) {
		children.push(<text spans={[{ s: "mono", t: request.request }]} wrap="word" />);
		if (request.warning) children.push(<text spans={[{ s: "warning", t: request.warning }]} wrap="word" />);
	}
	if (field.error) children.push(<text spans={[{ s: "error", t: field.error }]} wrap="word" />);
	const test = hub.nativeTestStatus();
	if (test) children.push(<text spans={[{ s: test.style, t: test.text }]} wrap="word" />);
	if (editor.kind === "create" && editor.metadataSaved)
		children.push(
			<text spans={[{ s: "muted", t: "Close, then reopen /model to finish configuration." }]} wrap="word" />,
		);
	return children;
}

/** The hub's native props for the current view. */
function hubProps(hub: ModelHubState): TspPickerProps {
	hub.version();
	const entry = hub.activeEntry();
	const rolesView = hub.rolesView();
	const strip = hub.strip;
	const editor = hub.nativeEditor;
	const subtitle = (): TspPickerProps["subtitle"] => {
		if (hub.assignmentPending) return editor ? "Saving native route…" : "Applying model…";
		if (editor) {
			const test = hub.nativeTestStatus();
			return [
				{ s: "strong", t: nativeEditorHead(editor) },
				...(test
					? [
							{ s: "muted", t: " · " },
							{ s: test.style, t: test.text },
						]
					: []),
			];
		}
		const warning = hub.judgeWarning();
		if (warning) return [{ s: "error", t: warning }];
		const assigning = hub.assigning;
		if (assigning !== null) {
			if (assigning.kind === "fallbackKey") return "New fallback chain — pick the model it protects";
			if (assigning.kind === "grant") return "New task model: pick the model to grant";
			const info = hub.source.getRoleInfo(assigning.role);
			const verb =
				assigning.kind === "role"
					? "Assigning"
					: assigning.index === null
						? "Adding fallback for"
						: "Replacing fallback of";
			const scope = assigning.kind === "role" && hub.source.modelRoleStorage === "session" ? " (this session)" : "";
			return [{ t: `${verb} ` }, { s: "strong", t: `${info.tag ?? info.name ?? assigning.role}${scope}` }];
		}
		if (hub.configError && entry.kind !== "provider") return [{ s: "error", t: hub.configError }];
		if (entry.kind === "provider" && hub.isRefreshing(entry.providerId))
			return `${entry.label} · refreshing model list…`;
		const manageUrl = hub.manageUrl(entry);
		if (manageUrl && entry.providerId) {
			const off = hub.accessOff(entry.providerId);
			return [
				{ s: off ? "warning" : "muted", t: off ? "Off for this account · " : "On · " },
				{ s: "muted", t: `F6 manages access at ${manageUrl}` },
			];
		}
		if (hub.policyView()) return hub.policySummary();
		// What a write in the selected layer does; cleared roles fall back to auto-selection outside Project.
		const scopeText = hub.scopeSummary(rolesView);
		const summary =
			rolesView && hub.selectionScope !== "project"
				? `${scopeText} · Cleared roles fall back to auto-selection`
				: scopeText;
		const presets = rolesView ? hub.presets() : undefined;
		if (presets && presets.names.length > 0)
			return [
				{ s: "muted", t: "Preset " },
				presets.active ? { s: "strong", t: presets.active } : { s: "muted", t: "custom" },
				{ s: "muted", t: hub.scoped ? ` · ${scopeText} · --models scope` : ` · ${summary}` },
			];
		if (hub.scoped) return `${scopeText} · --models scope`;
		return summary;
	};
	const base: TspPickerProps = {
		title: "Models",
		subtitle: subtitle(),
		icon: "cpu",
		noun: rolesView ? "roles" : "models",
		size: "lg",
		layout: "rows",
		preview: "side",
		// The rows views' letter commands (and an open route form) own printable keys until a query is live.
		query: editor || (hub.rowsView() && hub.browser.query.length === 0) ? null : hub.browser.query,
		cursor: hub.browser.cursor,
		placeholder: "Search models…",
		scopes: pickerScopes(hub),
		scope: entry.id,
		actions: pickerActions(hub),
		strip: editor ? editorStrip(editor) : strip ? pickerStrip(hub, strip) : null,
		focus: editor || strip ? "strip" : hub.focus === "scope" ? "scopes" : "list",
	};
	if (rolesView) {
		const row = hub.rolesRows[hub.roleIndex];
		return {
			...base,
			tabs: ROLE_TABS.map(tab => ({
				id: tab,
				label: tab === "all" ? "All" : tab === "chat" ? "Chat" : "Kinds",
				count: hub.visibleRoleIds().filter(role => tab === "all" || hub.source.getRoleInfo(role).section === tab)
					.length,
			})),
			tab: hub.roleTab,
			columns: ROLE_PICKER_COLUMNS,
			items: rolePickerItems(hub),
			order: rolePickerOrder(hub),
			selected: row && row.kind !== "separator" ? rolesRowKey(row, hub.roleIndex) : null,
			total: hub.allRolesRowCount(),
		};
	}
	if (hub.policyView()) {
		const row = hub.rolesRows[hub.roleIndex];
		return {
			...base,
			columns: POLICY_PICKER_COLUMNS,
			items: policyPickerItems(hub),
			order: policyPickerOrder(hub),
			selected: row ? rolesRowKey(row, hub.roleIndex) : null,
			total: hub.rolesRows.length,
			empty: hub.policyEmptyText(),
		};
	}
	const catalogue = hub.browser.pickerItems(hub.availableItems);
	const current = hub.currentSelector;
	if (hub.lockedView())
		return {
			...base,
			columns: MODEL_PICKER_COLUMNS,
			...catalogue,
			order: [],
			selected: null,
			total: entry.catalogCount ?? 0,
			empty: hub.lockedMessage(entry),
			...(current ? { current: [current] } : {}),
		};
	const query = hub.browser.query.trim();
	const grouping = {
		providers: entry.kind === "all" && query.length === 0,
		rest: entry.kind === "provider" ? entry.label : query ? "Matches" : "All models",
	};
	const view = hub.browser.pickerOrder(grouping);
	const refreshing = hub.catalogRefreshing || (entry.kind === "provider" && hub.isRefreshing(entry.providerId));
	const state =
		view.count > 0 || query
			? "ready"
			: refreshing
				? "loading"
				: hub.configError && !hub.assigning
					? "error"
					: "ready";
	const kindCounts = new Map<string, number>();
	for (const item of hub.candidateItems) {
		const kind = modelKind(item.model);
		kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
	}
	return {
		...base,
		tabs: MODEL_KIND_TABS.map(kind => ({
			id: kind,
			label: MODEL_KIND_LABELS[kind],
			count: kind === "all" ? hub.candidateItems.length : (kindCounts.get(kind) ?? 0),
		})),
		tab: hub.modelKindTab,
		...hub.browser.pickerRows(catalogue, grouping, current),
		state,
		...(state === "error" && hub.configError ? { message: hub.configError } : {}),
		empty:
			hub.emptyStateMessage()?.trim() ??
			(entry.kind === "provider" ? `No models from ${entry.label} yet` : "No models available in this scope"),
	};
}

/**
 * Pane columns from which the hub draws the frontier chart in its preview. Tern keeps the preview
 * beside the rows only on a sheet at least 980px wide (narrower, it moves under the rows, then
 * hides): about 120 columns of a default-size font, so a narrower pane keeps the rows whole.
 */
const CHART_MIN_COLUMNS = 120;

/** The side preview for the current view; on All models a wide pane leads it with the frontier chart. */
function hubPreview(hub: ModelHubState, columns: number): JSXNode[] {
	hub.version();
	const editor = hub.nativeEditor;
	if (editor) return editorPreview(hub, editor);
	if (hub.rolesView()) return rolePreview(hub, hub.rolesRows[hub.roleIndex]);
	if (hub.policyView()) return policyPreview(hub, hub.rolesRows[hub.roleIndex]);
	if (hub.lockedView()) return lockedPreview(hub);
	const selected = hub.browser.selected();
	const facts: JSXNode[] = selected ? modelPreview(hub.browser, selected, "full", hub.currentSelector) : [];
	// Outside an active policy, the preview says so (role values and chains may still use the model).
	const note = selected ? hub.policyNote(selected.model) : undefined;
	if (note) facts.push(<text spans={[{ s: "muted", t: note }]} />);
	const warning = hub.judgeWarning();
	if (warning) facts.push(<text spans={[{ s: "error", t: warning }]} wrap="word" />);
	return hub.activeEntry().kind === "all" && columns >= CHART_MIN_COLUMNS
		? [...frontierPreview(hub, selected), ...facts]
		: facts;
}

/** The scope's models' price vs Int, role holders tagged with their roles, the selected model ringed. */
function frontierPreview(hub: ModelHubState, selected: ModelBrowserItem | undefined): JSXNode[] {
	const chart = hub.frontierChart();
	if (chart.points.length === 0) return [];
	return [
		<chart
			key="frontier"
			kind="scatter"
			frontier="up-left"
			size="lg"
			xLog
			xUnit="$"
			xLabel="$/M"
			yLabel="Int"
			points={chart.points}
			selected={selected ? chart.pointIds.get(selected.selector) : undefined}
			onSelect={id => hub.selectFrontierPoint(id)}
		/>,
	];
}

export function ModelHub(props: ModelHubProps): JSXNode {
	const hub = new ModelHubState(props.source, props.registry, props.scopedModels, props.callbacks, {
		...props.options,
		terminalRows: props.terminalRows,
	});
	props.onState?.(hub);
	onCleanup(() => hub.dispose());
	effect(() => hub.browser.setMaxVisible(hub.contentRows() - 7));
	const term: ModelHubTerm = { role: "omp.model-hub", hub };
	// One computation per change: `pickerItems` tracks which rows went out whole.
	const shown = computed(() => hubProps(hub));
	const prop =
		<K extends keyof TspPickerProps>(key: K) =>
		(): TspPickerProps[K] =>
			shown()[key];
	return (
		<picker
			title={prop("title")}
			subtitle={prop("subtitle")}
			icon={prop("icon")}
			noun={prop("noun")}
			size={prop("size")}
			layout={prop("layout")}
			preview={prop("preview")}
			query={prop("query")}
			cursor={prop("cursor")}
			placeholder={prop("placeholder")}
			scopes={prop("scopes")}
			scope={prop("scope")}
			actions={prop("actions")}
			strip={prop("strip")}
			focus={prop("focus")}
			tabs={prop("tabs")}
			tab={prop("tab")}
			columns={prop("columns")}
			items={prop("items")}
			itemsAdd={prop("itemsAdd")}
			itemsDel={prop("itemsDel")}
			order={prop("order")}
			hits={prop("hits")}
			selected={prop("selected")}
			current={prop("current")}
			total={prop("total")}
			state={prop("state")}
			message={prop("message")}
			empty={prop("empty")}
			term={term}
			onKey={key => hub.handleKey(key)}
			onPaste={paste => hub.paste(paste.text)}
			onSelect={item => hub.handleEvent({ type: "select", item })}
			onActivate={item => hub.handleEvent({ type: "activate", item })}
			onAction={(act, event) => hub.handleEvent({ type: "action", act, value: event.value })}
		>
			{() => hubPreview(hub, props.terminalColumns?.() ?? 0)}
		</picker>
	);
}
