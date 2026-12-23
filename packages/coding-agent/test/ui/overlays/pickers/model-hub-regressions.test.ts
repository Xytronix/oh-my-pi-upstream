/**
 * Hub regressions the old terminal component's tests covered, on the hub
 * state: assign mode honors the role's accepted models across scope hops
 * (#12692), a repeat Enter on a just-committed row keeps the role (#12310),
 * and the Roles view's letter commands never swallow a live search.
 */
import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	ModelHubCallbacks,
	ModelHubRegistry,
	ModelHubSource,
	ScopedModelItem,
} from "../../../../src/modes/view-model/overlays/model-hub";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { keyFromRaw } from "../harness";

const ENTER = "\r";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const DOWN = "\x1b[B";
const UP = "\x1b[A";

function model(provider: string, id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});
}

function registryOf(models: () => Model[], overrides: Partial<ModelHubRegistry> = {}): ModelHubRegistry {
	return {
		getError: () => undefined,
		getAvailable: models,
		getAll: models,
		authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
		getDiscoverableProviders: () => [],
		getProviderDiscoveryState: () => undefined,
		find: () => undefined,
		refreshIfStale: async () => false,
		onCatalogLanded: () => () => {},
		refreshProvider: async () => {},
		...overrides,
	};
}

/** Let the hub's awaited host callbacks settle: their continuations are microtasks, so no clock is involved. */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

const press = (hub: ModelHubState, raw: string): void => void hub.handleKey(keyFromRaw(raw));
const selectors = (hub: ModelHubState): string[] => hub.candidateItems.map(item => item.selector);

describe("model hub assign mode scope filtering (#12692)", () => {
	// `google/web-search-pro` is accepted by the `web` role; `litellm/chat-only` is not.
	const webModel = model("google", "web-search-pro");
	const chatModel = model("litellm", "chat-only");
	const source = (): ModelHubSource => ({
		revision: 0,
		disabledProviders: [],
		fallbackChains: {},
		modelRoleStorage: "global",
		cycleOrder: [],
		selectionScope: "global",
		setScope: () => {},
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: ["web"],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: role =>
			role === "web"
				? { tag: "web", name: "Web search", section: "chat", accepts: m => m.provider === "google" }
				: { name: role, section: "chat", accepts: () => true },
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	});
	const callbacks: ModelHubCallbacks = { onAssign: () => true, onUnassign: () => {}, onCancel: () => {} };
	const scoped: ScopedModelItem[] = [{ model: webModel }, { model: chatModel }];
	const createHub = () =>
		new ModelHubState(
			source(),
			registryOf(() => []),
			scoped,
			callbacks,
		);

	/** Enter assign mode for the `web` role from the Roles rows. */
	const startWebAssign = (hub: ModelHubState): void => {
		hub.clickSidebarEntry("roles");
		press(hub, ENTER);
		expect(hub.assigning).toEqual({ kind: "role", role: "web" });
	};

	test("a provider hop while assigning `web` never offers models the role rejects", () => {
		const hub = createHub();
		startWebAssign(hub);
		hub.clickSidebarEntry("provider:litellm");
		expect(hub.assigning).toEqual({ kind: "role", role: "web" });
		expect(selectors(hub)).toEqual([]);
		hub.dispose();
	});

	test("hopping to an eligible provider while assigning still offers its accepted model", () => {
		const hub = createHub();
		startWebAssign(hub);
		hub.clickSidebarEntry("provider:google");
		expect(selectors(hub)).toEqual(["google/web-search-pro"]);
		hub.dispose();
	});

	test("outside assign mode the litellm provider scope still lists its model", () => {
		const hub = createHub();
		hub.clickSidebarEntry("provider:litellm");
		expect(selectors(hub)).toEqual(["litellm/chat-only"]);
		hub.dispose();
	});

	test("a scope that resolves during the hub's own catalog refresh narrows the open hub", async () => {
		const catalog = () => [webModel, chatModel];
		const hub = new ModelHubState(source(), registryOf(catalog, { refreshIfStale: async () => true }), [], {
			...callbacks,
			onCatalogRefreshed: () => [{ model: webModel }],
		});
		expect(hub.availableItems.map(item => item.selector)).toContain("litellm/chat-only");
		await settle();
		expect(hub.availableItems.map(item => item.selector)).toEqual(["google/web-search-pro"]);
		hub.dispose();
	});
});

describe("model hub repeated Enter on a just-committed row (#12310)", () => {
	/** Roles stored the way the controller writes them; `onAssign` is async like the controller's. */
	function createHarness(models: Model[]) {
		const storedRoles = new Map<string, string>();
		const assigned: string[] = [];
		const unassigned: string[] = [];
		// Counts preference writes, like the settings-backed source: the hub rereads roles when it moves.
		let revision = 0;
		const source: ModelHubSource = {
			get revision() {
				return revision;
			},
			disabledProviders: [],
			fallbackChains: {},
			modelRoleStorage: "project",
			cycleOrder: [],
			// Global keeps the fallback chips the in-strip navigation test moves across (Project offers role chips only).
			selectionScope: "global",
			setScope: () => {},
			defaultThinkingLevel: "off",
			modelProviderOrder: [],
			knownRoleIds: ["default"],
			mruOrder: [],
			modelPerf: new Map(),
			getModelRole: role => storedRoles.get(role),
			getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
			defaultRoleChain: () => [],
			resolveRoleValue: (value, pool) => {
				const id = value?.split(":")[0];
				return {
					model: pool.find(candidate => `${candidate.provider}/${candidate.id}` === id),
					explicitThinkingLevel: false,
				};
			},
		};
		const hub = new ModelHubState(
			source,
			registryOf(() => []),
			models.map(entry => ({ model: entry })),
			{
				// The write lands after an await, so the hub is pending meanwhile.
				onAssign: async (_model, role, _level, selector, scope) => {
					await Promise.resolve();
					assigned.push(`${scope} ${role}:${selector}`);
					storedRoles.set(role, selector);
					revision++;
					return true;
				},
				onUnassign: (role, scope) => {
					unassigned.push(`${scope} ${role}`);
					storedRoles.delete(role);
					revision++;
				},
				onCancel: () => {},
			},
		);
		return { hub, key: (raw: string) => press(hub, raw), assigned, unassigned, storedRoles };
	}

	test("Enter pressed again on the row that was just assigned keeps the role", async () => {
		const { hub, key, assigned, unassigned, storedRoles } = createHarness([model("litellm", "chat-a")]);
		key(RIGHT); // sidebar → rows
		key(ENTER); // open the role strip for the row
		key(ENTER); // assign the default role
		// Enters that land while the assignment is still applying
		key(ENTER);
		key(ENTER);
		await settle();
		// The next Enter lands on the same row after the commit: the strip opens, then its chip is pressed again
		key(ENTER);
		key(ENTER);
		await settle();

		expect(assigned).toEqual(["global default:litellm/chat-a"]);
		expect(unassigned).toEqual([]);
		expect(storedRoles.get("default")).toBe("litellm/chat-a");
		hub.dispose();
	});

	test("after the cursor leaves the committed row, its chip unassigns the role", async () => {
		const { hub, key, unassigned, storedRoles } = createHarness([
			model("litellm", "chat-a"),
			model("litellm", "chat-b"),
		]);
		key(RIGHT);
		key(ENTER);
		key(ENTER); // assign the default role to the first row
		await settle();
		key(DOWN); // the cursor leaves the committed row
		key(UP);
		key(ENTER); // open the strip for the committed row again
		key(ENTER); // deliberately press its assigned chip
		await settle();

		expect(unassigned).toEqual(["global default"]);
		expect(storedRoles.has("default")).toBe(false);
		hub.dispose();
	});

	test("moving within the strip re-arms the committed row, so Enter unassigns", async () => {
		const { hub, key, unassigned, storedRoles } = createHarness([model("litellm", "chat-a")]);
		key(RIGHT);
		key(ENTER); // open the role strip for the row
		key(ENTER); // assign the default role
		await settle();
		key(ENTER); // open the strip on the committed row again
		key(RIGHT); // move within the strip: navigation re-arms the guard
		key(LEFT); // back on the committed chip
		key(ENTER); // deliberately unassign
		await settle();

		expect(unassigned).toEqual(["global default"]);
		expect(storedRoles.has("default")).toBe(false);
		hub.dispose();
	});
});

describe("model hub Roles view letter commands and search", () => {
	const sonnet = model("anthropic", "claude-sonnet");
	const createHub = () =>
		new ModelHubState(
			{
				revision: 0,
				disabledProviders: [],
				fallbackChains: {},
				modelRoleStorage: "global",
				cycleOrder: [],
				selectionScope: "global",
				setScope: () => {},
				defaultThinkingLevel: "high",
				modelProviderOrder: [],
				knownRoleIds: ["default"],
				mruOrder: [],
				modelPerf: new Map(),
				getModelRole: () => undefined,
				getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
				defaultRoleChain: () => [],
				resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
			},
			registryOf(() => []),
			[{ model: sonnet }],
			{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {}, onSavePreset: () => {} },
		);

	test("with no query the Roles rows keep their letter commands", () => {
		const hub = createHub();
		hub.clickSidebarEntry("roles");
		expect(hub.browser.query).toBe("");
		press(hub, "s");
		expect(hub.strip).toMatchObject({ kind: "name", purpose: "preset" });
		hub.dispose();
	});

	test("a live query keeps taking printable keys on the Roles rows", () => {
		const hub = createHub();
		for (const ch of "son") press(hub, ch);
		hub.clickSidebarEntry("roles");
		expect(hub.browser.query).toBe("son");
		press(hub, "n");
		press(hub, "e");
		expect(hub.strip).toBeNull();
		expect(hub.browser.query).toBe("sonne");
		expect(hub.activeEntryId).toBe("all");
		hub.dispose();
	});
});
