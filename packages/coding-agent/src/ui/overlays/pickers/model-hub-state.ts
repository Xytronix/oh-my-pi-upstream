/**
 * The /models hub's state: a sidebar of scopes (Roles, All models, one entry
 * per provider — signed-out providers too, dimmed) beside either a model list
 * ({@link ModelBrowserState}) or the Roles view, which manages assignments,
 * retry fallback chains, the ctrl+p cycle and presets.
 *
 * Arrow keys belong to one pane (`focus`): the sidebar hops scopes, the list
 * moves rows; Tab flips, ←/→ move between them, typing searches the catalog
 * (provider entries without matches dim and the hop skips them). Picking a
 * model opens a chip strip of the roles it can fill (and fallback chains);
 * assigning a role then offers its thinking levels. A footer name field
 * creates a role, saves a preset or sets a model's compaction limit.
 *
 * Every read and write targets the selected settings layer (Ctrl+S cycles
 * Global, Session and, with project role storage, Project): Global opens by
 * default, Session edits this session and its default switches the active
 * model. The Judge role takes native judgment routes only; Ctrl+R declares a
 * model's native protocol and endpoint root, Ctrl+N a new native Judge model
 * (see `model-hub-native-route`), both Global provider metadata.
 *
 * Every view reads it reactively through {@link ModelHubState.version}; the
 * terminal look is `styles/pickers/model-hub`, the native tree `model-hub.tsx`.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	isJudgmentApi,
	type JudgmentApi,
	nativeJudgeProviderHosts,
	nativeJudgeRootDefault,
	validateNativeJudgeEndpointRoot,
	validateNativeJudgeProviderId,
} from "@oh-my-pi/pi-ai/judgment/native";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { getSelectableEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { hasTokenPrice } from "@oh-my-pi/pi-catalog/pricing";
import { MODEL_KINDS, type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { parseCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { batch, type KeyEvent, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { isValidModelPresetName } from "../../../config/model-presets";
import {
	canonicalModelId,
	findPolicyModel,
	isChainOnlyModel,
	localModel,
	MODEL_POLICY_EFFORTS,
	type ModelPolicy,
	modelPolicyActive,
	policyModelKind,
} from "../../../config/model-policy";
import {
	formatModelSelectorValue,
	MAX_THINKING_SUFFIX_OPTIONS,
	parseRoutedModelString,
	type RoutedModelString,
} from "../../../config/model-selector";
import { configuredProviderIconValue, ternLogo } from "../../../config/provider-icons";
import {
	providerAccessOff,
	providerDisplayName,
	providerManageUrl,
	providerRequiredScope,
} from "@oh-my-pi/pi-catalog/compat/auth";
import {
	buildBrowserItems,
	buildSessionModelScope,
	CHAT_MODEL_ROLE_IDS,
	ModelSearchIndex,
	type ModelBrowserItem,
	type RoleAssignments,
	sortModelItems,
} from "../../../modes/view-model/overlays/model-browser";
import { type FrontierChart, frontierChart } from "../../../modes/view-model/overlays/model-frontier";
import {
	type ModelHubCallbacks,
	type ModelHubOptions,
	type ModelHubRegistry,
	type ModelHubSource,
	type ModelRoleSelectionScope,
	type NativeJudgeRouteTest,
	nativeBaseUrlError,
	nativeJudgeEligibilityError,
	type ScopedModelItem,
} from "../../../modes/view-model/overlays/model-hub";
import { AUTO_THINKING, canTurnThinkingOff, getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import { END_SLICE, runSlicedWork, type SlicedWork } from "../../../utils/sliced-work";
import { type ConfiguredThinkingLevel, sanitizeDisplayWarning } from "../../../utils/render-utils";
import { type FastServiceTier, type FastTierStep, nextFastServiceTier } from "../../../config/service-tier";
import { hubGeometry } from "../../styles/pickers/hub-frame";
import { editLine, type LineState } from "../settings/line-edit";
import { glyph, ModelBrowserState, thinkingGlyph } from "./model-browser-state";
import {
	type NativeJudgeCreateEditor,
	type NativeJudgeCreateStep,
	type NativeJudgeCreateTarget,
	nativeRootDescription,
	type NativeRouteEditEditor,
	type NativeRouteEditor,
	type NativeRouteField,
	type NativeRouteTestState,
	preselectedJudgmentApi,
	protocolField,
	textField,
} from "./model-hub-native-route";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";

/**
 * A rows-view row: a role, a model/wildcard chain header, a Task models grant, a chain entry, or a
 * "+ New …" row. A chain entry keeps its configured `selector` (the text writes and lookups use)
 * beside what its row shows.
 */
export type RolesRow =
	| { kind: "role"; role: string }
	| { kind: "chainKey"; role: string }
	/** A `modelPolicy.models` grant (Task models); `role` keys its model-keyed fallback chain. */
	| { kind: "grant"; role: string; id: string }
	| {
			kind: "fallback";
			role: string;
			chainIndex: number;
			selector: string;
			/** The entry's `provider/id`, `@upstream` routing kept, effort suffix dropped. */
			model: string;
			/** The entry's explicit effort; undefined when it inherits. */
			thinkingLevel: ConfiguredThinkingLevel | undefined;
	  }
	| { kind: "separator" }
	| { kind: "newFallback" }
	| { kind: "newRole" };

/**
 * What the model list is picking for: a role's model, a fallback slot, a new chain's protected model, or a
 * new Task models grant.
 */
type AssignTarget =
	| { kind: "role"; role: string }
	| { kind: "fallback"; role: string; index: number | null }
	| { kind: "fallbackKey" }
	| { kind: "grant" };

/** A sidebar scope. */
export interface SidebarEntry {
	readonly id: string;
	readonly kind: "recent" | "roles" | "all" | "policy" | "separator" | "provider";
	readonly label: string;
	readonly annotation?: string;
	readonly providerId?: string;
	readonly locked?: boolean;
	readonly oauth?: boolean;
	readonly catalogCount?: number;
}

/** A chip of the footer strip. */
export interface StripChip {
	readonly label: string;
	readonly action: "assign" | "unassign" | "fallback" | "fallbackModel" | "fallbackProvider" | "thinking" | "effort";
	readonly role?: string;
	readonly thinkingLevel?: ConfiguredThinkingLevel;
	readonly scope?: ModelRoleSelectionScope;
	/** The role already holds this model (a Session default chip still switches to it rather than clearing). */
	readonly assigned?: boolean;
	/** An effort chip toggled on: the efforts strip saves the chips that are on. */
	readonly on?: boolean;
}

/** The footer strip: chips to pick from, or a name field. */
export type StripState =
	| {
			kind: "role" | "thinking";
			item: ModelBrowserItem;
			chips: StripChip[];
			index: number;
			role?: string;
			/** A thinking strip editing a fallback-chain entry instead of a role. */
			fallbackIndex?: number;
			scope?: ModelRoleSelectionScope;
			/** Land back on the rows view it came from (Roles or Task models) when a thinking strip closes. */
			returnToRows: boolean;
			/** The thinking level already committed. */
			initialThinkingLevel?: ConfiguredThinkingLevel;
	  }
	| {
			/** Toggles the efforts a `modelPolicy.models` grant allows; Enter saves the chips that are on. */
			kind: "efforts";
			/** The grant's id as written in `modelPolicy.models`. */
			id: string;
			/** Its model on this host; undefined when the catalog lacks it. */
			model: Model | undefined;
			chips: StripChip[];
			index: number;
	  }
	| {
			kind: "name";
			purpose: "role" | "preset";
			field: LineState;
			/** Why the last submitted name was refused. */
			error?: string;
	  }
	| {
			kind: "name";
			purpose: "compaction";
			model: Model;
			field: LineState;
			error?: string;
			/** The warning a second Enter on the same `value` accepts. */
			confirm?: { value: string; message: string };
	  };

/** A rows-view command, Roles or Task models (keys and action buttons share it). */
export type RolesAction =
	| "pick"
	| "clear"
	| "fallback"
	| "cycle"
	| "earlier"
	| "later"
	| "new"
	| "thinking"
	| "compaction"
	| "save"
	| "nextPreset"
	| "prevPreset"
	| "fast"
	| "grant"
	| "addGrant"
	| "chainOnly";

/** Letter keys of the Roles view. */
const ROLES_ACTION_KEYS: Readonly<Record<string, RolesAction>> = {
	x: "clear",
	f: "fallback",
	// `f`'s shifted twin: the role's fast mode.
	F: "fast",
	c: "cycle",
	"[": "earlier",
	"]": "later",
	n: "new",
	t: "thinking",
	k: "compaction",
	s: "save",
	// Letter twins of ctrl+←/→, which macOS reserves for switching Spaces.
	p: "nextPreset",
	P: "prevPreset",
};

/** Letter keys of the Task models view. */
const POLICY_ACTION_KEYS: Readonly<Record<string, RolesAction>> = {
	x: "clear",
	f: "fallback",
	g: "grant",
	n: "addGrant",
	o: "chainOnly",
	t: "thinking",
	"[": "earlier",
	"]": "later",
};

/** A `modelPolicy.models` grant as the Task models view shows it. */
export interface PolicyGrant {
	/** The id as written in `modelPolicy.models`. */
	readonly id: string;
	/** Explicit efforts it may run at; empty = the default effort only. */
	readonly efforts: readonly string[];
	/** The model it names on this host, directly or through a route; undefined when the catalog lacks it. */
	readonly model: Model | undefined;
	/** A credentialed route serves it. */
	readonly available: boolean;
	/** Runs only as a role value or fallback target, never as a per-call pick. */
	readonly chainOnly: boolean;
	/** The kind `modelPolicy.kinds` records for it, when not chat. */
	readonly kind: string | undefined;
	/** `modelRoles.task` in the selected scope runs it. */
	readonly isDefault: boolean;
}

/** A grant's efforts as rows show them (`low medium high`); an empty list allows the default effort only. */
export function policyEffortsLabel(efforts: readonly string[]): string {
	return efforts.length > 0
		? efforts.map(effort => getConfiguredThinkingLevelMetadata(effort as ConfiguredThinkingLevel).label).join(" ")
		: "default only";
}

/** Why a grant cannot run on this host; undefined when a credentialed route serves it. */
export function policyGrantHint(grant: PolicyGrant): string | undefined {
	if (!grant.model) return "not in this host's catalog";
	return grant.available ? undefined : "no credentials on this host";
}

export const MODEL_KIND_TABS: ReadonlyArray<"all" | ModelKind> = ["all", ...MODEL_KINDS];
export const ROLE_TABS = ["all", "chat", "kind"] as const;
export type RoleTab = (typeof ROLE_TABS)[number];

/** Kind tab labels. */
export const MODEL_KIND_LABELS: Readonly<Record<"all" | ModelKind, string>> = {
	all: "All",
	chat: "Chat",
	tiny: "Tiny",
	image: "Image",
	tts: "TTS",
	stt: "STT",
	search: "Search",
	judge: "Judge",
	embedding: "Embedding",
	rerank: "Rerank",
	video: "Video",
	realtime: "Realtime",
};

/**
 * Settings layers the hub edits; Project only with project role storage, Session alone while the
 * session is on a model preset (its role edits stay with the session until `/modelpreset save`).
 */
const MODEL_SCOPES: readonly ModelRoleSelectionScope[] = ["global", "session"];
const PROJECT_MODEL_SCOPES: readonly ModelRoleSelectionScope[] = ["global", "session", "project"];
const PRESET_MODEL_SCOPES: readonly ModelRoleSelectionScope[] = ["session"];

/** A selection scope's name (`Global`). */
export function scopeLabel(scope: ModelRoleSelectionScope): string {
	return `${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
}

/**
 * Columns of each scope label on the terminal scope row (` Global  Session `,
 * after a one-cell indent), for its painter and its clicks.
 */
export function scopeRowRanges(
	scopes: readonly ModelRoleSelectionScope[],
): { start: number; end: number; scope: ModelRoleSelectionScope }[] {
	const ranges: { start: number; end: number; scope: ModelRoleSelectionScope }[] = [];
	let column = 1;
	for (const scope of scopes) {
		const width = scopeLabel(scope).length + 2;
		ranges.push({ start: column, end: column + width, scope });
		column += width + 1;
	}
	return ranges;
}

/** Accepted compaction-limit input, shown beside the field. */
export const COMPACTION_INPUT_HINT = "400k base · f400k fixed · 80% · empty resets";
/** Accepted role/preset names, shown beside the field. */
export const NAME_INPUT_HINT = "letters, digits, - and _";
const PROVIDER_REFRESH_DEBOUNCE_MS = 120;
const RECENT_LIMIT = 15;
/** Stable key of a Roles-view row (picker item id). */
export function rolesRowKey(row: RolesRow, index: number): string {
	switch (row.kind) {
		case "role":
			return `role:${row.role}`;
		case "chainKey":
			return `chain:${row.role}`;
		case "grant":
			return `grant:${row.id}`;
		case "fallback":
			return `fallback:${row.role}:${row.chainIndex}`;
		case "separator":
			return `sep:${index}`;
		case "newRole":
		case "newFallback":
			return row.kind;
	}
}

/** Providers already auto-refreshed this process (selecting one fetches its list at most once; F5 forces). */
const autoRefreshedProviders = new Set<string>();

/** Test hook: forget which providers were auto-refreshed. */
export function resetProviderAutoRefreshGuard(): void {
	autoRefreshedProviders.clear();
}

/** Whether the compaction field still holds the text its pending warning was raised for. */
export function compactionConfirmPending(strip: Extract<StripState, { purpose: "compaction" }>): boolean {
	return strip.confirm !== undefined && strip.confirm.value === strip.field.text;
}

/** What `F` does next on a role row whose `modelRoleFast` preference is `fast`: none → fast → standard → none. */
export function roleFastStepLabel(fast: boolean | undefined): string {
	return fast === undefined ? "Run fast" : fast ? "Run standard" : "Clear fast";
}

/** What `F` does next on a model row: the family tier it selects. */
export function tierStepLabel(tier: FastServiceTier | undefined): string {
	return tier === "ultrafast" ? "Ultrafast tier" : tier === "priority" ? "Fast tier" : "Standard tier";
}

/** A role's `modelRoleFast` preference as its row and preview show it. */
export function roleFastLabel(fast: boolean): string {
	return fast ? "role fast" : "role standard";
}

/** The printable text of a key, when it types one. */
function printable(key: KeyEvent): string | undefined {
	const text = key.text;
	return text !== undefined && text !== "" && !/[\x00-\x1f\x7f]/.test(text) ? text : undefined;
}

/** The hub state. */
export class ModelHubState {
	readonly source: ModelHubSource;
	readonly registry: ModelHubRegistry;
	readonly callbacks: ModelHubCallbacks;
	readonly browser: ModelBrowserState;
	/** Bumped on every change a view shows; views read it to follow the state. */
	readonly #version = signal(0);
	readonly #rows: () => number;

	#scopedModels: ReadonlyArray<ScopedModelItem>;
	#roles: RoleAssignments = {};
	readonly #searchIndex = new ModelSearchIndex();
	#availableItems: ModelBrowserItem[] = [];
	#recentItems: ModelBrowserItem[] = [];
	#recentSelectors: ReadonlySet<string> = new Set();
	#candidateItems: ModelBrowserItem[] = [];
	/** The scope's rows on the current kind tab, before the query: what the frontier chart plots. */
	#listedItems: ModelBrowserItem[] = [];
	/** The frontier chart over `#listedItems`, rebuilt when they or the role assignments change. */
	#frontier: { items: readonly ModelBrowserItem[]; roles: RoleAssignments; chart: FrontierChart } | undefined;
	#modelKindTab: "all" | ModelKind = "all";
	#roleTab: RoleTab = "all";
	#configError: string | undefined;

	#entries: SidebarEntry[] = [];
	#fixedEntries: SidebarEntry[] = [];
	#unlockedProviders: SidebarEntry[] = [];
	#lockedProviders: SidebarEntry[] = [];
	#recentSearchCount = 0;
	#searchTotal = 0;
	/** Per-provider match counts while a query is live; null otherwise. */
	#searchCounts: Map<string, number> | null = null;
	#activeEntryId = "all";
	#sidebarScroll = 0;
	#sidebarHover: number | null = null;
	/** Arrow-key ownership: the sidebar (`scope`) or the rows (`list`). */
	#focus: "scope" | "list" = "scope";

	#rolesRows: RolesRow[] = [];
	#roleIndex = 0;
	#roleHover: number | null = null;
	#roleScrollStart = 0;
	/** The rows view `#rolesRows` holds: Roles, or Task models (`policy`). */
	#rowsKind: "roles" | "policy" = "roles";
	/** The other rows view's cursor and scroll, restored when it shows again. */
	#parkedRows = { index: 0, scroll: 0 };
	/** Task models grants by id, as the rows were last built. */
	#policyGrants = new Map<string, PolicyGrant>();
	/** The canonical ids a policy snapshot grants: every model row asks per paint. */
	#grantedIds: { policy: ModelPolicy; ids: ReadonlySet<string> } | undefined;

	#assigning: AssignTarget | null = null;
	#strip: StripState | null = null;
	/** The open Ctrl+R / Ctrl+N form; it takes every key until it closes. */
	#nativeEditor: NativeRouteEditor | null = null;
	/** The native Judge model Ctrl+N created, listed while the user explicitly assigns it. */
	#createdNativeJudge: Model | undefined;
	/** A refused Judge pick, route action or fallback write, shown until the selection moves. */
	#selectionError: string | undefined;
	/** The list row the selection error was raised on. */
	#selectedSelector: string | undefined;
	#assignmentPending = false;
	/** The role the last hub assign wrote and its row: a repeat Enter there must not toggle it off. */
	#committed: { selector: string; role: string; scope: ModelRoleSelectionScope } | null = null;
	#presetCursor: { name: string; revision: number } | undefined;
	#disposed = false;

	#refreshingProviders = new Set<string>();
	#scheduledRefreshes = new Map<string, Timer>();
	#pendingCredentialRefreshes = new Set<string>();
	readonly #currentSelector: ModelHubOptions["currentSelector"];
	/** The opening freshness check is in flight (an empty scope shows as loading). */
	#catalogRefreshing = false;
	/** Stops following landings; set while the opening freshness check runs. */
	#stopFollowing: (() => void) | undefined;

	constructor(
		source: ModelHubSource,
		registry: ModelHubRegistry,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		callbacks: ModelHubCallbacks,
		options: ModelHubOptions & { terminalRows?: () => number } = {},
	) {
		this.source = source;
		this.registry = registry;
		this.callbacks = callbacks;
		this.#scopedModels = scopedModels;
		this.#currentSelector = options.currentSelector;
		this.#rows = options.terminalRows ?? (() => 40);
		// Global opens by default (Session on a model preset); a login round trip reopens in the scope it left.
		const scopes = this.selectionScopes();
		const initialScope = options.initialScope ?? "global";
		source.setScope(scopes.includes(initialScope) ? initialScope : scopes[0]!);
		this.browser = new ModelBrowserState(source, {
			emptyText: () => this.emptyStateMessage(),
			searchIndex: this.#searchIndex,
			// A subscription row shows "(sub)" only while it has no token price; a borrowed first-party card prices it.
			isSubscription: model =>
				(registry.isUsingOAuth?.(model) ?? false) && !(model.cost && hasTokenPrice(model.cost)),
			fastTier: model => this.fastTier(model),
			granted: model => this.policyMarked(model),
			watchedItems: () => this.#availableItems,
		});
		this.browser.onActivate = item => this.#activateItem(item);
		this.browser.onCancel = () => this.callbacks.onCancel();
		this.browser.onQueryChange = query => this.#onQueryChanged(query);
		this.browser.onPriceChange = () => this.#onQueryChanged(this.browser.query);
		this.browser.onSelectionChange = item => {
			if (item?.selector !== this.#committed?.selector) this.#committed = null;
			if (item?.selector !== this.#selectedSelector) {
				this.#selectedSelector = item?.selector;
				this.#selectionError = undefined;
			}
		};

		// Read the catalog as it is now, so the first Enter acts on cached models.
		this.#sync();
		const initial = options.initialProviderId;
		this.#setActiveEntry(
			initial && this.#entries.some(entry => entry.providerId === initial) ? `provider:${initial}` : "all",
		);

		// An explicit --models scope does not depend on catalog freshness.
		if (this.#scopedModels.length === 0) {
			this.#catalogRefreshing = true;
			const showError = (error: unknown): void => {
				this.#configError = errorMessage(error);
				this.#bump();
			};
			// Each provider's models show as they land, not once the slowest one answered.
			this.#stopFollowing = this.registry.onCatalogLanded(() => void this.#afterRegistryRefresh().catch(showError));
			this.registry
				.refreshIfStale()
				.then(changed => {
					if (changed) return this.#afterRegistryRefresh();
				})
				.catch(showError)
				.finally(() => {
					this.#stopFollowing?.();
					this.#catalogRefreshing = false;
					this.#bump();
				});
		}
	}

	/** Cancel pending provider refreshes, route tests and price wakeups (the host calls this when the hub closes). */
	dispose(): void {
		this.#disposed = true;
		this.#stopFollowing?.();
		this.#nativeEditor?.test?.controller.abort();
		this.browser.dispose();
		for (const timer of this.#scheduledRefreshes.values()) clearTimeout(timer);
		this.#scheduledRefreshes.clear();
		this.#refreshingProviders.clear();
		this.#pendingCredentialRefreshes.clear();
	}

	// ─── Reads ──────────────────────────────────────────────────────────────

	/** Read inside a view to follow every change. */
	version(): number {
		return this.#version();
	}

	/** Rows the hub's content takes (between the title row and the footer divider). */
	contentRows(): number {
		return Math.max(10, Math.max(16, this.#rows()) - 4);
	}

	get entries(): readonly SidebarEntry[] {
		return this.#entries;
	}

	get activeEntryId(): string {
		return this.#activeEntryId;
	}

	get focus(): "scope" | "list" {
		return this.#focus;
	}

	get strip(): StripState | null {
		return this.#strip;
	}

	get assigning(): AssignTarget | null {
		return this.#assigning;
	}

	get assignmentPending(): boolean {
		return this.#assignmentPending;
	}

	get configError(): string | undefined {
		return this.#configError;
	}

	get roles(): RoleAssignments {
		return this.#roles;
	}

	get rolesRows(): readonly RolesRow[] {
		return this.#rolesRows;
	}

	get roleIndex(): number {
		return this.#roleIndex;
	}

	get roleHover(): number | null {
		return this.#roleHover;
	}

	get roleTab(): RoleTab {
		return this.#roleTab;
	}

	get modelKindTab(): "all" | ModelKind {
		return this.#modelKindTab;
	}

	get availableItems(): readonly ModelBrowserItem[] {
		return this.#availableItems;
	}

	get candidateItems(): readonly ModelBrowserItem[] {
		return this.#candidateItems;
	}

	get recentItems(): readonly ModelBrowserItem[] {
		return this.#recentItems;
	}

	get scoped(): boolean {
		return this.#scopedModels.length > 0;
	}

	get currentSelector(): string | undefined {
		return this.#currentSelector?.();
	}

	get catalogRefreshing(): boolean {
		return this.#catalogRefreshing;
	}

	get searchCounts(): ReadonlyMap<string, number> | null {
		return this.#searchCounts;
	}

	get searchTotal(): number {
		return this.#searchTotal;
	}

	get recentSearchCount(): number {
		return this.#recentSearchCount;
	}

	get sidebarHover(): number | null {
		return this.#sidebarHover;
	}

	/** The open Ctrl+R / Ctrl+N form. */
	get nativeEditor(): NativeRouteEditor | null {
		return this.#nativeEditor;
	}

	/** The settings layer the hub reads and writes. */
	get selectionScope(): ModelRoleSelectionScope {
		return this.source.selectionScope;
	}

	/** The layers Ctrl+S cycles: Global and Session, plus Project with project role storage; Session alone on a preset. */
	selectionScopes(): readonly ModelRoleSelectionScope[] {
		const storage = this.source.modelRoleStorage;
		return storage === "project" ? PROJECT_MODEL_SCOPES : storage === "session" ? PRESET_MODEL_SCOPES : MODEL_SCOPES;
	}

	/** What the selected layer means for writes, for the status line (`Saved global roles · active model unchanged`). */
	scopeSummary(rolesView: boolean): string {
		const scope = this.source.selectionScope;
		if (scope === "session") return "Session roles · default switches active model";
		return rolesView
			? `Saved ${scope} roles · active model unchanged`
			: `Saved ${scope} defaults · active model unchanged`;
	}

	isRefreshing(providerId: string | undefined): boolean {
		return providerId !== undefined && this.#refreshingProviders.has(providerId);
	}

	activeEntry(): SidebarEntry {
		return this.#entries.find(entry => entry.id === this.#activeEntryId) ?? this.#entries[0]!;
	}

	/** The Roles view is showing (not picking a model for it). */
	rolesView(): boolean {
		return this.activeEntry().kind === "roles" && this.#assigning === null;
	}

	/** Task models (the model policy's grants) is showing (not picking a model for it). */
	policyView(): boolean {
		return this.activeEntry().kind === "policy" && this.#assigning === null;
	}

	/** A rows view is showing: Roles or Task models. */
	rowsView(): boolean {
		return this.rolesView() || this.policyView();
	}

	/** The operator's model policy; undefined when the host shows none. */
	get policy(): ModelPolicy | undefined {
		return this.source.modelPolicy;
	}

	/** Whether the host saves grants: `G` on a model row and the Task models edits. */
	canEditPolicy(): boolean {
		return this.source.modelPolicy !== undefined && this.callbacks.onPolicyGrantChange !== undefined;
	}

	/** `model`'s grant (route-aware); undefined when the policy does not list it. */
	policyEntryOf(model: Model): { id: string; efforts: readonly string[] } | undefined {
		const policy = this.source.modelPolicy;
		return policy?.configured ? findPolicyModel(policy, `${model.provider}/${model.id}`) : undefined;
	}

	/** Whether a model row carries the policy mark: an active policy (listing models, not off) grants it. */
	policyMarked(model: Model): boolean {
		const policy = this.source.modelPolicy;
		if (!policy || !modelPolicyActive(policy)) return false;
		if (this.#grantedIds?.policy !== policy) {
			const ids = new Set<string>();
			for (const id of policy.models.keys()) ids.add(canonicalModelId(id, policy.routes));
			this.#grantedIds = { policy, ids };
		}
		return this.#grantedIds.ids.has(canonicalModelId(`${model.provider}/${model.id}`, policy.routes));
	}

	/** The preview's note on a model an active policy leaves out; undefined otherwise. */
	policyNote(model: Model): string | undefined {
		const policy = this.source.modelPolicy;
		return policy && modelPolicyActive(policy) && !this.policyEntryOf(model) ? "not in modelPolicy" : undefined;
	}

	/** A Task models row's grant. */
	policyGrant(id: string): PolicyGrant | undefined {
		return this.#policyGrants.get(id);
	}

	/**
	 * Why a model-keyed chain entry falls outside an enforced policy: a muted warning, never a block
	 * (a fallback hop is checked again when it runs). Undefined for role chains and wildcards.
	 */
	fallbackPolicyWarning(row: RolesRow | undefined): string | undefined {
		if (row?.kind !== "fallback" || !row.role.includes("/") || row.selector.trim().endsWith("/*")) return undefined;
		const policy = this.source.modelPolicy;
		if (!policy?.configured || policy.mode !== "enforce") return undefined;
		const parsed = this.#parseFallbackEntry(row.selector);
		return parsed && !findPolicyModel(policy, `${parsed.provider}/${parsed.id}`) ? "not in modelPolicy" : undefined;
	}

	/** Task models' status: the policy mode, its grants and where edits save (Global, whatever the scope). */
	policySummary(): string {
		const policy = this.source.modelPolicy;
		if (!policy?.configured) return "modelPolicy unconfigured · every model allowed";
		const scope = this.source.selectionScope;
		const target = scope === "global" ? "edits save to Global" : `edits save to Global, not ${scopeLabel(scope)}`;
		return `modelPolicy ${policy.mode} · ${policy.models.size} granted · ${target}`;
	}

	/** Task models' empty state: what the policy does and how a grant starts it. */
	policyEmptyText(): string {
		const start = this.canEditPolicy() ? " Press n to add one, or G on a model in All models." : "";
		return `No task models: modelPolicy.models is empty, so every model is allowed.${start} Once a model is granted, enforce mode refuses task and eval picks outside the list.`;
	}

	/**
	 * Efforts a grant of `model` can list, in policy order: off and its selectable efforts (none for runners
	 * without a reasoning surface); every policy effort for a model the catalog lacks.
	 */
	policyEffortsFor(model: Model | undefined): string[] {
		if (!model) return [...MODEL_POLICY_EFFORTS];
		return this.thinkingOptionsFor(model).filter(level => level !== ThinkingLevel.Inherit && level !== AUTO_THINKING);
	}

	/** A signed-out provider's pane is showing. */
	lockedView(): boolean {
		const entry = this.activeEntry();
		return entry.kind === "provider" && entry.locked === true && this.#assigning === null;
	}

	/** Whether `entry` shows the model list. */
	isBrowserView(entry: SidebarEntry): boolean {
		if (this.#assigning !== null) return true;
		return entry.kind === "recent" || entry.kind === "all" || (entry.kind === "provider" && !entry.locked);
	}

	/** The frontier chart over the listed models: one point per model with an Int score and a price. */
	frontierChart(): FrontierChart {
		const items = this.#listedItems;
		const roles = this.#roles;
		if (this.#frontier?.items !== items || this.#frontier.roles !== roles)
			this.#frontier = { items, roles, chart: frontierChart(items, this.source, roles) };
		return this.#frontier.chart;
	}

	/** A click on a frontier point: select the first of its model's routes the list shows (the query may hide some). */
	selectFrontierPoint(pointId: string): void {
		batch(() => {
			if (this.#assignmentPending || this.#strip || !this.isBrowserView(this.activeEntry())) return;
			const routes = this.frontierChart().routes.get(pointId) ?? [];
			if (routes.some(route => this.browser.routePickerItem(route, false))) this.#focus = "list";
			this.#bump();
		});
	}

	visibleRoleIds(): string[] {
		return this.source.knownRoleIds.filter(role => !this.source.getRoleInfo(role).hidden);
	}

	/** First sidebar entry drawn: follows the active entry, clamped to the list. */
	sidebarScroll(): number {
		return Math.max(0, Math.min(this.#sidebarScroll, Math.max(0, this.#entries.length - this.contentRows())));
	}

	/** Roles rows the view shows at once (one less when an overflow line is needed). */
	rolesWindow(): { start: number; end: number; overflow: boolean } {
		const total = this.#rolesRows.length;
		// The pane: status row, tabs row, rows, the overflow line, the cycle line.
		const capacity = Math.max(0, this.contentRows() - 1 - 2 - 1);
		const overflow = total > capacity;
		const height = overflow ? Math.max(0, capacity - 1) : capacity;
		let start = this.#roleScrollStart;
		if (height > 0) {
			if (this.#roleIndex < start) start = this.#roleIndex;
			else if (this.#roleIndex >= start + height) start = this.#roleIndex - height + 1;
			start = Math.max(0, Math.min(start, Math.max(0, total - height)));
		} else start = 0;
		return { start, end: Math.min(start + height, total), overflow };
	}

	/** The fallback chains with malformed keys and entries dropped. */
	fallbackChains(): Record<string, string[]> {
		try {
			const chains = this.source.fallbackChains;
			if (!chains || typeof chains !== "object" || Array.isArray(chains)) return {};
			const clean: Record<string, string[]> = {};
			for (const key in chains) {
				const chain: unknown = chains[key];
				if (Array.isArray(chain)) clean[key] = chain.filter((entry): entry is string => typeof entry === "string");
			}
			return clean;
		} catch {
			return {};
		}
	}

	cycleOrder(): string[] {
		try {
			return [...this.source.cycleOrder];
		} catch {
			return [];
		}
	}

	/** Saved presets and the one the setup matches; empty unless the host can both list and switch. */
	presets(): { names: readonly string[]; active: string | undefined } {
		if (!this.callbacks.onSwitchPreset || !this.source.getModelPresets) return { names: [], active: undefined };
		return this.source.getModelPresets();
	}

	/** Rows the Roles view lists on the All tab (separators aside): the picker's `total`. */
	allRolesRowCount(): number {
		const chains = this.fallbackChains();
		const project = this.source.selectionScope === "project";
		let count = project ? 1 : 2;
		for (const role of this.visibleRoleIds()) count += 1 + (chains[role]?.length ?? 0);
		if (!project) for (const key in chains) if (key.includes("/")) count += 1 + chains[key]!.length;
		return count;
	}

	/**
	 * Thinking levels a role assignment can apply to `model`: none for non-chat
	 * runners or models without a reasoning surface. Verified restrictions stay
	 * intact; unknown controls allow unverified manual choices.
	 */
	thinkingOptionsFor(model: Model): ConfiguredThinkingLevel[] {
		if (modelKind(model) !== "chat") return [];
		const efforts = getSelectableEfforts(model);
		if (!model.reasoning && efforts.length === 0) return [];
		const off = canTurnThinkingOff(model) ? [ThinkingLevel.Off] : [];
		if (model.thinking?.unverified) return [ThinkingLevel.Inherit, ...off, ...efforts];
		return [ThinkingLevel.Inherit, ...off, AUTO_THINKING, ...efforts];
	}

	/** What `t` on a role row edits: the role's model in the selected scope; undefined when inert (and for Judge). */
	roleThinkingTarget(role: string): { item: ModelBrowserItem; scope: ModelRoleSelectionScope } | undefined {
		if (role === "judge") return undefined;
		const model = this.#roles[role]?.model;
		if (!model || this.thinkingOptionsFor(model).length === 0) return undefined;
		return { item: itemOf(model), scope: this.source.selectionScope };
	}

	/** The model a Roles row resolves to, whose compaction point `k` edits. */
	roleRowModel(): Model | undefined {
		const row = this.#rolesRows[this.#roleIndex];
		if (row?.kind === "role") return this.#roles[row.role]?.model;
		if (row?.kind === "fallback") return this.resolveFallbackEntry(row.role, row.chainIndex)?.item.model;
		return undefined;
	}

	/** The fast tier a request to `model` realizes now, as the statusline marks it (the host's effective tier). */
	fastTier(model: Model): FastServiceTier | undefined {
		return this.source.fastTierFor?.(model);
	}

	/** Whether `F` on a model row steps its family's session tier (the host supplies and sets live tiers). */
	takesTierToggle(): boolean {
		return this.source.serviceTiers !== undefined && this.callbacks.onServiceTierChange !== undefined;
	}

	/** The selected model row's next fast-tier step (`F`); undefined when the host or the model takes none. */
	serviceTierStep(): FastTierStep | undefined {
		const model = this.browser.selected()?.model;
		return model && this.takesTierToggle() ? nextFastServiceTier(model, this.source.serviceTiers) : undefined;
	}

	/** `role`'s `modelRoleFast` preference in the selected scope. */
	roleFast(role: string): boolean | undefined {
		return this.source.getModelRoleFast?.(role);
	}

	/** Whether `F` sets `role`'s fast-mode preference: chat roles, when the host persists it. */
	canSetRoleFast(role: string): boolean {
		return (
			this.callbacks.onRoleFastChange !== undefined &&
			this.source.getModelRoleFast !== undefined &&
			this.source.getRoleInfo(role).section === "chat"
		);
	}

	/**
	 * The Roles preview's Tier line: the session tier of `role`'s model family, then the role's
	 * `modelRoleFast` preference in the selected scope when it sets one.
	 */
	roleTierText(role: string): string | undefined {
		const parts: string[] = [];
		const model = this.#roles[role]?.model;
		if (model && this.source.serviceTiers) {
			const tier = this.fastTier(model);
			parts.push(`session ${tier === "ultrafast" ? "ultrafast" : tier === "priority" ? "fast" : "standard"}`);
		}
		const fast = this.roleFast(role);
		if (fast !== undefined) parts.push(roleFastLabel(fast));
		return parts.length > 0 ? parts.join(" · ") : undefined;
	}

	/** `F` on a model row: step its family's session tier (none → fast → ultrafast where offered → none). */
	#cycleServiceTier(): void {
		const model = this.browser.selected()?.model;
		if (!model) return;
		const step = this.serviceTierStep();
		if (step) this.callbacks.onServiceTierChange?.(model, step.tier);
		else this.#selectionError = `${model.provider}/${model.id} has no fast service tier`;
	}

	/** `F` on a role row: its `modelRoleFast` preference in the selected scope, none → fast → standard → none. */
	#cycleRoleFast(role: string): void {
		if (!this.canSetRoleFast(role)) return;
		const fast = this.roleFast(role);
		this.callbacks.onRoleFastChange?.(
			role,
			fast === undefined ? true : fast ? false : undefined,
			this.source.selectionScope,
		);
	}

	/** A fallback entry's model, explicit effort and routing; undefined for wildcards and unknown models. */
	resolveFallbackEntry(
		role: string,
		index: number,
	):
		| { item: ModelBrowserItem; thinkingLevel: ConfiguredThinkingLevel | undefined; upstream: string | undefined }
		| undefined {
		const raw = this.fallbackChains()[role]?.[index];
		if (!raw || raw.endsWith("/*")) return undefined;
		const parsed = this.#parseFallbackEntry(raw);
		if (!parsed) return undefined;
		const item = this.#findFallbackModel(parsed.provider, parsed.id);
		if (!item) return undefined;
		return { item, thinkingLevel: parsed.thinkingLevel, upstream: parsed.upstream };
	}

	/** The empty list's text in the active scope (with its indent); undefined for the default. */
	emptyStateMessage(): string | undefined {
		if (this.#configError) return `  ${this.#configError}`;
		const entry = this.activeEntry();
		if (entry.kind === "recent") return "  No recently used models yet";
		if (entry.kind !== "provider" || entry.locked) return undefined;
		if (this.browser.query.trim()) {
			return `  No matching models in ${entry.label}. Switch to All models to search every provider.`;
		}
		const state = this.registry.getProviderDiscoveryState(entry.providerId ?? "");
		if (!state) return undefined;
		const age = discoveryAge(state.fetchedAt);
		switch (state.status) {
			case "cached":
				return age
					? `  Using cached model list from ${age}. Live refresh is still pending.`
					: "  Using cached model list. Live refresh is still pending.";
			case "unavailable": {
				const http = state.error?.match(/^HTTP (\d+) from (.+)$/);
				if (http?.[1] === "404") {
					return `  Discovery endpoint ${http[2]} returned 404. Point baseUrl at the host that serves /models (usually .../v1).`;
				}
				if (state.error) return `  Discovery failed: ${state.error}`;
				return age ? `  Provider unavailable. Using cached model list from ${age}.` : "  Provider unavailable.";
			}
			case "unauthenticated":
				return "  Provider requires authentication before models can be discovered.";
			case "idle":
				return "  Provider has not been refreshed yet.";
			case "empty":
				return "  Discovery succeeded but returned 0 models. Check that /models returns { data: [{ id }] }.";
			case "ok":
				return undefined;
		}
	}

	/**
	 * Whether `providerId` is signed in with its access off: every stored login
	 * lacks the provider's `required-scope` (declined, or turned off at the host).
	 */
	accessOff(providerId: string): boolean {
		if (providerRequiredScope(providerId) === undefined) return false;
		const scopes = this.registry.authStorage.credentials
			.list(providerId)
			.flatMap(({ credential }) => (credential.type === "oauth" ? [credential.scope] : []));
		return scopes.length > 0 && scopes.every(scope => providerAccessOff(providerId, scope));
	}

	/** The signed-in provider pane's `manage-url`, where the user turns its access on or off at the host. */
	manageUrl(entry: SidebarEntry = this.activeEntry()): string | undefined {
		if (entry.kind !== "provider" || entry.locked || !entry.providerId) return undefined;
		return providerManageUrl(entry.providerId);
	}

	/** How a signed-out provider signs in. */
	lockedMessage(entry: SidebarEntry): string {
		const envVars = entry.providerId ? (providerEntry(entry.providerId)?.envVars ?? []) : [];
		const how =
			envVars.length > 0
				? `Set ${envVars.join(" or ")} in your environment, or add a key in config.`
				: "Add an API key for this provider in config.";
		return `${entry.label} has no credentials configured. ${how}`;
	}

	/** Env vars that sign a provider in. */
	envVarsOf(providerId: string | undefined): readonly string[] {
		return providerId ? (providerEntry(providerId)?.envVars ?? []) : [];
	}

	/** Catalog models of a signed-out provider (none in a --models scope). */
	lockedCatalog(entry: SidebarEntry): Model[] {
		if (this.scoped) return [];
		return this.registry.getAll("all").filter(model => model.provider === entry.providerId);
	}

	/** A strip chip's spans (`symbol` resolves glyphs: the theme's in the terminal). */
	chipSpans(chip: StripChip, symbol: (key: string) => string = glyph): TspSpan[] {
		switch (chip.action) {
			case "assign":
			case "unassign": {
				const color = this.source.getRoleInfo(chip.role ?? "").color ?? "muted";
				return chip.action === "unassign" || chip.assigned
					? [
							{ s: color, t: `${symbol("status.enabled")} ${chip.label}` },
							{ s: "dim", t: ` ${symbol("status.success")}` },
						]
					: [{ s: color, t: chip.label }];
			}
			case "thinking": {
				const level = chip.thinkingLevel === undefined ? "" : thinkingGlyph(chip.thinkingLevel, symbol);
				return level ? [{ s: "accent", t: level }, { t: ` ${chip.label}` }] : [{ t: chip.label }];
			}
			case "effort":
				return [
					{
						s: chip.on ? "accent" : "dim",
						t: `${symbol(chip.on ? "status.enabled" : "status.shadowed")} ${chip.label}`,
					},
				];
			default:
				return [{ s: "muted", t: chip.action === "fallback" ? "retry-fallback" : chip.label }];
		}
	}

	// ─── Judge routes: reads ────────────────────────────────────────────────

	/** Why a Judge role or Judge fallback row cannot judge natively; undefined for other rows. */
	judgeRowError(row: RolesRow | undefined): string | undefined {
		if (!row || !(row.kind === "role" || row.kind === "fallback") || row.role !== "judge") return undefined;
		if (row.kind === "role") {
			const assigned = this.#roles.judge;
			if (assigned) return nativeJudgeEligibilityError(assigned.model);
			return this.source.getModelRole("judge") ? nativeJudgeEligibilityError(undefined) : undefined;
		}
		const model =
			this.resolveFallbackEntry(row.role, row.chainIndex)?.item.model ??
			this.source.resolveRoleValue(row.selector, this.registry.getAll("all")).model;
		return nativeJudgeEligibilityError(model);
	}

	/** The model Ctrl+R would edit: a Judge strip's or pick's model, or the selected Judge row's. */
	nativeRouteTarget(): ModelBrowserItem | undefined {
		const strip = this.#strip;
		if (
			strip &&
			(strip.kind === "role" || strip.kind === "thinking") &&
			(strip.role === "judge" || strip.chips[strip.index]?.role === "judge")
		)
			return strip.item;
		const target = this.#assigning;
		if (target && "role" in target && target.role === "judge") return this.browser.selected();
		if (this.activeEntry().kind !== "roles" || target) return undefined;
		const row = this.#rolesRows[this.#roleIndex];
		if (row?.kind === "fallback" && row.role === "judge")
			return this.resolveFallbackEntry(row.role, row.chainIndex)?.item;
		if (row?.kind !== "role" || row.role !== "judge") return undefined;
		const model = this.#roles.judge?.model;
		return model ? itemOf(model) : undefined;
	}

	/** Where Ctrl+N's new model goes back to: a Judge role or fallback in Global; undefined elsewhere. */
	nativeJudgeCreateTarget(): NativeJudgeCreateTarget | undefined {
		if (!this.callbacks.onCreateNativeJudgeRoute || this.source.selectionScope !== "global") return undefined;
		const target = this.#assigning;
		if (target && "role" in target && target.role === "judge") return target;
		const strip = this.#strip;
		if (
			strip &&
			(strip.kind === "role" || strip.kind === "thinking") &&
			(strip.role === "judge" || strip.chips[strip.index]?.role === "judge")
		)
			return { kind: "role", role: "judge" };
		if (this.activeEntry().kind !== "roles" || target) return undefined;
		const row = this.#rolesRows[this.#roleIndex];
		if (row?.kind === "fallback" && row.role === "judge")
			return { kind: "fallback", role: "judge", index: row.chainIndex };
		if (row?.kind === "role" && row.role === "judge") return { kind: "role", role: "judge" };
		return undefined;
	}

	/** Whether Ctrl+R applies here (a Judge target and a host that saves routes). */
	canEditNativeRoute(): boolean {
		return this.callbacks.onSaveNativeRoute !== undefined && this.nativeRouteTarget() !== undefined;
	}

	/** The Judge status line, sanitized: model ids, URLs and selection errors can carry control characters. */
	judgeWarning(): string | undefined {
		const warning = this.#judgeWarningText();
		return warning === undefined ? undefined : sanitizeDisplayWarning(warning);
	}

	#judgeWarningText(): string | undefined {
		if (this.#selectionError) return this.#selectionError;
		const item = this.nativeRouteTarget();
		if (item) {
			const error = nativeJudgeEligibilityError(item.model);
			if (error) return error;
			if (this.#createdNativeJudge && modelsAreEqual(item.model, this.#createdNativeJudge)) {
				try {
					if (!this.registry.getAvailable("all").some(model => modelsAreEqual(model, item.model))) {
						return "Native Judge metadata is saved, but this provider is unavailable. Supply usable provider credentials and enable the provider before using it; blank input never enables keyless access.";
					}
				} catch {
					return "Native Judge metadata is saved, but provider availability could not be determined.";
				}
			}
			return undefined;
		}
		return this.rolesView() ? this.judgeRowError(this.#rolesRows[this.#roleIndex]) : undefined;
	}

	/** Whether the open form has a complete route to test: past the protocol step, with a host that can test. */
	canTestNativeRoute(): boolean {
		const editor = this.#nativeEditor;
		if (!editor?.api || !this.callbacks.onTestNativeRoute) return false;
		if (editor.kind === "edit") return editor.field.kind === "text";
		return !editor.metadataSaved && editor.step !== "provider" && editor.step !== "id" && editor.step !== "protocol";
	}

	/** The route test's status line: in flight, passed, or failed. */
	nativeTestStatus(): { text: string; style: "accent" | "success" | "error" } | undefined {
		const test = this.#nativeEditor?.test;
		if (!test) return undefined;
		if (!test.result) return { text: "Testing native route…", style: "accent" };
		return { text: sanitizeDisplayWarning(test.result.message), style: test.result.ok ? "success" : "error" };
	}

	// ─── Data pipeline ──────────────────────────────────────────────────────

	#bump(): void {
		this.browser.setFocused(this.#focus === "list");
		this.#version.update(v => v + 1);
	}

	#sync(): void {
		const anchorIndex = this.#entries.findIndex(entry => entry.id === this.#activeEntryId);
		const anchor = { id: this.#activeEntryId, index: anchorIndex, offset: anchorIndex - this.#sidebarScroll };
		const scope = buildSessionModelScope(
			this.source,
			this.registry,
			this.#scopedModels.map(entry => entry.model),
		);
		this.#configError = scope.error;
		this.#roles = scope.roles;
		this.#buildRolesRows();

		const { mruOrder } = scope;
		let available = scope.availableItems;
		const created = this.#createdNativeJudge;
		const assigning = this.#assigning;
		if (
			created &&
			assigning &&
			"role" in assigning &&
			assigning.role === "judge" &&
			!available.some(item => modelsAreEqual(item.model, created))
		) {
			// Keep the persisted route selectable while the user finishes this explicit assignment.
			// Its provider remains locked when no usable credentials were supplied. The scope is shared: copy it.
			available = [...available, ...buildBrowserItems([created])];
			sortModelItems(available, { roles: this.#roles, mruOrder });
		}
		if (this.#availableItems !== available) {
			this.#availableItems = available;
			void runSlicedWork(this.#warmSearch(this.#availableItems));
		}
		this.browser.setRoles(this.#roles);
		this.browser.setMruOrder(mruOrder);
		this.browser.setPerfStats(this.source.modelPerf);
		const bySelector = new Map(this.#availableItems.map(item => [item.selector, item]));
		this.#recentItems = [];
		for (const key of mruOrder) {
			const item = bySelector.get(key);
			if (item) this.#recentItems.push(item);
			if (this.#recentItems.length >= RECENT_LIMIT) break;
		}
		this.#recentSelectors = new Set(this.#recentItems.map(item => item.selector));
		this.#buildSidebar(scope.catalogModels, scope.availableItems);
		// A background rebuild keeps the focused entry's screen row (or its nearest survivor's).
		if (anchor.index >= 0) {
			const survivor = this.#entries.findIndex(entry => entry.id === anchor.id);
			if (survivor >= 0) this.#sidebarScroll = Math.max(0, survivor - anchor.offset);
			else {
				const replacement = this.#nearestNavigableEntry(anchor.index);
				if (replacement) {
					this.#activeEntryId = replacement.id;
					this.#sidebarScroll = Math.max(0, this.#entries.indexOf(replacement) - anchor.offset);
				}
			}
		}
		this.#applyScope();
		this.#bump();
	}

	#buildSidebar(allModels: ReadonlyArray<Model>, availableItems: ReadonlyArray<ModelBrowserItem>): void {
		let disabled: ReadonlySet<string>;
		try {
			disabled = new Set(this.source.disabledProviders);
		} catch {
			disabled = new Set();
		}
		const available = new Map<string, number>();
		for (const item of availableItems) available.set(item.provider, (available.get(item.provider) ?? 0) + 1);
		const catalog = new Map<string, number>();
		for (const model of allModels) catalog.set(model.provider, (catalog.get(model.provider) ?? 0) + 1);

		const unlocked = new Set<string>(available.keys());
		const locked = new Set<string>();
		if (!this.scoped) {
			for (const provider of catalog.keys())
				if (!unlocked.has(provider) && !disabled.has(provider)) locked.add(provider);
			for (const provider of this.registry.getDiscoverableProviders()) {
				if (unlocked.has(provider) || disabled.has(provider)) continue;
				// Keyless discoverable endpoints surface so discovery can fill them; catalog providers without auth stay locked.
				const authenticated = this.registry.authStorage.keys.source(provider) !== undefined;
				if (!authenticated && locked.has(provider)) continue;
				if (!authenticated) {
					// Implicit local endpoints stay hidden until discovery reaches a server.
					const discovery = this.registry.getProviderDiscoveryState(provider);
					if (discovery?.optional && (discovery.status === "idle" || discovery.status === "unavailable")) continue;
				}
				locked.delete(provider);
				unlocked.add(provider);
			}
		}
		const oauth = new Set(getOAuthProviders().map(provider => provider.id));
		const providerEntryOf = (providerId: string, isLocked: boolean): SidebarEntry => ({
			id: `provider:${providerId}`,
			kind: "provider",
			label: `${providerDisplayName(providerId)}${!isLocked && this.accessOff(providerId) ? " (off)" : ""}`,
			providerId,
			locked: isLocked,
			...(isLocked ? {} : { annotation: String(available.get(providerId) ?? 0) }),
			oauth: oauth.has(providerId),
			catalogCount: catalog.get(providerId) ?? 0,
		});
		const visibleRoles = this.visibleRoleIds();
		let assigned = 0;
		for (const role of visibleRoles) {
			const assignment = this.#roles[role];
			if (assignment && !assignment.autoSelected) assigned++;
		}
		const policy = this.source.modelPolicy;
		// Roles leads, so downward hops head into model scopes.
		this.#fixedEntries = [
			{ id: "roles", kind: "roles", label: "Roles", annotation: `${assigned}/${visibleRoles.length}` },
			{ id: "all", kind: "all", label: "All models", annotation: String(availableItems.length) },
			// Task models: the operator's model policy, when the host reads one.
			...(policy
				? [{ id: "policy", kind: "policy" as const, label: "Task models", annotation: String(policy.models.size) }]
				: []),
		];
		this.#unlockedProviders = [...unlocked].sort((a, b) => a.localeCompare(b)).map(id => providerEntryOf(id, false));
		this.#lockedProviders = [...locked].sort((a, b) => a.localeCompare(b)).map(id => providerEntryOf(id, true));
		this.#composeEntries();
	}

	/** Assemble the sidebar; while searching, providers with matches float up (each group alphabetical). */
	#composeEntries(): void {
		const counts = this.#searchCounts;
		let providers = this.#unlockedProviders;
		if (counts) {
			providers = [...providers].sort((a, b) => {
				const aMatched = (counts.get(a.providerId ?? "") ?? 0) > 0;
				const bMatched = (counts.get(b.providerId ?? "") ?? 0) > 0;
				if (aMatched !== bMatched) return aMatched ? -1 : 1;
				return a.label.localeCompare(b.label);
			});
		}
		const entries: SidebarEntry[] = [...this.#fixedEntries];
		if (providers.length > 0) entries.push({ id: "sep:providers", kind: "separator", label: "" }, ...providers);
		if (this.#lockedProviders.length > 0)
			entries.push({ id: "sep:locked", kind: "separator", label: "" }, ...this.#lockedProviders);
		this.#entries = entries;
		if (!entries.some(entry => entry.id === this.#activeEntryId)) {
			this.#activeEntryId = "all";
			this.#followSidebar();
		}
	}

	#nearestNavigableEntry(preferred: number): SidebarEntry | undefined {
		const entries = this.#entries;
		if (entries.length === 0) return undefined;
		const start = Math.max(0, Math.min(preferred, entries.length - 1));
		for (let radius = 0; radius < entries.length; radius++) {
			for (const index of radius === 0 ? [start] : [start + radius, start - radius]) {
				const entry = entries[index];
				if (entry && !this.#isHopSkipped(entry)) return entry;
			}
		}
		return undefined;
	}

	/** Scroll the sidebar just enough to show the active entry. */
	#followSidebar(): void {
		const index = Math.max(
			0,
			this.#entries.findIndex(entry => entry.id === this.#activeEntryId),
		);
		const rows = this.contentRows();
		if (index < this.#sidebarScroll) this.#sidebarScroll = index;
		else if (index >= this.#sidebarScroll + rows) this.#sidebarScroll = index - rows + 1;
		this.#sidebarScroll = this.sidebarScroll();
	}

	#setActiveEntry(id: string): void {
		if (!this.#entries.some(entry => entry.id === id)) return;
		this.#activeEntryId = id;
		this.#committed = null;
		this.#followSidebar();
		this.#applyScope();
		const entry = this.activeEntry();
		// Hops never steal arrow focus; diving into rows is explicit.
		this.#focus = "scope";
		if (entry.kind === "provider" && !entry.locked) this.#scheduleProviderRefresh(entry.providerId ?? "");
		this.#cancelScheduledRefreshesExcept(entry.kind === "provider" ? entry.providerId : undefined);
	}

	#applyScope(): void {
		const entry = this.activeEntry();
		switch (entry.kind) {
			case "recent":
				this.browser.setShowProvider(true);
				this.#setCandidateItems(this.#recentItems);
				break;
			case "provider":
				if (entry.locked) {
					this.#setCandidateItems([]);
					break;
				}
				this.browser.setShowProvider(false);
				this.#setCandidateItems(this.#availableItems.filter(item => item.provider === entry.providerId));
				break;
			case "roles":
			case "policy":
				if (this.#assigning === null) this.#showRows(entry.kind);
				this.#roleIndex = Math.min(this.#roleIndex, Math.max(0, this.#rolesRows.length - 1));
				break;
			default:
				this.browser.setShowProvider(true);
				this.#setCandidateItems(this.#availableItems);
				break;
		}
	}

	/**
	 * The scope's rows; while assigning a role (or a role's fallback) only models the role accepts. Judge
	 * fallbacks get the same filter: image, speech, search and other runners can never answer a judgment, while
	 * chat rows stay for Ctrl+R. Model-keyed chains (`provider/model-id`, `provider/*`) and brand-new chain
	 * keys have no single role predicate. They are consumed by chat-section roles (including `tiny`/`memory`,
	 * whose `accepts` is `acceptsTinyOrChat`), so a model is eligible when any chat-section role accepts
	 * it — not only `default`. Kind-section models (image, judge, …) stay out. Regression: #20897.
	 */
	#setCandidateItems(items: ReadonlyArray<ModelBrowserItem>): void {
		const assigning = this.#assigning;
		const role =
			assigning?.kind === "role" || (assigning?.kind === "fallback" && !assigning.role.includes("/"))
				? assigning.role
				: undefined;
		const chatFallback = assigning?.kind === "fallback" || assigning?.kind === "fallbackKey";
		this.#candidateItems =
			role !== undefined
				? items.filter(item => this.source.getRoleInfo(role).accepts(item.model))
				: chatFallback
					? items.filter(item => this.#acceptedByChatSectionRole(item.model))
					: [...items];
		this.#applyModelKind();
	}

	/** True when any chat-section role accepts `model` (chat or tiny kinds today). */
	#acceptedByChatSectionRole(model: Model): boolean {
		return CHAT_MODEL_ROLE_IDS.some(role => this.source.getRoleInfo(role).accepts(model));
	}

	#applyModelKind(): void {
		const kind = this.#modelKindTab;
		this.#listedItems =
			kind === "all"
				? [...this.#candidateItems]
				: this.#candidateItems.filter(item => modelKind(item.model) === kind);
		this.browser.setItems(this.#listedItems);
	}

	/** The Roles rows: each visible role with its chain entries, then model-keyed chains (none in Project). */
	#buildRolesRows(): void {
		if (this.#rowsKind === "policy") {
			this.#rolesRows = this.#buildPolicyRows();
			return;
		}
		const rows: RolesRow[] = [];
		const chains = this.fallbackChains();
		const appendRoles = (roles: ReadonlyArray<string>): void => {
			for (const role of roles) {
				rows.push({ kind: "role", role });
				const chain = chains[role] ?? [];
				for (let i = 0; i < chain.length; i++) rows.push(this.#fallbackRow(role, i, chain[i]!));
			}
		};
		const visible = this.visibleRoleIds();
		if (this.#roleTab === "all") {
			const chat = visible.filter(role => this.source.getRoleInfo(role).section === "chat");
			const kinds = visible.filter(role => this.source.getRoleInfo(role).section === "kind");
			appendRoles(chat);
			if (chat.length > 0 && kinds.length > 0) rows.push({ kind: "separator" });
			appendRoles(kinds);
		} else appendRoles(visible.filter(role => this.source.getRoleInfo(role).section === this.#roleTab));
		rows.push({ kind: "newRole" });
		// Retry fallbacks and the cycle are Global or Session settings.
		if (this.source.selectionScope === "project") {
			this.#rolesRows = rows;
			return;
		}
		rows.push({ kind: "separator" });
		for (const key of Object.keys(chains)
			.filter(key => key.includes("/"))
			.sort()) {
			const chain = chains[key] ?? [];
			rows.push({ kind: "chainKey", role: key });
			for (let i = 0; i < chain.length; i++) rows.push(this.#fallbackRow(key, i, chain[i]!));
		}
		rows.push({ kind: "newFallback" });
		this.#rolesRows = rows;
	}

	/** A chain entry's row: its model and explicit effort apart, an unparsable entry shown as written. */
	#fallbackRow(role: string, chainIndex: number, selector: string): RolesRow {
		const parsed = this.#parseFallbackEntry(selector);
		if (!parsed) return { kind: "fallback", role, chainIndex, selector, model: selector, thinkingLevel: undefined };
		const base = `${parsed.provider}/${parsed.id}`;
		return {
			kind: "fallback",
			role,
			chainIndex,
			selector,
			model: parsed.upstream ? `${base}@${parsed.upstream}` : base,
			thinkingLevel: parsed.thinkingLevel === ThinkingLevel.Inherit ? undefined : parsed.thinkingLevel,
		};
	}

	/**
	 * Task models rows: each `modelPolicy.models` grant with its model-keyed fallback chain, keyed by the
	 * model's `provider/id` on this host (no chains in Project). Grants come from the operator's layers.
	 */
	#buildPolicyRows(): RolesRow[] {
		const policy = this.source.modelPolicy;
		const grants = new Map<string, PolicyGrant>();
		const rows: RolesRow[] = [];
		if (policy?.configured) {
			const catalog = this.registry.getAll("all");
			const available = new Set(this.registry.getAvailable("all").map(model => `${model.provider}/${model.id}`));
			const chains = this.source.selectionScope === "project" ? {} : this.fallbackChains();
			const task = this.#roles.task;
			const taskId =
				task && !task.autoSelected
					? findPolicyModel(policy, `${task.model.provider}/${task.model.id}`)?.id
					: undefined;
			for (const id of [...policy.models.keys()].sort()) {
				const model = localModel(policy, id, catalog, available);
				const route = model ? `${model.provider}/${model.id}` : id;
				const kind = policyModelKind(policy, id);
				grants.set(id, {
					id,
					efforts: policy.models.get(id) ?? [],
					model,
					available: available.has(route),
					chainOnly: isChainOnlyModel(policy, id),
					kind: kind === "chat" ? undefined : kind,
					isDefault: id === taskId,
				});
				rows.push({ kind: "grant", role: route, id });
				const chain = chains[route] ?? [];
				for (let i = 0; i < chain.length; i++) rows.push(this.#fallbackRow(route, i, chain[i]!));
			}
		}
		this.#policyGrants = grants;
		return rows;
	}

	/** Point the rows at `kind`'s view, parking the other view's cursor and scroll until it shows again. */
	#showRows(kind: "roles" | "policy"): void {
		if (kind === this.#rowsKind) return;
		const parked = this.#parkedRows;
		this.#parkedRows = { index: this.#roleIndex, scroll: this.#roleScrollStart };
		this.#rowsKind = kind;
		this.#roleIndex = parked.index;
		this.#roleScrollStart = parked.scroll;
		this.#roleHover = null;
		this.#buildRolesRows();
	}

	/** Re-read everything after settings changed outside the hub. */
	refreshAfterExternalMutation(): void {
		// A preset switch or clear changes the layers on offer (Session alone on a preset).
		const scopes = this.selectionScopes();
		if (!scopes.includes(this.source.selectionScope)) this.source.setScope(scopes[0]!);
		this.#sync();
	}

	*#warmSearch(items: readonly ModelBrowserItem[]): SlicedWork {
		yield END_SLICE; // Let the picker paint before indexing any rows.
		for (const item of items) {
			if (this.#disposed || items !== this.#availableItems) return;
			this.#searchIndex.warm(item);
			yield;
		}
	}

	/** Match counts per provider for the live query; a provider scope without matches falls back to All. */
	#onQueryChanged(query: string): void {
		if (!query.trim()) {
			this.#searchCounts = null;
			this.#composeEntries();
			this.#bump();
			return;
		}
		const prepared = this.#searchIndex.prepare(query);
		let total = 0;
		const counts = new Map<string, number>();
		let recent = 0;
		for (const item of this.#availableItems) {
			if (!this.#searchIndex.match(item, prepared).matches) continue;
			total++;
			counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
			if (this.#recentSelectors.has(item.selector)) recent++;
		}
		this.#recentSearchCount = recent;
		this.#searchTotal = total;
		this.#searchCounts = counts;
		this.#composeEntries();
		const entry = this.activeEntry();
		if (
			this.#assigning === null &&
			entry.kind === "provider" &&
			(entry.locked || (counts.get(entry.providerId ?? "") ?? 0) === 0)
		)
			this.#setActiveEntry("all");
		this.#bump();
	}

	/** Entries the scope hop skips: separators; while searching also Roles, Task models, an empty Recent, locked and matchless providers. */
	#isHopSkipped(entry: SidebarEntry): boolean {
		if (entry.kind === "separator") return true;
		const counts = this.#searchCounts;
		if (!counts) return false;
		if (entry.kind === "roles" || entry.kind === "policy") return true;
		if (entry.kind === "recent") return this.#recentSearchCount === 0;
		if (entry.kind === "provider") return entry.locked === true || (counts.get(entry.providerId ?? "") ?? 0) === 0;
		return false;
	}

	// ─── Provider refresh ───────────────────────────────────────────────────

	#setProviderRefreshing(providerId: string, refreshing: boolean): void {
		if (refreshing) this.#refreshingProviders.add(providerId);
		else this.#refreshingProviders.delete(providerId);
	}

	#cancelScheduledRefreshesExcept(keep?: string): void {
		// Selection debounce only: an F5 queued behind an in-flight fetch still re-mints credentials.
		for (const [providerId, timer] of this.#scheduledRefreshes) {
			if (providerId === keep) continue;
			clearTimeout(timer);
			this.#scheduledRefreshes.delete(providerId);
			this.#setProviderRefreshing(providerId, false);
		}
	}

	#scheduleProviderRefresh(providerId: string, options?: { force?: boolean }): void {
		if (this.scoped || !providerId) return;
		const force = options?.force === true;
		if (force) {
			const pending = this.#scheduledRefreshes.get(providerId);
			if (pending) {
				// Selection queued a catalog-only fetch: F5 upgrades it.
				clearTimeout(pending);
				this.#scheduledRefreshes.delete(providerId);
				autoRefreshedProviders.add(providerId);
				void this.#refreshProvider(providerId, true);
				return;
			}
			if (this.#refreshingProviders.has(providerId)) {
				this.#pendingCredentialRefreshes.add(providerId);
				return;
			}
		} else if (this.#scheduledRefreshes.has(providerId) || this.#refreshingProviders.has(providerId)) return;
		// Selecting a provider re-fetches at most once per process; F5 forces.
		if (!force && autoRefreshedProviders.has(providerId)) return;
		this.#setProviderRefreshing(providerId, true);
		const timer = setTimeout(() => {
			// The once-guard is spent only when the fetch starts: hopping past cancels it.
			autoRefreshedProviders.add(providerId);
			this.#scheduledRefreshes.delete(providerId);
			void this.#refreshProvider(providerId, force);
		}, PROVIDER_REFRESH_DEBOUNCE_MS);
		this.#scheduledRefreshes.set(providerId, timer);
	}

	async #afterRegistryRefresh(providerId?: string): Promise<void> {
		if (this.#disposed) return;
		const scope = await this.callbacks.onCatalogRefreshed?.(providerId);
		if (this.#disposed) return;
		if (scope) this.#scopedModels = scope;
		this.#sync();
	}

	async #refreshProvider(providerId: string, refreshCommandCredentials = false): Promise<void> {
		try {
			// F5 / a credential change: the provider may be usable again, so its cooldowns reset.
			if (refreshCommandCredentials)
				await this.registry.refreshProvider(providerId, "online", {
					refreshCommandCredentials: true,
					resetCooldowns: true,
				});
			else await this.registry.refreshProvider(providerId, "online");
			await this.#afterRegistryRefresh(providerId);
		} catch (error) {
			this.#configError = errorMessage(error);
		} finally {
			this.#setProviderRefreshing(providerId, false);
			if (!this.#disposed && this.#pendingCredentialRefreshes.delete(providerId)) {
				this.#setProviderRefreshing(providerId, true);
				autoRefreshedProviders.add(providerId);
				void this.#refreshProvider(providerId, true);
			}
			this.#bump();
		}
	}

	// ─── Selection scope ────────────────────────────────────────────────────

	/** Switch the settings layer the hub edits (open forms, strips and picks close). */
	selectScope(scope: ModelRoleSelectionScope): void {
		batch(() => {
			this.#selectScope(scope);
			this.#bump();
		});
	}

	#selectScope(scope: ModelRoleSelectionScope): void {
		if (scope === this.source.selectionScope || !this.selectionScopes().includes(scope)) return;
		this.#nativeEditor?.test?.controller.abort();
		this.#nativeEditor = null;
		this.#createdNativeJudge = undefined;
		this.#selectionError = undefined;
		this.#strip = null;
		this.#assigning = null;
		this.source.setScope(scope);
		this.#roleIndex = 0;
		this.#roleScrollStart = 0;
		this.#parkedRows = { index: 0, scroll: 0 };
		this.#sync();
	}

	/** Ctrl+S: the next layer, wrapping. */
	#cycleScope(): void {
		const scopes = this.selectionScopes();
		this.#selectScope(scopes[(scopes.indexOf(this.source.selectionScope) + 1) % scopes.length] ?? "global");
	}

	// ─── Assignment ─────────────────────────────────────────────────────────

	#activateItem(item: ModelBrowserItem): void {
		batch(() => {
			const target = this.#assigning;
			if (target?.kind === "grant") this.#grantModel(item.model, id => this.#landOnGrant(id));
			else if (target?.kind === "fallbackKey") {
				this.#assigning = null;
				this.#openFallbackKeyStrip(item);
			} else if (target) {
				// A refused Judge pick keeps the picker open with its reason.
				if (this.#allowJudgeModel(item.model, target.role)) {
					if (target.kind === "role") {
						this.#assigning = null;
						this.#assignRole(item, target.role, true);
					} else this.#commitFallback(item, target);
				}
			} else this.#openRoleStrip(item);
			this.#bump();
		});
	}

	/** Judge takes native judgment routes only: anything else records why and is refused. */
	#allowJudgeModel(model: Model, role: string | undefined): boolean {
		if (role !== "judge") return true;
		const error = nativeJudgeEligibilityError(model);
		if (!error) return true;
		this.#selectionError = error;
		this.#selectedSelector = this.browser.selected()?.selector;
		return false;
	}

	/**
	 * Run `onSuccess` once a host write lands (a promise shows "Applying model…" meanwhile); `false` means
	 * refused, and a refusal or rejection runs `onFailure`.
	 */
	#finishAssignment(
		result: void | boolean | Promise<void | boolean>,
		onSuccess: () => void,
		onFailure?: (error?: unknown) => void,
	): void {
		if (!(result instanceof Promise)) {
			if (result !== false) onSuccess();
			else onFailure?.();
			this.#bump();
			return;
		}
		this.#assignmentPending = true;
		this.#bump();
		void result.then(
			applied => {
				this.#assignmentPending = false;
				if (this.#disposed) return;
				if (applied !== false) onSuccess();
				else onFailure?.();
				this.#bump();
			},
			error => {
				this.#assignmentPending = false;
				if (this.#disposed) return;
				onFailure?.(error);
				this.#bump();
			},
		);
	}

	/** Persist `role → item` in the selected scope (keeping a still-supported thinking level), then offer its levels. */
	#assignRole(
		item: ModelBrowserItem,
		role: string,
		returnToRows: boolean,
		scope: ModelRoleSelectionScope = this.source.selectionScope,
	): void {
		if (!this.#allowJudgeModel(item.model, role)) return;
		const current = this.#roles[role];
		let level: ConfiguredThinkingLevel =
			current && !current.autoSelected ? current.thinkingLevel : ThinkingLevel.Inherit;
		// A default effort nobody authored stays unauthored on a model whose effort controls are unknown.
		if (
			(item.model.reasoningEffortSupport === "unknown" || item.model.thinking?.unverified) &&
			role === "default" &&
			current?.explicitThinkingLevel === false &&
			this.source.defaultThinkingLevelConfigured === false
		)
			level = ThinkingLevel.Inherit;
		const supported = role === "judge" ? [] : this.thinkingOptionsFor(item.model);
		if (!supported.includes(level)) level = ThinkingLevel.Inherit;
		this.#finishAssignment(this.callbacks.onAssign(item.model, role, level, item.selector, scope), () => {
			this.#committed = { selector: item.selector, role, scope };
			this.#sync();
			if (supported.length === 0) {
				if (returnToRows) {
					this.#setActiveEntry(this.#rowsKind);
					this.#focus = "list";
				}
				return;
			}
			this.#openThinkingStrip(item, role, returnToRows, scope, level);
		});
	}

	#unassignRole(role: string): void {
		const scope = this.source.selectionScope;
		// The Session default is the live model: switch it, never clear it.
		if (role === "default" && scope === "session") return;
		const assignment = this.#roles[role];
		// An unresolved Judge selector stays clearable.
		if ((!assignment || assignment.autoSelected) && !(role === "judge" && this.source.getModelRole(role))) return;
		this.#finishAssignment(this.callbacks.onUnassign(role, scope), () => {
			this.#selectionError = undefined;
			this.#sync();
		});
	}

	/** The roles `item` can fill in the selected scope, then its fallback chains (Global and Session only). */
	#openRoleStrip(item: ModelBrowserItem): void {
		const chips: StripChip[] = [];
		const scope = this.source.selectionScope;
		for (const role of this.visibleRoleIds()) {
			const info = this.source.getRoleInfo(role);
			if (!info.accepts(item.model)) continue;
			const assignment = this.#roles[role];
			const here =
				assignment !== undefined &&
				!assignment.autoSelected &&
				assignment.model.provider === item.model.provider &&
				assignment.model.id === item.model.id;
			const switchesModel = scope === "session" && role === "default";
			chips.push({
				label: switchesModel ? "switch active model" : (info.tag ?? info.name ?? role).toLowerCase(),
				role,
				scope,
				action: here && !switchesModel ? "unassign" : "assign",
				...(here ? { assigned: true } : {}),
			});
		}
		if (scope !== "project") {
			// Fallback chains are consumed by chat-section roles, so `fallbacks:*`
			// (keyed by a model or its whole provider) is only offered when any
			// chat-section role accepts the model. A kind-section model (image,
			// judge, …) must never become a chat-section fallback or a chain key.
			// Regression: #20897.
			if (this.#acceptedByChatSectionRole(item.model)) {
				chips.push(
					{ label: `fallbacks:${item.model.id}`, action: "fallbackModel" },
					{ label: `fallbacks:${item.model.provider}/*`, action: "fallbackProvider" },
				);
			}
			// `retry-fallback` appends to the default chain: only models `default` accepts.
			if (this.source.getRoleInfo("default").accepts(item.model))
				chips.push({ label: "fallback", action: "fallback" });
		}
		this.#strip = { kind: "role", item, chips, index: 0, returnToRows: false };
	}

	#openThinkingStrip(
		item: ModelBrowserItem,
		role: string,
		returnToRows: boolean,
		scope: ModelRoleSelectionScope = this.source.selectionScope,
		committed?: ConfiguredThinkingLevel,
	): void {
		const options = this.thinkingOptionsFor(item.model);
		const current = committed ?? this.#roles[role]?.thinkingLevel ?? ThinkingLevel.Inherit;
		const at = options.indexOf(current);
		this.#strip = {
			kind: "thinking",
			item,
			role,
			scope,
			chips: thinkingChips(options, item.model),
			index: at >= 0 ? at : 0,
			returnToRows,
			initialThinkingLevel: current,
		};
	}

	/** Registry lookup (case-insensitive, alias-aware; signed-out providers too) of a fallback entry's model. */
	#findFallbackModel(provider: string, id: string): ModelBrowserItem | undefined {
		const model = this.registry.find(provider, id);
		return model ? itemOf(model) : undefined;
	}

	/** A chain entry's model, effort and `@upstream` routing (an exact literal id wins over routing). */
	#parseFallbackEntry(raw: string): RoutedModelString | undefined {
		return parseRoutedModelString(raw, {
			...MAX_THINKING_SUFFIX_OPTIONS,
			isLiteralModelId: (provider, id) => this.#findFallbackModel(provider, id) !== undefined,
		});
	}

	/** `t` on a chain entry: inherit, off and the model's efforts (wildcards always inherit; Judge has none). */
	#openFallbackThinkingStrip(row: { role: string; chainIndex: number }): void {
		if (row.role === "judge") return;
		const resolved = this.resolveFallbackEntry(row.role, row.chainIndex);
		if (!resolved) return;
		const options: ConfiguredThinkingLevel[] = [
			ThinkingLevel.Inherit,
			...(canTurnThinkingOff(resolved.item.model) ? [ThinkingLevel.Off] : []),
			...getSelectableEfforts(resolved.item.model),
		];
		const current =
			resolved.thinkingLevel === undefined || resolved.thinkingLevel === AUTO_THINKING
				? ThinkingLevel.Inherit
				: resolved.thinkingLevel;
		this.#strip = {
			kind: "thinking",
			item: resolved.item,
			role: row.role,
			fallbackIndex: row.chainIndex,
			chips: thinkingChips(options, resolved.item.model),
			index: Math.max(0, options.indexOf(current)),
			returnToRows: true,
		};
	}

	/** Persist a chain entry's effort (inherit stored bare), in the registry's spelling with its routing. */
	#setFallbackThinking(role: string, index: number, level: ConfiguredThinkingLevel): void {
		const chain = [...(this.fallbackChains()[role] ?? [])];
		if (index >= chain.length) return;
		const resolved = this.resolveFallbackEntry(role, index);
		if (!resolved) return;
		const base = `${resolved.item.provider}/${resolved.item.id}`;
		const next = formatModelSelectorValue(resolved.upstream ? `${base}@${resolved.upstream}` : base, level);
		chain[index] = next;
		for (let i = chain.length - 1; i >= 0; i--) if (i !== index && chain[i] === next) chain.splice(i, 1);
		this.#setFallbackChain(role, chain, () => {
			const at = this.#rolesRows.findIndex(
				row => row.kind === "fallback" && row.role === role && row.selector === next,
			);
			if (at >= 0) this.#roleIndex = at;
		});
	}

	#closeStrip(): void {
		const strip = this.#strip;
		this.#strip = null;
		if (strip?.kind === "thinking" && strip.returnToRows) {
			this.#setActiveEntry(this.#rowsKind);
			this.#focus = "list";
		}
	}

	/** Apply the selected strip chip. */
	activateStripChip(): void {
		const strip = this.#strip;
		if (!strip || strip.kind === "name") return;
		if (strip.kind === "efforts") {
			// An effort chip toggles; Enter (`stripApply`) saves the list.
			this.#toggleEffort(strip, strip.index);
			this.#bump();
			return;
		}
		const chip = strip.chips[strip.index];
		if (!chip) return;
		switch (chip.action) {
			case "assign":
				if (chip.role && this.#allowJudgeModel(strip.item.model, chip.role)) {
					this.#strip = null;
					this.#assignRole(strip.item, chip.role, false, chip.scope);
				}
				break;
			case "unassign": {
				const committed = this.#committed;
				// A repeat Enter on the row just committed is not a toggle back.
				const repeat =
					committed !== null &&
					committed.selector === strip.item.selector &&
					committed.role === chip.role &&
					committed.scope === chip.scope;
				if (chip.role && !repeat)
					this.#finishAssignment(
						this.callbacks.onUnassign(chip.role, chip.scope ?? this.source.selectionScope),
						() => this.#sync(),
					);
				this.#closeStrip();
				break;
			}
			case "fallback": {
				const chain = [...(this.fallbackChains().default ?? [])];
				if (!chain.includes(strip.item.selector))
					this.#setFallbackChain("default", [...chain, strip.item.selector]);
				this.#closeStrip();
				break;
			}
			case "fallbackModel":
			case "fallbackProvider":
				this.#closeStrip();
				// A chain keyed from a model row lands on Roles, which lists every model-keyed chain.
				this.#showRows("roles");
				this.#startAssignFallback(
					chip.action === "fallbackModel" ? strip.item.selector : `${strip.item.model.provider}/*`,
					null,
				);
				break;
			case "thinking": {
				if (strip.role && chip.thinkingLevel !== undefined && strip.fallbackIndex !== undefined) {
					this.#setFallbackThinking(strip.role, strip.fallbackIndex, chip.thinkingLevel);
					this.#strip = null;
					break;
				}
				// The preselected level is confirmation; only a changed level writes.
				if (strip.role && chip.thinkingLevel !== undefined && chip.thinkingLevel !== strip.initialThinkingLevel) {
					const result = this.callbacks.onAssign(
						strip.item.model,
						strip.role,
						chip.thinkingLevel,
						strip.item.selector,
						strip.scope ?? this.source.selectionScope,
					);
					this.#closeStrip();
					this.#finishAssignment(result, () => this.#sync());
				} else this.#closeStrip();
				break;
			}
		}
		this.#bump();
	}

	/** Browse the whole catalog to assign `role` (its model preselected). */
	#startAssign(role: string): void {
		this.#assigning = { kind: "role", role };
		this.#selectionError = undefined;
		// Judge candidates span kinds (chat rows stay reachable for Ctrl+R).
		if (role === "judge") this.#modelKindTab = "all";
		this.#startBrowsing();
		const current = this.#roles[role];
		if (current) this.browser.selectSelector(`${current.model.provider}/${current.model.id}`);
	}

	/** Browse to fill a chain slot: `index` replaces an entry, `null` appends. */
	#startAssignFallback(role: string, index: number | null): void {
		this.#assigning = { kind: "fallback", role, index };
		this.#selectionError = undefined;
		if (role === "judge") this.#modelKindTab = "all";
		this.#startBrowsing();
		if (index === null) return;
		const selector = this.fallbackChains()[role]?.[index];
		if (selector) {
			// The list offers bare models: preselect by the entry's base, without its effort or routing.
			const parsed = this.#parseFallbackEntry(selector);
			this.browser.selectSelector(parsed ? `${parsed.provider}/${parsed.id}` : selector);
		}
	}

	#startBrowsing(): void {
		this.#focus = "list";
		this.browser.setShowProvider(true);
		this.#setCandidateItems(this.#availableItems);
		// A Kind tab the target accepts nothing from (Chat while picking Live voice) would list nothing.
		if (this.#listedItems.length === 0 && this.#candidateItems.length > 0) {
			this.#modelKindTab = "all";
			this.#applyModelKind();
		}
		this.browser.setQuery("");
	}

	/** Second step of "+ New fallback…": key the chain by the model or its whole provider. */
	#openFallbackKeyStrip(item: ModelBrowserItem): void {
		this.#strip = {
			kind: "role",
			item,
			chips: [
				{ label: `for ${item.selector}`, action: "fallbackModel" },
				{ label: `for ${item.model.provider}/*`, action: "fallbackProvider" },
			],
			index: 0,
			returnToRows: false,
		};
	}

	/**
	 * Write the picked model into the chain slot (deduped; stored bare = inherit) and, once saved, land on its
	 * Roles row. A model with an adjustable effort ladder then opens that row's thinking strip with Inherit
	 * preselected, so the effort is chosen in the same flow; `t` still edits it later. A refused write keeps
	 * the picker open.
	 */
	#commitFallback(item: ModelBrowserItem, target: { role: string; index: number | null }): void {
		if (!this.#allowJudgeModel(item.model, target.role)) return;
		const chain = [...(this.fallbackChains()[target.role] ?? [])];
		const selector = item.selector;
		if (target.index !== null && target.index < chain.length) {
			chain[target.index] = selector;
			for (let i = chain.length - 1; i >= 0; i--)
				if (i !== target.index && chain[i] === selector) chain.splice(i, 1);
		} else if (!chain.includes(selector)) chain.push(selector);
		this.#setFallbackChain(target.role, chain, () => {
			this.#assigning = null;
			this.browser.setQuery("");
			this.#setActiveEntry(this.#rowsKind);
			this.#focus = "list";
			const at = this.#rolesRows.findIndex(
				row => row.kind === "fallback" && row.role === target.role && row.selector === selector,
			);
			if (at >= 0) this.#roleIndex = at;
			const row = at >= 0 ? this.#rolesRows[at] : undefined;
			if (target.role !== "judge" && row?.kind === "fallback" && getSelectableEfforts(item.model).length > 0)
				this.#openFallbackThinkingStrip(row);
		});
	}

	/** Persist `role`'s chain in the selected scope; a refusal keeps the previous chain and shows why. */
	#setFallbackChain(role: string, chain: string[], onSuccess?: () => void): void {
		const failed = (error?: unknown): void => {
			this.#selectionError =
				error instanceof Error ? error.message : "Fallback chain was not saved; the previous chain is unchanged.";
		};
		try {
			const result = this.callbacks.onFallbackChainChange?.(role, chain, this.source.selectionScope);
			this.#finishAssignment(
				result,
				() => {
					this.#selectionError = undefined;
					this.#sync();
					onSuccess?.();
				},
				failed,
			);
		} catch (error) {
			failed(error);
		}
	}

	#cancelAssign(): void {
		this.#selectionError = undefined;
		this.#assigning = null;
		this.browser.setQuery("");
		this.#setActiveEntry(this.#rowsKind);
		this.#focus = "list";
	}

	// ─── Model policy ───────────────────────────────────────────────────────

	/** Run a Global policy write and re-read; a refusal or throw keeps the policy and shows why. */
	#writePolicy(write: () => void | boolean | undefined, onSuccess?: () => void): void {
		let result: void | boolean | undefined;
		try {
			result = write();
		} catch (error) {
			this.#selectionError = errorMessage(error);
			return;
		}
		if (result === false) {
			this.#selectionError = "modelPolicy was not saved; the policy is unchanged.";
			return;
		}
		this.#selectionError = undefined;
		this.#sync();
		onSuccess?.();
	}

	/** `G` on a model row: grant the selected model to the task-model policy (see {@link #grantModel}). */
	#grantSelected(): void {
		const selected = this.browser.selected();
		if (!selected) return;
		this.#selectedSelector = selected.selector;
		this.#grantModel(selected.model);
	}

	/** `n` in Task models: pick a model from the whole catalog to grant (see {@link #grantModel}). */
	#startAddGrant(): void {
		if (!this.canEditPolicy()) return;
		this.#assigning = { kind: "grant" };
		this.#selectionError = undefined;
		this.#startBrowsing();
	}

	/**
	 * Grant `model` every effort it supports (Global), then offer them to narrow; a model already granted
	 * reopens its efforts. `land` runs with the grant's id before its efforts open (once saved, for a new one).
	 */
	#grantModel(model: Model, land?: (id: string) => void): void {
		const policy = this.source.modelPolicy;
		if (!policy || !this.canEditPolicy()) return;
		const entry = this.policyEntryOf(model);
		if (entry) {
			land?.(entry.id);
			this.#openEffortsStrip(entry.id, model, true);
			return;
		}
		const id = canonicalModelId(`${model.provider}/${model.id}`, policy.routes);
		this.#writePolicy(
			() => this.callbacks.onPolicyGrantChange?.(id, this.policyEffortsFor(model)),
			() => {
				land?.(id);
				this.#openEffortsStrip(id, model, false);
			},
		);
	}

	/** Back from the add picker on Task models, on grant `id`'s row. */
	#landOnGrant(id: string): void {
		this.#assigning = null;
		this.browser.setQuery("");
		this.#setActiveEntry(this.#rowsKind);
		this.#focus = "list";
		const at = this.#rolesRows.findIndex(row => row.kind === "grant" && row.id === id);
		if (at >= 0) this.#roleIndex = at;
	}

	/**
	 * The efforts strip of grant `id`: a chip per effort `model` can list (and any the grant still lists),
	 * on where the grant allows it. A model without efforts has nothing to narrow; `explain` says so.
	 */
	#openEffortsStrip(id: string, model: Model | undefined, explain: boolean): void {
		const granted = this.source.modelPolicy?.models.get(id) ?? [];
		const offered = new Set([...this.policyEffortsFor(model), ...granted]);
		const efforts = MODEL_POLICY_EFFORTS.filter(effort => offered.has(effort));
		if (efforts.length === 0) {
			if (explain) this.#selectionError = `${id} has no effort levels: its grant allows the default effort only`;
			return;
		}
		this.#strip = {
			kind: "efforts",
			id,
			model,
			chips: efforts.map(effort => ({
				label: getConfiguredThinkingLevelMetadata(effort as ConfiguredThinkingLevel).label,
				action: "effort",
				thinkingLevel: effort as ConfiguredThinkingLevel,
				...(granted.includes(effort) ? { on: true } : {}),
			})),
			index: 0,
		};
	}

	/** Toggle the efforts strip's chip at `index`, focusing it. */
	#toggleEffort(strip: Extract<StripState, { kind: "efforts" }>, index: number): void {
		const chip = strip.chips[index];
		if (!chip) return;
		strip.index = index;
		strip.chips[index] = { ...chip, on: !chip.on };
	}

	/** Enter on the efforts strip: the chips that are on become the grant's whole list (none: the default effort only). */
	#saveEfforts(strip: Extract<StripState, { kind: "efforts" }>): void {
		this.#strip = null;
		const efforts = strip.chips.flatMap(chip => (chip.on && chip.thinkingLevel ? [chip.thinkingLevel] : []));
		const current = this.source.modelPolicy?.models.get(strip.id);
		// The list as granted is confirmation; only a changed list writes.
		if (current?.length === efforts.length && current.every((effort, i) => effort === efforts[i])) return;
		this.#writePolicy(() => this.callbacks.onPolicyGrantChange?.(strip.id, efforts));
	}

	/** Enter on a Task models row: assign it to the `task` role in the selected scope, keeping an effort it takes. */
	#markTaskDefault(id: string): void {
		const model = this.#policyGrants.get(id)?.model;
		if (!model) this.#selectionError = `${id} is not in this host's model catalog`;
		else if (!this.source.getRoleInfo("task").accepts(model)) this.#selectionError = `${id} cannot run the task role`;
		else this.#assignRole(itemOf(model), "task", false);
	}

	/** `x` on a Task models row: revoke the grant (Global); its model-keyed fallback chain is separate config and stays. */
	#revokeGrant(id: string): void {
		if (!this.canEditPolicy()) return;
		this.#writePolicy(
			() => this.callbacks.onPolicyGrantChange?.(id, undefined),
			() => {
				this.#roleIndex = Math.min(this.#roleIndex, Math.max(0, this.#rolesRows.length - 1));
			},
		);
	}

	/** `o` on a Task models row: flip its `modelPolicy.chainOnly` membership (Global). */
	#toggleChainOnly(id: string): void {
		const grant = this.#policyGrants.get(id);
		const change = this.callbacks.onPolicyChainOnlyChange;
		if (grant && change) this.#writePolicy(() => change(id, !grant.chainOnly));
	}

	/** Persist the ctrl+p cycle in the selected scope (Project has none). */
	#setCycleOrder(order: string[]): void {
		const scope = this.source.selectionScope;
		if (scope === "project") return;
		this.callbacks.onCycleOrderChange?.(order, scope);
		this.#sync();
	}

	#submitNameStrip(): void {
		const strip = this.#strip;
		if (strip?.kind !== "name") return;
		if (strip.purpose === "compaction") {
			const value = strip.field.text;
			const result = this.callbacks.onCompactionPointChange?.(strip.model, value, compactionConfirmPending(strip));
			if (result?.kind === "error") {
				strip.error = result.message;
				strip.confirm = undefined;
				return;
			}
			if (result?.kind === "confirm") {
				strip.error = undefined;
				strip.confirm = { value, message: result.message };
				return;
			}
			this.#strip = null;
			this.#sync();
			return;
		}
		const name = strip.field.text.trim();
		const error = nameError(name, strip.purpose === "role" ? this.visibleRoleIds() : []);
		if (error) {
			strip.error = error;
			return;
		}
		if (strip.purpose === "preset") {
			this.#strip = null;
			this.callbacks.onSavePreset?.(name);
			this.#sync();
			return;
		}
		this.#strip = null;
		this.#startAssign(name);
	}

	/** Apply the previous/next saved preset (wrapping). */
	#switchPreset(delta: -1 | 1): void {
		const onSwitchPreset = this.callbacks.onSwitchPreset;
		const { names, active } = this.presets();
		if (!onSwitchPreset || names.length === 0) return;
		// Step from the last preset tried while nothing changed since (a refused switch writes nothing), else the active one.
		const cursor = this.#presetCursor;
		const base = cursor && (active === undefined || cursor.revision === this.source.revision) ? cursor.name : active;
		const current = base === undefined ? -1 : names.indexOf(base);
		const next = current < 0 ? (delta > 0 ? 0 : names.length - 1) : (current + delta + names.length) % names.length;
		const name = names[next];
		if (name === undefined) return;
		const settle = (): void => {
			this.#presetCursor = { name, revision: this.source.revision };
			this.#sync();
		};
		if (name === active) {
			settle();
			return;
		}
		this.#finishAssignment(onSwitchPreset(name), settle);
	}

	// ─── Native Judge routes ────────────────────────────────────────────────

	/** Ctrl+R: declare the Judge target's native protocol, then its endpoint root (Global metadata only). */
	openNativeRoute(): void {
		const item = this.nativeRouteTarget();
		if (!item || !this.callbacks.onSaveNativeRoute) return;
		if (this.source.selectionScope !== "global") {
			this.#selectionError =
				"Native routes are Global provider metadata, not Session or Project settings. Switch to Global with Ctrl+S, then Ctrl+R.";
			this.#selectedSelector = this.browser.selected()?.selector;
			return;
		}
		this.#nativeEditor = {
			kind: "edit",
			item,
			field: protocolField(
				`Native protocol · ${sanitizeDisplayWarning(item.selector)}`,
				`Current API: ${item.model.api}. Declare the real native protocol explicitly. Credentials remain provider-owned; this changes the exact model's Global metadata, not its assignments.`,
				preselectedJudgmentApi(item.provider, item.model),
			),
		};
		this.#selectionError = undefined;
	}

	/** Ctrl+N: declare a new native Judge model; assigning it stays a separate explicit pick. */
	openNativeJudgeCreate(): void {
		const target = this.nativeJudgeCreateTarget();
		if (!target) return;
		this.#nativeEditor = {
			kind: "create",
			target,
			draft: {},
			step: "provider",
			field: textField(
				"Provider namespace",
				"Use an existing provider namespace or a new canonical lowercase ID: letters, digits, single hyphens or underscores, starting with a letter. Provider credentials and defaults are shared; existing settings will not be replaced.",
				{ required: true },
			),
		};
		this.#selectionError = undefined;
	}

	/** Close the open form; a create that saved metadata but not its credential says so. */
	#closeNativeRoute(): void {
		const editor = this.#nativeEditor;
		editor?.test?.controller.abort();
		this.#nativeEditor = null;
		this.#selectionError =
			editor?.kind === "create" && (editor.saved || editor.metadataSaved)
				? "Native Judge metadata remains saved; credential storage did not complete. Role assignments and fallbacks are unchanged."
				: undefined;
		this.#selectedSelector = this.browser.selected()?.selector;
		if (editor?.kind === "create") {
			editor.token = undefined;
			editor.accountId = undefined;
			if (editor.field.kind === "text" && (editor.step === "token" || editor.step === "accountId"))
				editor.field.line = { text: "", cursor: 0 };
			if (editor.saved) this.#sync();
		}
	}

	#openNativeEndpoint(editor: NativeRouteEditEditor, api: JudgmentApi): void {
		const { model } = editor.item;
		const models = this.registry.getAll("all");
		const root = nativeJudgeRootDefault(api, model.provider, models, model);
		editor.hosts = nativeJudgeProviderHosts(model.provider, models);
		editor.api = api;
		editor.field = textField(
			`Native API base URL · ${sanitizeDisplayWarning(editor.item.selector)}`,
			`${nativeRootDescription(api, model.provider, root, editor.hosts)} Credentials remain provider-owned.`,
			// An existing native root that no longer validates is still offered, so it can be fixed in place.
			{ initial: root?.baseUrl ?? (isJudgmentApi(model.api) ? model.baseUrl : undefined), required: true },
		);
	}

	#openNativeJudgeCreateStep(editor: NativeJudgeCreateEditor, step: Exclude<NativeJudgeCreateStep, "provider">): void {
		editor.step = step;
		if (step === "protocol") {
			editor.field = protocolField(
				"Native protocol",
				"Choose the server's actual native judgment protocol. This declares metadata only; no role or fallback is assigned, and no endpoint probe is performed.",
				editor.draft.api ?? preselectedJudgmentApi(editor.draft.provider ?? ""),
			);
			return;
		}
		let label: string;
		let description: string;
		let secret = false;
		let required = false;
		let initial: string | undefined;
		switch (step) {
			case "id":
				label = "Model ID";
				description =
					"Enter the exact model ID, including any nested path such as @cf/cloudflare/clef. The provider namespace is separate; nested model IDs are preserved verbatim.";
				required = true;
				initial = editor.draft.id;
				break;
			case "baseUrl": {
				label = "Native API base URL";
				const provider = editor.draft.provider ?? "";
				const models = this.registry.getAll("all");
				const root =
					editor.draft.baseUrl === undefined
						? nativeJudgeRootDefault(
								editor.api!,
								provider,
								models,
								undefined,
								editor.draft.requestModelId ?? editor.draft.id,
							)
						: undefined;
				editor.hosts = nativeJudgeProviderHosts(provider, models);
				description = nativeRootDescription(editor.api!, provider, root, editor.hosts);
				required = true;
				initial = editor.draft.baseUrl ?? root?.baseUrl;
				break;
			}
			case "requestModelId":
				label = "Request model ID (optional)";
				description =
					"Outbound wire identity for a native proxy. Leave blank to send the exact model ID. This is independent of the picker selector and does not alter the provider namespace.";
				initial = editor.draft.requestModelId;
				break;
			case "expectedResponseModelId":
				label = "Expected response model ID (optional)";
				description =
					"Producer identity returned by the native endpoint. Leave blank to validate against the request model ID, or the selector's model ID when no wire override is supplied.";
				initial = editor.draft.expectedResponseModelId;
				break;
			case "token": {
				const keySource = editor.draft.provider && this.callbacks.nativeJudgeKeySource?.(editor.draft.provider);
				if (keySource) {
					// A stored token would be ignored: say which key requests use instead of accepting one.
					const source = sanitizeDisplayWarning(keySource);
					editor.token = undefined;
					editor.field = {
						kind: "select",
						label: "Provider API token",
						description: `Requests to ${sanitizeDisplayWarning(editor.draft.provider ?? "")} authenticate with ${source}, which takes precedence over a stored token, so no token is asked here.`,
						items: [{ value: "save", label: "Save model", description: `uses ${source}` }],
						index: 0,
					};
					return;
				}
				label = "Provider API token (optional)";
				description =
					"Masked input. Leave blank to reuse a token already stored for this provider, without clearing any accounts. A supplied token is stored in the credential store, never in model configuration. Without usable credentials the provider remains unavailable.";
				if (editor.api === "workers-ai-systemone")
					description +=
						" Workers AI requires a Cloudflare token and account ID; a supported structured Cloudflare credential may include both. A new plain token prompts for its account ID next.";
				secret = true;
				initial = editor.token;
				break;
			}
			case "accountId":
				label = "Cloudflare account ID";
				description =
					"Required with this new Cloudflare Workers AI token, even if the endpoint names a concrete account. Masked input; the account ID is stored with the token as the supported structured Cloudflare credential, not in model configuration.";
				secret = true;
				required = true;
				initial = editor.accountId;
				break;
		}
		editor.field = textField(label, description, { initial, secret, required });
	}

	/** Enter in the open form: validate this step, then continue or save. */
	submitNativeField(): void {
		const editor = this.#nativeEditor;
		if (!editor || this.#assignmentPending) return;
		if (editor.kind === "create" && editor.metadataSaved) return;
		const field = editor.field;
		if (field.kind === "text" && field.required && field.line.text.trim().length === 0) {
			field.error = "A value is required.";
			return;
		}
		try {
			if (editor.kind === "edit") this.#submitNativeEdit(editor);
			else this.#submitNativeCreate(editor);
		} catch (error) {
			field.error = errorMessage(error);
		}
	}

	#submitNativeEdit(editor: NativeRouteEditEditor): void {
		const field = editor.field;
		if (field.kind === "select") {
			const value = field.items[field.index]?.value;
			if (value !== undefined && isJudgmentApi(value as Model["api"]))
				this.#openNativeEndpoint(editor, value as JudgmentApi);
			return;
		}
		const api = editor.api;
		if (!api) return;
		const value = field.line.text;
		const invalid = nativeBaseUrlError(api, value, editor.item.model.requestModelId ?? editor.item.id);
		if (invalid) {
			field.error = invalid;
			return;
		}
		void this.#saveNativeRoute(editor, api, value.trim());
	}

	async #saveNativeRoute(editor: NativeRouteEditEditor, api: JudgmentApi, baseUrl: string): Promise<void> {
		const save = this.callbacks.onSaveNativeRoute;
		if (!save || this.#assignmentPending) return;
		this.#assignmentPending = true;
		this.#bump();
		try {
			const model = await save(editor.item.model, api, baseUrl);
			if (this.#disposed) return;
			const item = itemOf(model);
			this.#scopedModels = this.#scopedModels.map(scoped =>
				modelsAreEqual(scoped.model, model) ? { ...scoped, model } : scoped,
			);
			const strip = this.#strip;
			if (strip && (strip.kind === "role" || strip.kind === "thinking") && modelsAreEqual(strip.item.model, model))
				strip.item = item;
			editor.test?.controller.abort();
			this.#nativeEditor = null;
			this.#selectionError = undefined;
			// Keep the Kind tab; a tab the saved model left (chat → judge) follows it to its new kind.
			if (this.#modelKindTab !== "all") this.#modelKindTab = modelKind(model);
			this.#sync();
			if (this.#assigning && this.activeEntry().kind === "roles") this.#setCandidateItems(this.#availableItems);
			this.browser.selectSelector(item.selector);
			this.#focus = "list";
		} catch (error) {
			// The form stays open for a deliberate retry.
			if (this.#nativeEditor === editor) editor.field.error = errorMessage(error);
		} finally {
			this.#assignmentPending = false;
			if (!this.#disposed) this.#bump();
		}
	}

	#submitNativeCreate(editor: NativeJudgeCreateEditor): void {
		const field = editor.field;
		if (field.kind === "select") {
			if (editor.step === "protocol") {
				const value = field.items[field.index]?.value;
				if (value === undefined || !isJudgmentApi(value as Model["api"])) return;
				editor.api = editor.draft.api = value as JudgmentApi;
				this.#openNativeJudgeCreateStep(editor, "baseUrl");
			} else if (editor.step === "token") this.#runNativeJudgeCreate(editor);
			return;
		}
		const value = field.line.text;
		switch (editor.step) {
			case "provider":
				validateNativeJudgeProviderId(
					value,
					this.registry.getAll("all").map(model => model.provider),
				);
				editor.draft.provider = validateNativeJudgeProviderId(value);
				this.#openNativeJudgeCreateStep(editor, "id");
				return;
			case "id":
				editor.draft.id = value;
				this.#openNativeJudgeCreateStep(editor, "protocol");
				return;
			case "baseUrl": {
				const requestModelId = editor.draft.requestModelId ?? editor.draft.id;
				const invalid = nativeBaseUrlError(editor.api!, value, requestModelId);
				if (invalid) {
					field.error = invalid;
					return;
				}
				editor.draft.baseUrl = validateNativeJudgeEndpointRoot(editor.api!, value, requestModelId);
				this.#openNativeJudgeCreateStep(editor, "requestModelId");
				return;
			}
			case "requestModelId": {
				const invalid = nativeBaseUrlError(editor.api!, editor.draft.baseUrl!, value.trim() || editor.draft.id);
				if (invalid) {
					field.error = invalid;
					return;
				}
				editor.draft.requestModelId = value.trim() || undefined;
				this.#openNativeJudgeCreateStep(editor, "expectedResponseModelId");
				return;
			}
			case "expectedResponseModelId":
				editor.draft.expectedResponseModelId = value.trim() || undefined;
				this.#openNativeJudgeCreateStep(editor, "token");
				return;
			case "token":
				if (value.trim() && editor.api === "workers-ai-systemone" && !parseCloudflareCredential(value)) {
					field.error = "Enter a Cloudflare API token or its supported structured credential.";
					return;
				}
				editor.token = value.trim() || undefined;
				if (
					editor.token &&
					editor.api === "workers-ai-systemone" &&
					!parseCloudflareCredential(editor.token)?.accountId
				) {
					this.#openNativeJudgeCreateStep(editor, "accountId");
					return;
				}
				break;
			case "accountId":
				editor.accountId = value.trim();
				break;
			default:
				return;
		}
		this.#runNativeJudgeCreate(editor);
	}

	#runNativeJudgeCreate(editor: NativeJudgeCreateEditor): void {
		void this.#saveNativeJudgeCreate(editor).catch(error => {
			if (this.#disposed || this.#nativeEditor !== editor) return;
			editor.field.error = errorMessage(error);
			this.#bump();
		});
	}

	/**
	 * Save the declaration's metadata (once), then its credential; on success land in the Judge pick the form
	 * was opened from, the new model selected but not assigned.
	 */
	async #saveNativeJudgeCreate(editor: NativeJudgeCreateEditor): Promise<void> {
		const create = this.callbacks.onCreateNativeJudgeRoute;
		if (!create || this.#assignmentPending) return;
		if (editor.metadataSaved)
			throw new Error("Native Judge metadata is already saved. Close and reopen Models to finish configuration.");
		if (editor.token && !this.callbacks.onSaveNativeJudgeCredential)
			throw new Error("Provider credential storage is unavailable. No new metadata has been saved.");
		this.#assignmentPending = true;
		this.#bump();
		const clearSecrets = (): void => {
			editor.token = undefined;
			editor.accountId = undefined;
			if (editor.field.kind === "text") editor.field.line = { text: "", cursor: 0 };
		};
		try {
			if (!editor.saved) {
				const { provider, id, api, baseUrl, requestModelId, expectedResponseModelId } = editor.draft;
				if (!provider || !id || !api || !baseUrl) throw new Error("Complete the native Judge route fields.");
				try {
					editor.saved = await create({
						provider,
						id,
						api,
						baseUrl,
						...(requestModelId ? { requestModelId } : {}),
						...(expectedResponseModelId ? { expectedResponseModelId } : {}),
					});
				} catch (error) {
					if (
						typeof error === "object" &&
						error !== null &&
						"nativeJudgeRouteSaved" in error &&
						error.nativeJudgeRouteSaved === true
					) {
						editor.metadataSaved = true;
						clearSecrets();
						throw new Error(
							"Native Judge metadata was saved but could not be reloaded. Close and reopen Models to finish credentials or select the model; this form will not create it again.",
						);
					}
					throw error;
				}
				this.#createdNativeJudge = editor.saved;
			}
			const model = editor.saved;
			if (editor.token) {
				try {
					await this.callbacks.onSaveNativeJudgeCredential!(model, {
						token: editor.token,
						...(editor.accountId ? { accountId: editor.accountId } : {}),
					});
				} catch {
					// Credential stores may echo submitted values in their errors: never show them.
					throw new Error(
						"Native Judge metadata was saved, but credential storage did not complete. Retry to save credentials only; cancel keeps metadata without changing any assignment.",
					);
				}
			}
			if (this.#disposed) return;
			clearSecrets();
			editor.test?.controller.abort();
			this.#nativeEditor = null;
			this.#strip = null;
			this.#selectionError = undefined;
			this.#assigning = editor.target;
			// Keep the Kind tab; a tab the new model is not in follows it to its own kind.
			if (this.#modelKindTab !== "all") this.#modelKindTab = modelKind(model);
			this.#setActiveEntry("roles");
			this.browser.setShowProvider(true);
			this.browser.setQuery("");
			this.#sync();
			this.#setCandidateItems(this.#availableItems);
			this.browser.selectSelector(`${model.provider}/${model.id}`);
			this.#focus = "list";
		} finally {
			this.#assignmentPending = false;
			if (!this.#disposed) this.#bump();
		}
	}

	/**
	 * Ctrl+T: send the route the form would save (with the value typed into the current step: root, wire or
	 * expected model ID, token or account ID) to the host's test, replacing any test in flight. An invalid
	 * root stays a field error.
	 */
	#testNativeRoute(): void {
		const editor = this.#nativeEditor;
		const test = this.callbacks.onTestNativeRoute;
		const api = editor?.api;
		if (!editor || !api || !test || !this.canTestNativeRoute()) return;
		const field = editor.field;
		const typed = field.kind === "text" ? field.line.text.trim() : "";
		let request: NativeJudgeRouteTest;
		if (editor.kind === "edit") {
			if (field.kind !== "text") return;
			const { model } = editor.item;
			const error = nativeBaseUrlError(api, typed, model.requestModelId ?? editor.item.id);
			if (error) {
				field.error = error;
				return;
			}
			const baseUrl = validateNativeJudgeEndpointRoot(api, typed, model.requestModelId ?? editor.item.id);
			request = { model, route: { provider: model.provider, id: model.id, api, baseUrl } };
		} else {
			const { provider, id } = editor.draft;
			if (!provider || !id) return;
			const step = editor.step;
			const requestModelId = step === "requestModelId" ? typed || undefined : editor.draft.requestModelId;
			const expectedResponseModelId =
				step === "expectedResponseModelId" ? typed || undefined : editor.draft.expectedResponseModelId;
			const root = step === "baseUrl" ? typed : editor.draft.baseUrl;
			if (root === undefined) return;
			const error = nativeBaseUrlError(api, root, requestModelId ?? id);
			if (error) {
				if (field.kind === "text" && (step === "baseUrl" || step === "requestModelId")) field.error = error;
				return;
			}
			const baseUrl = validateNativeJudgeEndpointRoot(api, root, requestModelId ?? id);
			const token = step === "token" ? typed : editor.token;
			const accountId = step === "accountId" ? typed : editor.accountId;
			request = {
				route: {
					provider,
					id,
					api,
					baseUrl,
					...(requestModelId ? { requestModelId } : {}),
					...(expectedResponseModelId ? { expectedResponseModelId } : {}),
				},
				...(token ? { credential: accountId ? { token, accountId } : { token } } : {}),
			};
		}
		editor.test?.controller.abort();
		const state: NativeRouteTestState = { controller: new AbortController() };
		editor.test = state;
		test(request, state.controller.signal)
			.then(
				result => {
					state.result = result;
				},
				error => {
					state.result = { ok: false, message: errorMessage(error) };
				},
			)
			.finally(() => {
				if (!this.#disposed && editor.test === state && !state.controller.signal.aborted) this.#bump();
			});
	}

	/** Keys of the open form: Ctrl+T tests, Escape closes, Enter submits, the rest moves or edits the field. */
	#handleNativeEditorKey(editor: NativeRouteEditor, key: KeyEvent): void {
		const id = selectKeyId(key);
		const cancel = matchesSelectCancel(key);
		// Saved-but-unreloadable metadata: the form only closes.
		if (editor.kind === "create" && editor.metadataSaved) {
			if (cancel) this.#closeNativeRoute();
			return;
		}
		if (id === "ctrl+t" && this.canTestNativeRoute()) {
			this.#testNativeRoute();
			return;
		}
		if (cancel) {
			this.#closeNativeRoute();
			return;
		}
		if (id === "enter") {
			this.submitNativeField();
			return;
		}
		const field = editor.field;
		if (field.kind === "select") {
			if (id === "up" || id === "down") this.#moveNativeChoice(field, id === "up" ? -1 : 1);
			return;
		}
		const next = editLine(field.line, key);
		if (next) {
			field.line = next;
			field.error = undefined;
		}
	}

	#moveNativeChoice(field: Extract<NativeRouteField, { kind: "select" }>, delta: number): void {
		const count = field.items.length;
		if (count === 0) return;
		field.index = (field.index + delta + count) % count;
		field.error = undefined;
	}

	/** Paste into the open form's text field; false when nothing took it. */
	paste(text: string): boolean {
		const editor = this.#nativeEditor;
		if (!editor) return false;
		batch(() => {
			const field = editor.field;
			if (!(editor.kind === "create" && editor.metadataSaved) && field.kind === "text") {
				const { text: line, cursor } = field.line;
				const flat = text.replace(/\r?\n/g, " ");
				field.line = { text: line.slice(0, cursor) + flat + line.slice(cursor), cursor: cursor + flat.length };
				field.error = undefined;
			}
			this.#bump();
		});
		return true;
	}

	// ─── Input ──────────────────────────────────────────────────────────────

	/** A key, as the old hub took it: the open form, strips, then cancel, pane keys, the Roles view, the list. */
	handleKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		batch(() => {
			this.#handleKey(key);
			this.#bump();
		});
		return true;
	}

	#handleKey(key: KeyEvent): void {
		const id = selectKeyId(key);
		const cancelKey = matchesSelectCancel(key);
		if (this.#assignmentPending) {
			// Keep a staged create visible until its metadata/credential result can be reported.
			if (cancelKey && this.#nativeEditor?.kind !== "create") this.callbacks.onCancel();
			return;
		}
		const editor = this.#nativeEditor;
		if (editor) {
			this.#handleNativeEditorKey(editor, key);
			return;
		}
		if (id === "ctrl+r") {
			this.openNativeRoute();
			return;
		}
		if (id === "ctrl+n" && this.nativeJudgeCreateTarget()) {
			this.openNativeJudgeCreate();
			return;
		}
		if (id === "ctrl+s") {
			this.#cycleScope();
			return;
		}
		if (this.#strip) {
			this.#handleStripKey(key);
			return;
		}
		if (cancelKey) {
			this.cancel();
			return;
		}
		const entry = this.activeEntry();
		const rolesView = this.rolesView();
		const policyView = this.policyView();
		const lockedView = this.lockedView();
		if (id === "tab" || id === "shift+tab") {
			this.#focus = this.#focus === "scope" ? "list" : "scope";
			return;
		}
		if (id === "f5") {
			if (entry.kind === "provider" && !entry.locked)
				this.#scheduleProviderRefresh(entry.providerId ?? "", { force: true });
			return;
		}
		if (id === "f6") {
			this.#manageAccess();
			return;
		}
		if (id === "f7") {
			this.#pickProviderIcon();
			return;
		}
		if (rolesView && (id === "ctrl+left" || id === "ctrl+right")) {
			this.#switchPreset(id === "ctrl+left" ? -1 : 1);
			return;
		}
		// Option+←/→ (ESC b / ESC f on macOS) step the tab strip on screen.
		if (id === "alt+left" || id === "alt+b" || id === "alt+right" || id === "alt+f") {
			const delta = id === "alt+left" || id === "alt+b" ? -1 : 1;
			if (rolesView) this.#moveRoleTab(delta);
			else if (!policyView) this.#moveModelKind(delta);
			return;
		}
		// ←/→ switch panes; they never reach the query caret.
		if (id === "left") {
			this.#focus = "scope";
			return;
		}
		if (id === "right") {
			if (rolesView || policyView || this.isBrowserView(entry)) this.#focus = "list";
			return;
		}
		if (this.#focus === "scope" && (id === "up" || id === "down")) {
			this.#moveSidebar(id === "up" ? -1 : 1);
			return;
		}
		const typed = printable(key);
		if (rolesView || policyView) {
			// Typing searches from the sidebar, and from the rows while a query is live.
			const editsQuery = this.browser.query.length > 0 && (typed !== undefined || id === "backspace");
			if ((this.#focus === "scope" && typed !== undefined && typed.trim().length > 0) || editsQuery) {
				this.#setActiveEntry("all");
				this.#focus = "list";
				this.browser.handleKey(key);
				return;
			}
			this.#handleRolesKey(key);
			return;
		}
		if (lockedView) {
			if (typed !== undefined && typed.trim().length > 0) {
				this.#setActiveEntry("all");
				this.#focus = "list";
				this.browser.handleKey(key);
				return;
			}
			if (id === "enter") this.#requestLogin(entry);
			return;
		}
		// Enter on the sidebar switches panes, like →.
		if (this.#focus === "scope" && id === "enter") {
			this.#focus = "list";
			return;
		}
		// `F` (`f`'s shifted twin in the Roles view) steps the selected model's family tier; a live query,
		// or a row without a tier step, takes it as text.
		if (typed === "F" && this.#focus === "list" && this.browser.query.length === 0 && this.serviceTierStep()) {
			this.#cycleServiceTier();
			return;
		}
		// `G` grants the selected model to the task-model policy (or reopens its efforts); lowercase types the query.
		if (
			typed === "G" &&
			this.#focus === "list" &&
			this.browser.query.length === 0 &&
			this.#assigning === null &&
			this.canEditPolicy()
		) {
			this.#grantSelected();
			return;
		}
		const before = this.browser.query;
		this.browser.handleKey(key);
		if (typed !== undefined || this.browser.query !== before) this.#focus = "list";
	}

	/** The cancel ladder: close the form or a strip, leave assign mode, clear the query, close the hub. */
	cancel(): void {
		if (this.#assignmentPending) {
			if (this.#nativeEditor?.kind !== "create") this.callbacks.onCancel();
			return;
		}
		if (this.#nativeEditor) {
			this.#closeNativeRoute();
			return;
		}
		if (this.#strip) {
			this.#closeStrip();
			return;
		}
		if (this.#assigning !== null) {
			this.#cancelAssign();
			return;
		}
		if (this.isBrowserView(this.activeEntry()) && this.browser.query.length > 0) {
			this.browser.handleCancel();
			return;
		}
		this.callbacks.onCancel();
	}

	#handleStripKey(key: KeyEvent): void {
		const strip = this.#strip!;
		const id = selectKeyId(key);
		if (matchesSelectCancel(key)) {
			this.#closeStrip();
			return;
		}
		if (strip.kind === "name") {
			if (id === "enter") {
				this.#submitNameStrip();
				return;
			}
			const next = editLine(strip.field, key);
			if (next) {
				strip.field = next;
				strip.error = undefined;
			}
			return;
		}
		// The efforts strip: Space toggles the focused chip, Enter saves the list.
		if (strip.kind === "efforts" && (id === "space" || id === "enter")) {
			if (id === "space") this.#toggleEffort(strip, strip.index);
			else this.#saveEfforts(strip);
			return;
		}
		const back = id === "left" || id === "up" || id === "shift+tab";
		if (back || id === "right" || id === "down" || id === "tab") {
			const count = strip.chips.length;
			const before = strip.index;
			strip.index = (strip.index + (back ? -1 : 1) + count) % count;
			// Moving within the strip re-arms the committed-row repeat guard.
			if (strip.index !== before) this.#committed = null;
			return;
		}
		if (id === "enter") this.activateStripChip();
	}

	#moveSidebar(delta: number): void {
		const count = this.#entries.length;
		if (count === 0) return;
		let index = Math.max(
			0,
			this.#entries.findIndex(entry => entry.id === this.#activeEntryId),
		);
		for (let step = 0; step < count; step++) {
			index = (index + delta + count) % count;
			const entry = this.#entries[index];
			if (entry && !this.#isHopSkipped(entry)) {
				// Landing on a rows view cancels an assignment; other scopes keep it (scoping helps find the model).
				if (entry.kind === "roles" || entry.kind === "policy") this.#assigning = null;
				this.#setActiveEntry(entry.id);
				return;
			}
		}
	}

	#moveModelKind(delta: -1 | 1): void {
		const at = Math.max(0, MODEL_KIND_TABS.indexOf(this.#modelKindTab));
		this.#modelKindTab = MODEL_KIND_TABS[(at + delta + MODEL_KIND_TABS.length) % MODEL_KIND_TABS.length] ?? "all";
		this.#applyModelKind();
	}

	#moveRoleTab(delta: -1 | 1): void {
		const at = Math.max(0, ROLE_TABS.indexOf(this.#roleTab));
		this.#setRoleTab(ROLE_TABS[(at + delta + ROLE_TABS.length) % ROLE_TABS.length] ?? "all");
	}

	#setRoleTab(tab: RoleTab): void {
		this.#roleTab = tab;
		this.#roleIndex = 0;
		this.#roleScrollStart = 0;
		this.#buildRolesRows();
	}

	/** Pick the kind tab `id` (unknown ids are ignored). */
	setModelKind(id: string | undefined): void {
		const kind = MODEL_KIND_TABS.find(candidate => candidate === id);
		if (!kind) return;
		this.#modelKindTab = kind;
		this.#applyModelKind();
		this.#bump();
	}

	/** Pick the role tab `id` (unknown ids are ignored). */
	setRoleTab(id: string | undefined): void {
		const tab = ROLE_TABS.find(candidate => candidate === id);
		if (!tab) return;
		this.#setRoleTab(tab);
		this.#bump();
	}

	/** Step the roles cursor one row past separators; wraps unless `wrap` is false. */
	#stepRoleIndex(from: number, delta: -1 | 1, wrap = true): number {
		const count = this.#rolesRows.length;
		if (count === 0) return 0;
		let index = from;
		for (let i = 0; i < count; i++) {
			const next = index + delta;
			if (next < 0 || next >= count) {
				if (!wrap) return from;
				index = (next + count) % count;
			} else index = next;
			if (this.#rolesRows[index]?.kind !== "separator") return index;
		}
		return from;
	}

	#selectRole(index: number): void {
		if (index !== this.#roleIndex) this.#selectionError = undefined;
		this.#roleIndex = index;
		this.#roleScrollStart = this.rolesWindow().start;
	}

	#handleRolesKey(key: KeyEvent): void {
		const id = selectKeyId(key);
		// The sidebar previews the Roles view: Enter/Space dive into the rows.
		if (this.#focus === "scope") {
			if (id === "enter" || id === "space") this.#focus = "list";
			return;
		}
		switch (id) {
			case "up":
			case "down":
				this.#selectRole(this.#stepRoleIndex(this.#roleIndex, id === "up" ? -1 : 1));
				return;
			case "enter":
				this.runRolesAction("pick");
				return;
			case "backspace":
			case "delete":
				this.runRolesAction("clear");
				return;
			case "shift+up":
				this.runRolesAction("earlier");
				return;
			case "shift+down":
				this.runRolesAction("later");
				return;
		}
		const typed = printable(key);
		const keys = this.policyView() ? POLICY_ACTION_KEYS : ROLES_ACTION_KEYS;
		const action = typed === undefined ? undefined : keys[typed];
		if (action) this.runRolesAction(action);
	}

	#activateRolesRow(row: RolesRow): void {
		switch (row.kind) {
			case "role":
				this.#startAssign(row.role);
				return;
			case "chainKey":
				this.#startAssignFallback(row.role, null);
				return;
			case "fallback":
				this.#startAssignFallback(row.role, row.chainIndex);
				return;
			case "newFallback":
				this.#assigning = { kind: "fallbackKey" };
				this.#startBrowsing();
				return;
			case "grant":
				this.#markTaskDefault(row.id);
				return;
			case "newRole":
				this.#strip = { kind: "name", purpose: "role", field: { text: "", cursor: 0 } };
				return;
			case "separator":
				return;
		}
	}

	/** One Roles-view command on the selected row. */
	runRolesAction(action: RolesAction): void {
		const row = this.#rolesRows[this.#roleIndex];
		const role = row?.kind === "role" ? row.role : undefined;
		switch (action) {
			case "pick":
				if (row) this.#activateRolesRow(row);
				return;
			case "clear":
				if (role) this.#unassignRole(role);
				else if (row?.kind === "grant") this.#revokeGrant(row.id);
				else if (row?.kind === "fallback") {
					const chain = [...(this.fallbackChains()[row.role] ?? [])];
					if (row.chainIndex >= chain.length) return;
					chain.splice(row.chainIndex, 1);
					this.#setFallbackChain(row.role, chain, () => {
						this.#roleIndex = Math.min(this.#roleIndex, Math.max(0, this.#rolesRows.length - 1));
					});
				} else if (row?.kind === "chainKey") this.#setFallbackChain(row.role, []);
				return;
			case "fallback":
				// Retry fallbacks are Global or Session settings.
				if (this.source.selectionScope === "project") return;
				if (row?.kind === "newFallback") this.#activateRolesRow(row);
				else if (row && row.kind !== "newRole" && row.kind !== "separator")
					this.#startAssignFallback(row.role, null);
				return;
			case "cycle":
				if (role) {
					const order = this.cycleOrder();
					const at = order.indexOf(role);
					if (at >= 0) order.splice(at, 1);
					else order.push(role);
					this.#setCycleOrder(order);
				}
				return;
			case "fast":
				if (role) this.#cycleRoleFast(role);
				return;
			case "grant":
				if (row?.kind === "grant" && this.canEditPolicy())
					this.#openEffortsStrip(row.id, this.#policyGrants.get(row.id)?.model, true);
				return;
			case "addGrant":
				this.#startAddGrant();
				return;
			case "chainOnly":
				if (row?.kind === "grant") this.#toggleChainOnly(row.id);
				return;
			case "earlier":
			case "later": {
				const delta = action === "earlier" ? -1 : 1;
				if (role) {
					const order = this.cycleOrder();
					const at = order.indexOf(role);
					const target = at + delta;
					if (at < 0 || target < 0 || target >= order.length) return;
					[order[at], order[target]] = [order[target]!, order[at]!];
					this.#setCycleOrder(order);
				} else if (row?.kind === "fallback") {
					const chain = [...(this.fallbackChains()[row.role] ?? [])];
					const target = row.chainIndex + delta;
					if (row.chainIndex >= chain.length || target < 0 || target >= chain.length) return;
					[chain[row.chainIndex], chain[target]] = [chain[target]!, chain[row.chainIndex]!];
					this.#setFallbackChain(row.role, chain, () => {
						this.#roleIndex += delta;
					});
				}
				return;
			}
			case "new":
				this.#strip = { kind: "name", purpose: "role", field: { text: "", cursor: 0 } };
				return;
			case "save":
				if (this.callbacks.onSavePreset)
					this.#strip = { kind: "name", purpose: "preset", field: { text: "", cursor: 0 } };
				return;
			case "nextPreset":
			case "prevPreset":
				this.#switchPreset(action === "nextPreset" ? 1 : -1);
				return;
			case "compaction": {
				if (!this.callbacks.onCompactionPointChange) return;
				const model = this.roleRowModel();
				if (!model) return;
				const draft = this.source.compactionPointFor?.(model)?.draft ?? "";
				this.#strip = { kind: "name", purpose: "compaction", model, field: { text: draft, cursor: draft.length } };
				return;
			}
			case "thinking":
				if (role) {
					const target = this.roleThinkingTarget(role);
					if (target) this.#openThinkingStrip(target.item, role, true, target.scope);
				} else if (row?.kind === "fallback") this.#openFallbackThinkingStrip(row);
				return;
		}
	}

	#manageAccess(): void {
		const url = this.manageUrl();
		if (url) this.callbacks.onManageAccess?.(url);
	}

	/**
	 * The provider whose icon the hub can set now: the open provider scope, in
	 * Tern only, when Tern has no logo for it (or the user already set one, so
	 * it can be changed back).
	 */
	iconProviderId(): string | undefined {
		const entry = this.activeEntry();
		const providerId = entry.kind === "provider" ? entry.providerId : undefined;
		if (!providerId || !this.callbacks.onPickProviderIcon || !nativeRendering()) return undefined;
		return ternLogo(providerId) && configuredProviderIconValue(providerId) === undefined ? undefined : providerId;
	}

	#pickProviderIcon(): void {
		const providerId = this.iconProviderId();
		if (providerId) this.callbacks.onPickProviderIcon?.(providerId);
	}

	#requestLogin(entry: SidebarEntry): void {
		if (entry.providerId && entry.oauth)
			this.callbacks.onLoginRequest?.(entry.providerId, this.source.selectionScope);
	}

	// ─── Pointer and native events ──────────────────────────────────────────

	/** A click on a sidebar entry: pick the scope (Roles dives into its rows; a second click on a locked provider logs in). */
	clickSidebarEntry(id: string | undefined): void {
		const clicked = this.#entries.find(entry => entry.id === id);
		if (!clicked || clicked.kind === "separator") return;
		batch(() => {
			const already = clicked.id === this.#activeEntryId;
			if (clicked.kind === "roles" || clicked.kind === "policy") this.#assigning = null;
			this.#setActiveEntry(clicked.id);
			if (clicked.kind === "roles" || clicked.kind === "policy") this.#focus = "list";
			if (already && clicked.kind === "provider" && clicked.locked) this.#requestLogin(clicked);
			this.#bump();
		});
	}

	/**
	 * A pointer event at a cell of the hub painted `width` wide: sidebar
	 * (wheel pans, motion hovers, click picks), body (the scope row, Roles rows
	 * or the model list, or the open form's choices), footer strip chips.
	 * `choiceAt` maps a content row to the open form's choice under it.
	 */
	routeMouse(
		event: { row: number; col: number; button: string; action: string },
		width: number,
		chipAt: (col: number) => number | undefined,
		choiceAt?: (content: number) => number | undefined,
	): void {
		if (this.#assignmentPending) return;
		const rows = this.contentRows();
		const { sidebar } = hubGeometry(width, this.#entries);
		const footerRow = rows + 2;
		const content = event.row - 1;
		const inContent = content >= 0 && content < rows;
		const overSidebar = inContent && event.col >= 2 && event.col < 2 + sidebar;
		const bodyColumn = 2 + sidebar + 3;
		const overBody = inContent && event.col >= bodyColumn && event.col < width - 2;
		const bodyLine = content - 1;
		const wheel = event.button === "wheel-up" ? -1 : event.button === "wheel-down" ? 1 : 0;
		const click = event.button === "left" && event.action === "press";
		const entry = this.activeEntry();
		const rowsView = this.rowsView();
		batch(() => {
			const editor = this.#nativeEditor;
			if (editor) {
				// The open form takes the pointer: the wheel and clicks move its choices (a second click picks).
				const field = editor.field;
				if (field.kind === "select" && overBody && !(editor.kind === "create" && editor.metadataSaved)) {
					if (wheel !== 0 && event.action === "press") this.#moveNativeChoice(field, wheel);
					else if (click) {
						const index = choiceAt?.(content);
						if (index !== undefined && index === field.index) this.submitNativeField();
						else if (index !== undefined) {
							field.index = index;
							field.error = undefined;
						}
					}
				}
			} else if (event.row === footerRow && this.#strip) {
				const strip = this.#strip;
				const index = chipAt(event.col);
				if (click && strip.kind !== "name" && index !== undefined) {
					strip.index = index;
					// A pointer activation is deliberate: it re-arms the committed-row guard.
					this.#committed = null;
					this.activateStripChip();
				}
			} else if (click && overBody && content === 0) {
				// The scope row.
				const column = event.col - bodyColumn;
				const hit = scopeRowRanges(this.selectionScopes()).find(
					range => column >= range.start && column < range.end,
				);
				if (hit) this.#selectScope(hit.scope);
			} else if (wheel !== 0 && event.action === "press") {
				if (overSidebar) {
					this.#sidebarScroll = Math.max(
						0,
						Math.min(this.sidebarScroll() + wheel, Math.max(0, this.#entries.length - rows)),
					);
					this.#sidebarHover = this.#sidebarEntryAt(content);
				} else if (overBody) {
					if (rowsView) this.#selectRole(this.#stepRoleIndex(this.#roleIndex, wheel > 0 ? 1 : -1, false));
					else if (this.isBrowserView(entry) && bodyLine > 0)
						this.browser.wheel(wheel, this.#browserRow(bodyLine));
				}
			} else if (event.action === "move") {
				this.#sidebarHover = overSidebar ? this.#sidebarEntryAt(content) : null;
				if (overBody && rowsView) {
					const line = bodyLine - 1;
					const window = this.rolesWindow();
					this.#roleHover = line >= 0 && line < window.end - window.start ? line + window.start : null;
				} else {
					this.#roleHover = null;
					if (overBody && this.isBrowserView(entry) && bodyLine > 0)
						this.browser.hover(this.#browserRow(bodyLine));
					else this.browser.clearHover();
				}
			} else if (click) {
				if (overSidebar) {
					const index = this.#sidebarEntryAt(content);
					this.clickSidebarEntry(index === null ? undefined : this.#entries[index]?.id);
				} else if (overBody) {
					if (rowsView) {
						this.#focus = "list";
						const line = bodyLine - 1;
						const window = this.rolesWindow();
						if (line >= 0 && line < window.end - window.start) {
							const index = line + window.start;
							const row = this.#rolesRows[index];
							if (row && row.kind !== "separator") {
								if (index === this.#roleIndex) this.#activateRolesRow(row);
								else this.#selectRole(index);
							}
						}
					} else if (this.lockedView()) {
						if (bodyLine === this.lockedLoginLine(entry)) this.#requestLogin(entry);
					} else if (this.isBrowserView(entry) && bodyLine > 0) {
						const row = this.#browserRow(bodyLine);
						if (row !== null) this.browser.click(row);
					}
				}
			}
			this.#bump();
		});
	}

	/** The body line (rows after the status row) of the locked pane's login row; OAuth providers only. */
	lockedLoginLine(entry: SidebarEntry): number | null {
		// Blank, warning, blank, how-to, then the login row.
		return entry.oauth ? 4 : null;
	}

	/** The browser's window row under body line `bodyLine` (the status and kind rows sit above it). */
	#browserRow(bodyLine: number): number | null {
		const line = bodyLine - 1 - 2;
		return line >= 0 && line < this.browser.maxVisible ? line : null;
	}

	#sidebarEntryAt(content: number): number | null {
		const index = this.sidebarScroll() + content;
		return index >= 0 && index < this.#entries.length ? index : null;
	}

	/** A picker event: rows, actions (roles commands, tabs, strip chips, refresh, login, native routes…). */
	handleEvent(event: { type: "select" | "activate" | "action"; item?: string; act?: string; value?: string }): void {
		batch(() => {
			this.#handleEvent(event);
			this.#bump();
		});
	}

	#handleEvent(event: { type: "select" | "activate" | "action"; item?: string; act?: string; value?: string }): void {
		if (event.type === "action" && event.act === "close") {
			this.cancel();
			return;
		}
		if (this.#assignmentPending) return;
		const editor = this.#nativeEditor;
		if (editor) {
			if (event.type === "action") this.#handleNativeEditorEvent(editor, event);
			else {
				// A choice row: select highlights it, activate picks it and continues.
				const field = editor.field;
				const index = field.kind === "select" ? field.items.findIndex(choice => choice.value === event.item) : -1;
				if (field.kind !== "select" || index < 0 || (editor.kind === "create" && editor.metadataSaved)) return;
				field.index = index;
				field.error = undefined;
				if (event.type === "activate") this.submitNativeField();
			}
			return;
		}
		const entry = this.activeEntry();
		const rowsView = this.rowsView();
		if (event.type !== "action") {
			if (this.#strip || event.item === undefined) return;
			if (rowsView) {
				const index = this.#rolesRows.findIndex((row, i) => rolesRowKey(row, i) === event.item);
				const row = this.#rolesRows[index];
				if (!row || row.kind === "separator") return;
				this.#focus = "list";
				this.#selectRole(index);
				if (event.type === "activate") this.#activateRolesRow(row);
				return;
			}
			if (this.isBrowserView(entry) && this.browser.routePickerItem(event.item, event.type === "activate"))
				this.#focus = "list";
			return;
		}
		const act = event.act ?? "";
		if (act.startsWith("roles:")) {
			if (!rowsView || this.#strip) return;
			this.#focus = "list";
			this.runRolesAction(act.slice("roles:".length) as RolesAction);
			return;
		}
		switch (act) {
			case "scope":
				this.clickSidebarEntry(event.value);
				return;
			case "selectionScope": {
				const scope = this.selectionScopes().find(candidate => candidate === event.value);
				if (scope) this.#selectScope(scope);
				else this.#cycleScope();
				return;
			}
			case "nativeRoute":
				this.openNativeRoute();
				return;
			case "nativeJudgeCreate":
				this.openNativeJudgeCreate();
				return;
			case "tab":
				if (this.rolesView()) this.setRoleTab(event.value);
				else if (!rowsView) this.setModelKind(event.value);
				return;
			case "strip": {
				const strip = this.#strip;
				const index = Number(event.value);
				if (!strip || strip.kind === "name" || !Number.isInteger(index) || !strip.chips[index]) return;
				strip.index = index;
				this.#committed = null;
				this.activateStripChip();
				return;
			}
			case "stripApply": {
				const strip = this.#strip;
				if (strip?.kind === "efforts") {
					this.#saveEfforts(strip);
					return;
				}
				this.#committed = null;
				this.activateStripChip();
				return;
			}
			case "roleName":
			case "presetName":
			case "compactionPoint":
				this.#submitNameStrip();
				return;
			case "cancel":
				if (this.#strip) this.#closeStrip();
				return;
			case "clear":
				if (this.browser.query.length > 0) this.browser.handleCancel();
				return;
			case "assign": {
				if (this.#strip || !this.isBrowserView(entry)) return;
				const selected = this.browser.pickerSelected;
				if (!selected) return;
				this.#focus = "list";
				this.browser.routePickerItem(selected, true);
				return;
			}
			case "tier":
				if (this.#strip || !this.isBrowserView(entry)) return;
				this.#focus = "list";
				this.#cycleServiceTier();
				return;
			case "grant":
				if (this.#strip || this.#assigning !== null || !this.isBrowserView(entry)) return;
				this.#focus = "list";
				this.#grantSelected();
				return;
			case "stripToggle": {
				const strip = this.#strip;
				if (strip?.kind === "efforts") this.#toggleEffort(strip, strip.index);
				return;
			}
			case "refresh":
				if (entry.kind === "provider" && !entry.locked)
					this.#scheduleProviderRefresh(entry.providerId ?? "", { force: true });
				return;
			case "login":
				if (this.lockedView()) this.#requestLogin(entry);
				return;
			case "manage":
				this.#manageAccess();
				return;
			case "icon":
				this.#pickProviderIcon();
				return;
		}
	}

	/** Picker events while a form is open: its buttons and its choice chips; rows stay inert. */
	#handleNativeEditorEvent(editor: NativeRouteEditor, event: { act?: string; value?: string }): void {
		if (editor.kind === "create" && editor.metadataSaved) return;
		switch (event.act) {
			case "nativeRouteTest":
				this.#testNativeRoute();
				return;
			case "nativeRouteSubmit":
				this.submitNativeField();
				return;
			case "strip": {
				// A choice chip picks that choice and continues.
				const field = editor.field;
				const index = Number(event.value);
				if (field.kind !== "select" || !Number.isInteger(index) || !field.items[index]) return;
				field.index = index;
				this.submitNativeField();
				return;
			}
		}
	}
}

/** Why `name` can't be used for a new role or preset (`taken` lists names already in use), else `undefined`. */
function nameError(name: string, taken: readonly string[]): string | undefined {
	if (name.length === 0) return "Enter a name";
	if (isValidModelPresetName(name)) return taken.includes(name) ? `Role "${name}" already exists` : undefined;
	if (/\s/.test(name)) return "No spaces: use - or _ between words";
	if (!/^[a-zA-Z]/.test(name)) return "Start with a letter";
	return `Use only ${NAME_INPUT_HINT}`;
}

/** A browser row for `model`. */
function itemOf(model: Model): ModelBrowserItem {
	return { provider: model.provider, id: model.id, model, selector: `${model.provider}/${model.id}` };
}

/** Thinking strip chips for `options`; efforts a model of unknown effort support cannot confirm read "(unverified)". */
function thinkingChips(options: readonly ConfiguredThinkingLevel[], model: Model): StripChip[] {
	return options.map(level => {
		const unverified =
			model.reasoningEffortSupport === "unknown" &&
			level !== ThinkingLevel.Inherit &&
			level !== ThinkingLevel.Off &&
			level !== AUTO_THINKING;
		return {
			label: getConfiguredThinkingLevelMetadata(level).label + (unverified ? " (unverified)" : ""),
			action: "thinking",
			thinkingLevel: level,
		};
	});
}

/** How long ago a discovery fetch ran. */
function discoveryAge(fetchedAt: number | undefined): string | undefined {
	if (!fetchedAt) return undefined;
	const ms = Math.max(0, Date.now() - fetchedAt);
	return ms < 60_000 ? "less than a minute ago" : `${Math.round(ms / 60_000)}m ago`;
}
