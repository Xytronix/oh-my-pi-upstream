import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import {
	getMnemopiSessionState,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { withMnemopiInferenceSession } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const SESSION_ID = "recall-features-session";
const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

function startSession(
	overrides: Record<string, unknown>,
	embeddings?: { gateway: "bifrost"; apiUrl?: string },
): { state: MnemopiSessionState; tools: ToolSession } {
	const dir = TempDir.createSync("@mnemopi-recall-features-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	const config = loadMnemopiConfig(settings, dir.path());
	if (embeddings) {
		config.providerOptions = { ...config.providerOptions, embeddings };
	}
	const state = new MnemopiSessionState({
		sessionId: SESSION_ID,
		config,
		session: {
			sessionId: SESSION_ID,
			settings,
			getInferenceSessionContext: async () => ({ id: SESSION_ID, projectId: "memory-project", agent: "Main" }),
			modelRegistry: {
				getAll: () => [],
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: { getEntries: () => [], getCwd: () => dir.path() } as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(state.session as never, state);
	states.push(state);
	const tools = {
		cwd: dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => SESSION_ID,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => state,
	} as unknown as ToolSession;
	return { state, tools };
}

async function retain(tools: ToolSession, ...contents: string[]): Promise<void> {
	await MemoryRetainTool.createIf(tools)!.execute("retain", { items: contents.map(content => ({ content })) });
}

async function recallText(tools: ToolSession, query: string): Promise<string> {
	const [block] = (await MemoryRecallTool.createIf(tools)!.execute("recall", { query })).content;
	if (block?.type !== "text") throw new Error("memory recall returned no text block");
	return block.text;
}

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose();
	for (const dir of dirs.splice(0)) await dir.remove();
});

it.each([false, true])("follows graph-linked memories only with polyphonic recall (%s)", async polyphonicRecall => {
	const { tools } = startSession({ "mnemopi.polyphonicRecall": polyphonicRecall, "mnemopi.proactiveLinking": true });
	const owner = "Alice owns the durable launch checklist";
	const linked = "The durable launch checklist lives in the Notion workspace";
	await retain(tools, owner, linked);
	const text = await recallText(tools, "Alice");
	expect(text).toContain(owner);
	if (polyphonicRecall) expect(text).toContain(linked);
	else expect(text).not.toContain("Notion workspace");
});

it.each([false, true])("only enhanced recall uses the per-instance query cache (%s)", async enhancedRecall => {
	const { state, tools } = startSession({ "mnemopi.enhancedRecall": enhancedRecall });
	await retain(tools, "The deploy runbook lives in the ops wiki");
	const memory = state.getScopedRecallTargets()[0].memory;
	// Each recall bumps the row's recall count; a cache hit replays the first recall's
	// results, recorded before that bump, while a fresh ranking reads the bumped count.
	const counts: number[] = [];
	for (let i = 0; i < 2; i++) {
		const [hit] = await memory.recallEnhanced("deploy runbook", 5);
		counts.push(Number(hit?.recall_count));
	}
	expect(counts).toEqual(enhancedRecall ? [0, 0] : [0, 1]);
});

describe("mnemopi gateway requester context", () => {
	it.each([
		{ apiUrl: "https://gateway.example/bf/v1", gateway: "bifrost" },
		{ apiUrl: "https://gateway.example/nearby/v1", gateway: undefined },
	])("recognizes only a configured gateway root ($apiUrl)", async ({ apiUrl, gateway }) => {
		const { state } = startSession({
			"mnemopi.embeddingApiUrl": apiUrl,
			"mnemopi.embeddingModel": "embedding-not-in-catalog",
		});
		state.session.modelRegistry.getAll = () => [
			{
				...getBundledModel("deepinfra", "hexgrad/Kokoro-82M"),
				gateway: "bifrost",
				baseUrl: "https://gateway.example/bf/v1",
			},
		];
		await mnemopiBackend.start({
			session: state.session,
			settings: state.session.settings,
			modelRegistry: state.session.modelRegistry,
			agentDir: state.session.sessionManager.getCwd(),
			taskDepth: 0,
		});
		const active = getMnemopiSessionState(state.session);
		if (!active) throw new Error("expected the session memory backend to start");
		states.push(active);
		expect(active.config.providerOptions.embeddings).toEqual(gateway ? { gateway } : undefined);
	});

	it("uses the child requester for writes through shared parent memory instances", async () => {
		// Banks live on the store worker, so its embedding requests are observed where they land: the
		// gateway headers name the session each write ran for.
		const calls: Array<{ texts: readonly string[]; sessionId?: string; parentId?: string }> = [];
		using server = Bun.serve({
			port: 0,
			async fetch(request) {
				const { input } = (await request.json()) as { input: string[] };
				calls.push({
					texts: input,
					sessionId: request.headers.get("x-bf-session-id") ?? undefined,
					parentId: request.headers.get("x-bf-lh-parent-session") ?? undefined,
				});
				return Response.json({ data: input.map(() => ({ embedding: [1, 0] })) });
			},
		});
		const { state: parent } = startSession(
			{ "mnemopi.noEmbeddings": false },
			{ gateway: "bifrost", apiUrl: new URL("/v1", server.url).href },
		);
		const child = new MnemopiSessionState({
			sessionId: "memory-child",
			config: parent.config,
			aliasOf: parent,
			session: {
				...parent.session,
				sessionId: "memory-child",
				getInferenceSessionContext: async () => ({
					id: "memory-child",
					parentId: SESSION_ID,
					projectId: "memory-project",
					agent: "MemoryWorker",
				}),
			} as never,
		});
		states.unshift(child);
		setMnemopiSessionState(child.session, child);
		expect(child.memory).toBe(parent.memory);

		await parent.rememberScoped("parent memory", { extract: false });
		const saved = await mnemopiBackend.save!(
			{ session: child.session, cwd: "/work", agentDir: parent.session.sessionManager.getCwd() },
			{ content: "child memory" },
		);
		await parent.memory.flushExtractions();

		expect(saved.stored).toBe(1);
		expect(calls.find(call => call.texts.includes("parent memory"))).toMatchObject({ sessionId: SESSION_ID });
		expect(calls.find(call => call.texts.includes("child memory"))).toMatchObject({
			sessionId: "memory-child",
			parentId: SESSION_ID,
		});
	});
});

describe("mnemopi managed completion correlation", () => {
	it("forwards the scoped child requester and journals gateway attempt IDs with real usage", async () => {
		const model = buildModel({
			id: "memory-model",
			name: "Memory model",
			provider: "bifrost",
			api: "openai-completions",
			baseUrl: "https://gateway.example/v1",
			reasoning: false,
			input: ["text"],
			contextWindow: 8192,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const { state: initial } = startSession({
			"mnemopi.llmMode": "smol",
			modelRoles: { memory: "bifrost/memory-model" },
			"retry.fallbackChains": { memory: [] },
		});
		const cwd = initial.session.sessionManager.getCwd();
		const manager = SessionManager.inMemory(cwd);
		const registry = initial.session.modelRegistry;
		Object.assign(registry, {
			getAll: () => [model],
			getAvailable: () => [model],
			getApiKey: async () => "memory-key",
			resolver: () => async () => "memory-key",
		});
		const session = { ...initial.session, sessionManager: manager } as never;
		await mnemopiBackend.start({
			session,
			settings: initial.session.settings,
			modelRegistry: registry,
			agentDir: cwd,
			taskDepth: 0,
		});
		const state = getMnemopiSessionState(session);
		if (!state) throw new Error("expected the managed memory backend to start");
		states.push(state);
		const complete = state.config.providerOptions.llm;
		if (typeof complete !== "function") throw new Error("expected the managed memory completion callback");
		const message: ai.AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "A durable memory." }],
			timestamp: Date.now(),
			stopReason: "stop",
			usage: {
				input: 2,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			gatewayRequestId: "memory-attempt-2",
			gatewayRequestIds: ["memory-attempt-1", "memory-attempt-2"],
		};
		const completion = spyOn(ai, "completeSimple").mockImplementation(async () => message);
		const inferenceSession = {
			id: "memory-child",
			parentId: SESSION_ID,
			projectId: "memory-project",
			agent: "MemoryWorker",
		};
		try {
			expect(
				await withMnemopiInferenceSession(
					async () => inferenceSession,
					() => complete("Summarize memory"),
				),
			).toBe("A durable memory.");
			expect(completion.mock.calls[0]?.[2]).toMatchObject({ inferenceSession, requestPurpose: "memory" });
			expect(manager.getEntries().find(entry => entry.type === "model_usage")).toMatchObject({
				purpose: "memory",
				usage: { input: 2, output: 1, totalTokens: 3 },
				gatewayRequestId: "memory-attempt-2",
				gatewayRequestIds: ["memory-attempt-1", "memory-attempt-2"],
			});
		} finally {
			completion.mockRestore();
		}
	});
});
