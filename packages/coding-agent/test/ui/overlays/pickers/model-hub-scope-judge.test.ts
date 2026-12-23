/**
 * The /models hub's selection scope (Global, Session, Project) and its native
 * Judge route forms (Ctrl+R, Ctrl+N, Ctrl+T), driven through the hub state as
 * the keyboard and the native picker drive it.
 */
import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	ModelHubCallbacks,
	ModelHubRegistry,
	ModelHubSource,
	ModelRoleSelectionScope,
	NativeJudgeRouteTest,
} from "../../../../src/modes/view-model/overlays/model-hub";
import { nativeEditorSubmitLabel, shownLine } from "../../../../src/ui/overlays/pickers/model-hub-native-route";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { keyFromRaw } from "../harness";

const ROOT = "https://judge.example/api/v1";
const ENTER = "\r";
const CTRL_N = "\x0e";
const CTRL_R = "\x12";
const CTRL_S = "\x13";
const CTRL_T = "\x14";

const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };

function chat(provider: string, id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://chat.example/v1",
		reasoning: true,
		input: ["text"],
		cost,
		contextWindow: 128_000,
		maxTokens: 4096,
	});
}

function nativeJudge(provider: string, id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "openrouter-decisions",
		provider,
		baseUrl: ROOT,
		reasoning: false,
		input: ["text"],
		cost,
		contextWindow: 32_000,
		maxTokens: 1024,
	});
}

const chatA = chat("test", "chat-a");
const chatB = chat("test", "chat-b");

interface HarnessOptions {
	roles?: Record<string, string>;
	chains?: Record<string, string[]>;
	storage?: "global" | "project";
	initialScope?: ModelRoleSelectionScope;
	callbacks?: Partial<ModelHubCallbacks>;
}

function createHub(options: HarnessOptions = {}) {
	const models = [chatA, chatB];
	const roles = options.roles ?? {};
	let scope: ModelRoleSelectionScope = "session";
	const source: ModelHubSource = {
		revision: 0,
		disabledProviders: [],
		get fallbackChains() {
			return scope === "project" ? {} : (options.chains ?? {});
		},
		modelRoleStorage: options.storage ?? "global",
		cycleOrder: [],
		get selectionScope() {
			return scope;
		},
		setScope(next) {
			scope = next;
		},
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: ["default", "judge"],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: role => roles[role],
		getRoleInfo: role => ({
			name: role,
			tag: role.toUpperCase(),
			section: role === "judge" ? "kind" : "chat",
			accepts: () => true,
		}),
		defaultRoleChain: () => [],
		resolveRoleValue: value => ({
			model: models.find(model => `${model.provider}/${model.id}` === value),
			explicitThinkingLevel: false,
		}),
	};
	const registry: ModelHubRegistry = {
		getError: () => undefined,
		getAvailable: () => models,
		getAll: () => models,
		authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
		getDiscoverableProviders: () => [],
		getProviderDiscoveryState: () => undefined,
		find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
		refreshIfStale: async () => false,
		onCatalogLanded: () => () => {},
		refreshProvider: async () => {},
	};
	const calls: string[] = [];
	const hub = new ModelHubState(
		source,
		registry,
		[],
		{
			onAssign: (model, role, level, selector, at) => {
				calls.push(`assign ${at} ${role}=${selector}:${level} (${model.api})`);
				return true;
			},
			onUnassign: (role, at) => void calls.push(`unassign ${at} ${role}`),
			onFallbackChainChange: (role, chain, at) => void calls.push(`fallbacks ${at} ${role}=${chain.join(",")}`),
			onCycleOrderChange: (order, at) => void calls.push(`cycle ${at} ${order.join(",")}`),
			onCancel: () => {},
			...options.callbacks,
		},
		{ initialScope: options.initialScope, terminalRows: () => 40 },
	);
	const press = (raw: string): void => void hub.handleKey(keyFromRaw(raw));
	/** The Roles view, its rows focused on `role`. */
	const openRole = (role: string): void => {
		hub.clickSidebarEntry("roles");
		hub.handleEvent({ type: "select", item: `role:${role}` });
	};
	return { hub, calls, press, openRole, source };
}

/** Let the hub's awaited host callbacks settle: their continuations are microtasks, so no clock is involved. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("model hub selection scope", () => {
	test("opens in Global and Ctrl+S cycles Global, Session and, with project storage, Project", () => {
		const { hub, press } = createHub({ storage: "project" });
		expect(hub.selectionScope).toBe("global");
		expect(hub.selectionScopes()).toEqual(["global", "session", "project"]);
		press(ENTER); // sidebar → rows
		press(ENTER); // the role strip
		expect(hub.strip?.kind).toBe("role");
		press(CTRL_S);
		expect(hub.selectionScope).toBe("session");
		expect(hub.strip).toBeNull();
		press(CTRL_S);
		expect(hub.selectionScope).toBe("project");
		press(CTRL_S);
		expect(hub.selectionScope).toBe("global");

		const globalOnly = createHub();
		expect(globalOnly.hub.selectionScopes()).toEqual(["global", "session"]);
		globalOnly.press(CTRL_S);
		globalOnly.press(CTRL_S);
		expect(globalOnly.hub.selectionScope).toBe("global");
		hub.dispose();
		globalOnly.hub.dispose();
	});

	test("a login round trip reopens in the scope it left; an unavailable one falls back to Global", () => {
		expect(createHub({ initialScope: "session" }).hub.selectionScope).toBe("session");
		expect(createHub({ initialScope: "project" }).hub.selectionScope).toBe("global");
		expect(createHub({ storage: "project", initialScope: "project" }).hub.selectionScope).toBe("project");
	});

	test("every write names the selected scope; Session default cannot be cleared", () => {
		const { hub, calls, press, openRole } = createHub({
			roles: { default: "test/chat-a" },
			initialScope: "session",
		});
		openRole("default");
		press("x");
		expect(calls).toEqual([]);
		press("c");
		expect(calls).toEqual(["cycle session default"]);
		hub.clickSidebarEntry("all");
		press(ENTER);
		press(ENTER); // the role strip of the first model
		const strip = hub.strip;
		if (strip?.kind !== "role") throw new Error("expected the role strip");
		expect(strip.chips[0]?.label).toBe("switch active model");
		press(ENTER);
		expect(calls.at(-1)).toStartWith("assign session default=");
		hub.dispose();
	});

	test("Project lists no retry fallbacks and offers no fallback chips or cycle edits", () => {
		const { hub, calls, press, openRole } = createHub({
			storage: "project",
			chains: { default: ["test/chat-b"] },
			initialScope: "project",
		});
		openRole("default");
		expect(hub.rolesRows.some(row => row.kind === "fallback" || row.kind === "newFallback")).toBe(false);
		press("f");
		expect(hub.assigning).toBeNull();
		press("c");
		expect(calls).toEqual([]);
		hub.clickSidebarEntry("all");
		press(ENTER);
		press(ENTER);
		const strip = hub.strip;
		if (strip?.kind !== "role") throw new Error("expected the role strip");
		expect(strip.chips.every(chip => chip.action === "assign" || chip.action === "unassign")).toBe(true);
		hub.dispose();
	});

	test("a refused fallback write keeps the picker open and says the chain is unchanged", () => {
		const { hub, press, openRole } = createHub({
			roles: { default: "test/chat-a" },
			callbacks: { onFallbackChainChange: () => false },
		});
		openRole("default");
		press("f");
		expect(hub.assigning).toEqual({ kind: "fallback", role: "default", index: null });
		press(ENTER);
		expect(hub.assigning).toEqual({ kind: "fallback", role: "default", index: null });
		expect(hub.judgeWarning()).toBe("Fallback chain was not saved; the previous chain is unchanged.");
		hub.dispose();
	});
});

describe("model hub native Judge routes", () => {
	test("Judge refuses a model without a native route and keeps the pick open", () => {
		const { hub, calls, press, openRole } = createHub();
		openRole("judge");
		press(ENTER); // pick a model for Judge
		expect(hub.assigning).toEqual({ kind: "role", role: "judge" });
		press(ENTER);
		expect(calls).toEqual([]);
		expect(hub.assigning).toEqual({ kind: "role", role: "judge" });
		expect(hub.judgeWarning()).toContain("uses non-native API 'ollama-chat'");
		hub.dispose();
	});

	test("Ctrl+R declares the protocol and root; Ctrl+T tests the draft without saving it", async () => {
		const saved: string[] = [];
		const tests: NativeJudgeRouteTest[] = [];
		const { hub, calls, press, openRole } = createHub({
			roles: { judge: "test/chat-a" },
			callbacks: {
				onSaveNativeRoute: async (model, api, baseUrl) => {
					saved.push(`${model.provider}/${model.id} ${api} ${baseUrl}`);
					return nativeJudge(model.provider, model.id);
				},
				onTestNativeRoute: async request => {
					tests.push(request);
					return { ok: false, message: "HTTP 403: the key may not use this model" };
				},
			},
		});
		openRole("judge");
		expect(hub.judgeWarning()).toContain("Set its native protocol and base URL with Ctrl+R in Global");
		press(CTRL_R);
		expect(hub.nativeEditor?.field.kind).toBe("select");
		hub.handleEvent({ type: "activate", item: "openrouter-decisions" });
		const field = hub.nativeEditor?.field;
		expect(field?.kind).toBe("text");
		expect(field?.label).toContain("Native API base URL");
		hub.paste(ROOT);

		press(CTRL_T);
		await settle();
		expect(tests).toEqual([
			{
				model: chatA,
				route: { provider: "test", id: "chat-a", api: "openrouter-decisions", baseUrl: ROOT },
			},
		]);
		expect(hub.nativeTestStatus()).toEqual({ text: "HTTP 403: the key may not use this model", style: "error" });
		expect(saved).toEqual([]);

		press(ENTER);
		await settle();
		expect(saved).toEqual([`test/chat-a openrouter-decisions ${ROOT}`]);
		expect(hub.nativeEditor).toBeNull();
		// Saving metadata assigns nothing.
		expect(calls).toEqual([]);
		hub.dispose();
	});

	test("an invalid root stays a field error and nothing is saved", () => {
		let saves = 0;
		const { hub, press, openRole } = createHub({
			roles: { judge: "test/chat-a" },
			callbacks: {
				onSaveNativeRoute: async model => {
					saves++;
					return model;
				},
			},
		});
		openRole("judge");
		press(CTRL_R);
		hub.handleEvent({ type: "activate", item: "openrouter-decisions" });
		hub.paste(`${ROOT}/decisions`);
		press(ENTER);
		expect(hub.nativeEditor?.field.error).toBe(
			"Enter the endpoint root, not the full native judgment operation URL.",
		);
		expect(saves).toBe(0);
		press("\x1b");
		expect(hub.nativeEditor).toBeNull();
		hub.dispose();
	});

	test("native routes are Global metadata: Ctrl+R explains, Ctrl+N stays inert in Session", () => {
		const { hub, press, openRole } = createHub({
			roles: { judge: "test/chat-a" },
			initialScope: "session",
			callbacks: {
				onSaveNativeRoute: async model => model,
				onCreateNativeJudgeRoute: async draft => nativeJudge(draft.provider, draft.id),
			},
		});
		openRole("judge");
		press(CTRL_N);
		expect(hub.nativeEditor).toBeNull();
		press(CTRL_R);
		expect(hub.nativeEditor).toBeNull();
		expect(hub.judgeWarning()).toContain("Native routes are Global provider metadata");
		hub.dispose();
	});

	test("Ctrl+N declares a model step by step, stores its masked token, then waits for an explicit pick", async () => {
		const drafts: unknown[] = [];
		const credentials: string[] = [];
		const created = nativeJudge("acme", "judge-1");
		const { hub, calls, press, openRole } = createHub({
			callbacks: {
				onCreateNativeJudgeRoute: async draft => {
					drafts.push(draft);
					return created;
				},
				onSaveNativeJudgeCredential: async (model, credential) =>
					void credentials.push(`${model.provider} ${credential.token}`),
			},
		});
		openRole("judge");
		press(CTRL_N);
		expect(hub.nativeEditor?.kind).toBe("create");
		press(ENTER);
		expect(hub.nativeEditor?.field.error).toBe("A value is required.");
		hub.paste("acme");
		press(ENTER);
		hub.paste("judge-1");
		press(ENTER);
		hub.handleEvent({ type: "activate", item: "openrouter-decisions" });
		hub.paste(ROOT);
		press(ENTER); // root
		press(ENTER); // no request model ID
		press(ENTER); // no expected response model ID
		hub.paste("sk-secret");
		const token = hub.nativeEditor?.field;
		if (token?.kind !== "text") throw new Error("expected the token field");
		expect(shownLine(token).text).toBe("•••••••••");
		press(ENTER);
		await settle();

		expect(drafts).toEqual([{ provider: "acme", id: "judge-1", api: "openrouter-decisions", baseUrl: ROOT }]);
		expect(credentials).toEqual(["acme sk-secret"]);
		expect(hub.nativeEditor).toBeNull();
		// Back in the Judge pick with the new model selected, nothing assigned yet.
		expect(hub.assigning).toEqual({ kind: "role", role: "judge" });
		expect(hub.browser.selected()?.selector).toBe("acme/judge-1");
		expect(calls).toEqual([]);
		expect(hub.judgeWarning()).toContain("Native Judge metadata is saved, but this provider is unavailable");

		press(ENTER);
		expect(calls).toEqual(["assign global judge=acme/judge-1:inherit (openrouter-decisions)"]);
		hub.dispose();
	});

	test("a credential failure keeps the saved metadata and retries only the credential", async () => {
		let creates = 0;
		let failures = 1;
		const { hub, press, openRole } = createHub({
			callbacks: {
				onCreateNativeJudgeRoute: async draft => {
					creates++;
					return nativeJudge(draft.provider, draft.id);
				},
				onSaveNativeJudgeCredential: async () => {
					if (failures-- > 0) throw new Error("store rejected sk-secret");
				},
			},
		});
		openRole("judge");
		press(CTRL_N);
		for (const value of ["acme", "judge-1"]) {
			hub.paste(value);
			press(ENTER);
		}
		hub.handleEvent({ type: "activate", item: "openrouter-decisions" });
		hub.paste(ROOT);
		press(ENTER);
		press(ENTER);
		press(ENTER);
		hub.paste("sk-secret");
		press(ENTER);
		await settle();
		const editor = hub.nativeEditor;
		if (!editor) throw new Error("expected the form to stay open");
		expect(editor.field.error).toStartWith(
			"Native Judge metadata was saved, but credential storage did not complete.",
		);
		// The store's message can echo the secret: it is never shown.
		expect(editor.field.error).not.toContain("sk-secret");
		expect(nativeEditorSubmitLabel(editor)).toBe("Retry credentials");

		press(ENTER); // retry with the token still in the field
		await settle();
		expect(creates).toBe(1);
		expect(hub.nativeEditor).toBeNull();
		hub.dispose();
	});
});
