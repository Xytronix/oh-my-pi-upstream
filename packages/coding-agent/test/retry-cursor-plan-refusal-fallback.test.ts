/**
 * A gateway relaying Cursor's plan gate (`ERROR_RATE_LIMITED_CHANGEABLE`) refuses
 * one model under the account's plan, not the gateway or every Cursor model. The
 * refused selector must stay out of the fallback chain long enough that the next
 * primary failure does not walk straight back into it, while a sibling Cursor
 * model on the same gateway keeps serving.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";

const GATEWAY = "relay-gw";
const QUOTA = "429 Too many requests: your account's usage limit was reached";
const PLAN_REFUSAL =
	'Connect error resource_exhausted: Error [details: aiserver.v1.ErrorDetails: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Model unavailable on Start","detail":"Start includes Composer 2.5 with fixed settings. Switch to an included model to continue.","isRetryable":false}}]';

function gatewayModel(id: string) {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	};
}

describe("relayed Cursor plan refusals park only the refused selector", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-cursor-plan-fallback-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		modelRegistry.registerProvider(GATEWAY, {
			baseUrl: "https://gateway.example.invalid/v1",
			api: "openai-completions",
			apiKey: "gateway-literal-key",
			models: [gatewayModel("cursor-grok-4.6"), gatewayModel("cursor-composer-2.5")],
		});
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	beforeEach(() => modelRegistry.clearSuppressedSelectors());

	afterEach(async () => {
		setSystemTime();
		if (session) {
			await session.dispose();
			session = undefined;
		}
		vi.restoreAllMocks();
	});

	const REFUSED = `${GATEWAY}/cursor-grok-4.6`;
	const INCLUDED = `${GATEWAY}/cursor-composer-2.5`;

	/** Starts a session whose primary fails with QUOTA, REFUSED with the plan gate, and INCLUDED serves. */
	function startSession(primaryModel: Model<Api>, chain: string[]): string[] {
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const requested: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				const selector = `${model.provider}/${model.id}`;
				requested.push(selector);
				if (selector === REFUSED) mock.push({ throw: PLAN_REFUSAL });
				else if (selector === primary) mock.push({ throw: QUOTA });
				else mock.push({ content: ["Recovered"] });
				return mock.stream(model, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.fallbackChains": { default: chain },
		} as never);
		settings.setModelRole("default", primary);
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		return requested;
	}

	async function promptAfter(elapsedMs: number, text: string): Promise<void> {
		if (elapsedMs > 0) setSystemTime(new Date(Date.now() + elapsedMs));
		await session!.prompt(text);
		await session!.waitForIdle();
	}

	const activeSelector = () => `${session!.model?.provider}/${session!.model?.id}`;
	const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

	it("skips the refused Cursor model on the next fallback walk but keeps another Cursor model", async () => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const requested = startSession(primaryModel, [REFUSED, INCLUDED]);

		await promptAfter(0, "Keep working");
		// The plan refusal fails over at once instead of being held as a blip.
		expect(requested).toEqual([primary, REFUSED, INCLUDED]);
		expect(activeSelector()).toBe(INCLUDED);
		expect(modelRegistry.isSelectorSuppressed(INCLUDED)).toBe(false);

		// Hours later the primary's quota window has ended and it fails again;
		// the fallback walk must not re-enter the refused selector.
		requested.length = 0;
		await promptAfter(TWO_HOURS_MS, "Keep going");
		expect(requested).not.toContain(REFUSED);
		expect(requested.at(-1)).toBe(INCLUDED);
		expect(activeSelector()).toBe(INCLUDED);
	});

	it("does not restore a refused primary once a short rate-limit window would have ended", async () => {
		const refusedModel = modelRegistry.find(GATEWAY, "cursor-grok-4.6")!;
		const requested = startSession(refusedModel, [INCLUDED]);

		await promptAfter(0, "Keep working");
		expect(requested).toEqual([REFUSED, INCLUDED]);

		requested.length = 0;
		await promptAfter(TWO_HOURS_MS, "Keep going");
		expect(requested).toEqual([INCLUDED]);
		expect(activeSelector()).toBe(INCLUDED);
	});
});
