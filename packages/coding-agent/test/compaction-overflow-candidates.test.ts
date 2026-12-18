import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const REQUEST_TOKENS = 220;

function modelWithWindow(base: Model, id: string, contextWindow: number): Model {
	return {
		...base,
		id,
		contextWindow,
		remoteCompaction: { ...base.remoteCompaction, enabled: true },
	};
}

function assistantMessage(model: Model, text: string, contextTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: contextTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: contextTokens,
			contextTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function nativeOverflow(): compactionModule.NativeCompactionError {
	return new compactionModule.NativeCompactionError(new AIError.ProviderHttpError("prompt is too long", 400));
}

async function createSession(options: {
	windows: { same: number; tooSmall: number; fitting?: number };
	measurement?: number;
}): Promise<{
	session: AgentSession;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	models: { primary: Model; same: Model; tooSmall: Model; fitting?: Model };
}> {
	const base = getBundledModel("openai", "gpt-5");
	if (!base) throw new Error("Expected bundled compaction model");
	const primary = modelWithWindow(base, "overflow-primary", 100);
	const same = modelWithWindow(base, "overflow-same-window", options.windows.same);
	const tooSmall = modelWithWindow(base, "overflow-too-small", options.windows.tooSmall);
	const fitting =
		options.windows.fitting === undefined
			? undefined
			: modelWithWindow(base, "overflow-fitting", options.windows.fitting);
	const availableModels = [primary, same, tooSmall, ...(fitting ? [fitting] : [])];

	const settings = Settings.isolated({
		"compaction.autoContinue": false,
		"compaction.keepRecentTokens": 1,
		"compaction.methodOrder": ["remote"],
	});
	settings.setModelRole("smol", `${same.provider}/${same.id}`);
	settings.setModelRole("slow", `${tooSmall.provider}/${tooSmall.id}`);
	if (fitting) settings.setModelRole("vision", `${fitting.provider}/${fitting.id}`);

	const agent = new Agent({
		initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
	});
	const sessionManager = SessionManager.inMemory();
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime(primary.provider, "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(availableModels);

	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
	session.subscribe(() => {});
	const measurement = options.measurement ?? REQUEST_TOKENS;
	for (const [userText, assistantText] of [
		["first question", "first answer"],
		["second question", "second answer"],
	] as const) {
		const user = { role: "user" as const, content: userText, timestamp: Date.now() };
		const assistant = assistantMessage(primary, assistantText, measurement);
		agent.appendMessage(user);
		sessionManager.appendMessage(user);
		agent.appendMessage(assistant);
		sessionManager.appendMessage(assistant);
	}

	return { session, authStorage, modelRegistry, models: { primary, same, tooSmall, fitting } };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compaction overflow candidate selection", () => {
	it("skips every remaining window that cannot hold the measured overflow request", async () => {
		const { session, authStorage, models } = await createSession({
			windows: { same: 100, tooSmall: 200 },
		});
		const attemptedModels: string[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (_preparation, model) => {
			attemptedModels.push(model.id);
			throw nativeOverflow();
		});

		try {
			const error = await session.compact().catch(error => error);
			expect(error).toBeInstanceOf(compactionModule.NativeCompactionError);
			expect((error as Error).message).toContain("prompt is too long");
			// A manual pass falls back from the configured remote method to soft summarization; each
			// method's chain tries the primary once and skips every window too small for the request.
			expect(attemptedModels).toEqual([models.primary.id, models.primary.id]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("keeps a candidate whose usable window holds the measured request", async () => {
		const { session, authStorage, models } = await createSession({
			windows: { same: 100, tooSmall: 200, fitting: 300 },
		});
		const fitting = models.fitting;
		if (!fitting) throw new Error("Expected a fitting candidate in this fixture");
		const attemptedModels: string[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			attemptedModels.push(model.id);
			if (model.id === models.primary.id) throw nativeOverflow();
			if (model.id !== fitting.id) throw new Error(`Unexpected model ${model.id}`);
			return {
				summary: "fitting summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			};
		});

		try {
			const result = await session.compact();
			expect(result.summary).toBe("fitting summary");
			expect(attemptedModels).toEqual([models.primary.id, fitting.id]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("still advances to a same-window sibling after a transient native failure", async () => {
		const { session, authStorage, models } = await createSession({
			windows: { same: 100, tooSmall: 200 },
		});
		const attemptedModels: string[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			attemptedModels.push(model.id);
			if (model.id === models.primary.id) {
				throw new compactionModule.NativeCompactionError(
					new AIError.ProviderHttpError("temporary compaction backend failure", 503),
				);
			}
			if (model.id !== models.same.id) throw new Error(`Unexpected model ${model.id}`);
			return {
				summary: "transient fallback summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			};
		});

		try {
			const result = await session.compact();
			expect(result.summary).toBe("transient fallback summary");
			expect(attemptedModels).toEqual([models.primary.id, models.same.id]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});
});
