/**
 * A dropped socket or a 503 is not evidence that a model is unavailable. Before
 * `retry.transientFallbackAfter` the session consulted the fallback chain on the
 * first transient failure, so a task silently changed hands for a blip the next
 * attempt cleared — and the cooldown published alongside the switch made sibling
 * subagents sharing the registry fail preflight on a healthy model.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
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

const TRANSIENT = "overloaded_error: provider returned error 503";
const QUOTA = "429 Too many requests: your account's usage limit was reached";

describe("transient failures hold the model before the fallback chain", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-transient-hold-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	beforeEach(() => modelRegistry.clearSuppressedSelectors());

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		vi.restoreAllMocks();
	});

	function buildSession(options: { failures: number; error: string; transientFallbackAfter?: number }): {
		requested: string[];
		primary: string;
		fallback: string;
	} {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
		const requested: string[] = [];
		const mock = createMockModel();
		let failuresLeft = options.failures;

		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				const selector = `${model.provider}/${model.id}`;
				requested.push(selector);
				if (selector === primary && failuresLeft > 0) {
					failuresLeft -= 1;
					mock.push({ throw: options.error });
				} else {
					mock.push({ content: ["Recovered"] });
				}
				return mock.stream(model, context, streamOptions);
			},
		});

		const values: Record<string, unknown> = {
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.fallbackChains": { default: [fallback] },
		};
		if (options.transientFallbackAfter !== undefined) {
			values["retry.transientFallbackAfter"] = options.transientFallbackAfter;
		}
		const settings = Settings.isolated(values as never);
		settings.setModelRole("default", primary);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		return { requested, primary, fallback };
	}

	it("retries the same model instead of switching on a transient failure", async () => {
		const suppress = vi.spyOn(modelRegistry, "suppressSelector");
		const { requested, primary } = buildSession({ failures: 2, error: TRANSIENT });

		await session!.prompt("Keep working");
		await session!.waitForIdle();

		expect(requested).toEqual([primary, primary, primary]);
		expect(`${session!.model?.provider}/${session!.model?.id}`).toBe(primary);
		// A blip that never produced a switch must not advertise the model as
		// unavailable: sibling subagents share this registry.
		expect(suppress).not.toHaveBeenCalled();
	});

	it("still falls over once the transient allowance is spent", async () => {
		const { requested, primary, fallback } = buildSession({ failures: 5, error: TRANSIENT });

		await session!.prompt("Keep working");
		await session!.waitForIdle();

		expect(requested.slice(0, 3)).toEqual([primary, primary, primary]);
		expect(requested).toContain(fallback);
		expect(`${session!.model?.provider}/${session!.model?.id}`).toBe(fallback);
	});

	it("fails over immediately on a usage limit, which no retry can clear", async () => {
		const { requested, primary, fallback } = buildSession({ failures: 5, error: QUOTA });

		await session!.prompt("Keep working");
		await session!.waitForIdle();

		expect(requested[0]).toBe(primary);
		expect(requested[1]).toBe(fallback);
	});

	it("restores immediate switching at zero", async () => {
		const { requested, primary, fallback } = buildSession({
			failures: 5,
			error: TRANSIENT,
			transientFallbackAfter: 0,
		});

		await session!.prompt("Keep working");
		await session!.waitForIdle();

		expect(requested[0]).toBe(primary);
		expect(requested[1]).toBe(fallback);
	});
});
