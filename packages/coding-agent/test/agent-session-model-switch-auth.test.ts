import { afterEach, expect, it, spyOn, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { XAI_GROK_BUILD_BASE_URL } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { sonnet, useSessionHarness } from "./helpers/agent-session-9";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// Switching the active model must be synchronous: it may only use the "is a credential
// configured" pre-flight (`hasConfiguredAuth`), never the async key resolver, which can
// block on a command-backed key program or stall on an OAuth refresh.
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());
const to = getBundledModel("anthropic", "claude-sonnet-4-6")!;

function setup(roles: Record<string, string> = {}) {
	const { session, settings } = h.create({ settings: {} });
	for (const role in roles) settings.setModelRole(role, roles[role]);
	return { session, getApiKey: spyOn(h.registry, "getApiKey"), hasAuth: spyOn(h.registry, "hasConfiguredAuth") };
}

async function capturePromptError(session: AgentSession): Promise<Error> {
	try {
		await session.prompt("verify prompt authentication preflight");
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error("Expected prompt authentication preflight to reject with an Error");
	}
	throw new Error("Expected prompt authentication preflight to reject");
}

/** A failed assistant turn attributed to `provider/model`, as replayed history before a switch. */
function failedTurn(provider: string, model: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		stopReason: "error",
		provider,
		model,
		timestamp: Date.now(),
		...overrides,
	} as unknown as AssistantMessage;
}

const refusal = {
	stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
	errorMessage: "Refusal (cyber): Declined.",
} as unknown as Partial<AssistantMessage>;

it.each(["setModel", "setModelTemporary"] as const)(
	"%s switches via the synchronous auth check, not the resolver",
	async method => {
		const { session, getApiKey, hasAuth } = setup();
		await session[method](to);
		expect(session.model?.id).toBe(to.id);
		if (method === "setModel") expect(hasAuth).toHaveBeenCalled();
		expect(getApiKey).not.toHaveBeenCalled();
	},
);

it("cycles role models without invoking the resolver", async () => {
	const { session, getApiKey } = setup({ default: "anthropic/claude-sonnet-4-5", slow: `anthropic/${to.id}` });
	const result = await session.cycleRoleModels(["default", "slow"]);
	expect(result?.role).toBe("slow");
	expect(result?.model.id).toBe(to.id);
	expect(session.model?.id).toBe(to.id);
	expect(getApiKey).not.toHaveBeenCalled();
});

it("rejects the switch synchronously when no credential is configured, without calling the resolver", async () => {
	const { session, getApiKey, hasAuth } = setup();
	hasAuth.mockReturnValue(false);
	await expect(session.setModel(to)).rejects.toThrow(/No API key/);
	expect(session.model?.id).toBe(sonnet().id);
	expect(getApiKey).not.toHaveBeenCalled();
});

it("rejects a Build prompt with an OAuth error before model dispatch", async () => {
	const auth = createInMemoryAuthStorage();
	h.defer(() => auth.close());
	auth.keys.setRuntime("xai", "unrelated-api-key");
	const registry = new ModelRegistry(auth, h.dir.join("build-models.yml"));
	let modelDispatches = 0;
	const { session } = h.create({
		settings: {},
		modelRegistry: registry,
		model: buildModel({
			api: "openai-responses",
			provider: "xai-grok-build",
			id: "grok-4.5",
			name: "Grok 4.5",
			baseUrl: XAI_GROK_BUILD_BASE_URL,
			contextWindow: 500_000,
			maxTokens: 32_768,
			input: ["text", "image"],
			reasoning: true,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}),
		streamFn: () => {
			modelDispatches++;
			throw new Error("Build prompt unexpectedly reached model dispatch");
		},
	});
	const getApiKey = spyOn(registry, "getApiKey");
	const agentPrompt = spyOn(session.agent, "prompt");

	const error = await capturePromptError(session);

	expect(getApiKey).toHaveBeenCalled();
	expect(error).toBeInstanceOf(AIError.MissingApiKeyError);
	expect(error.message).toBe("No OAuth credential for provider: xai-grok-build. Run /login.");
	expect(AIError.is(AIError.classify(error), AIError.Flag.AuthFailed)).toBe(true);
	expect(agentPrompt).not.toHaveBeenCalled();
	expect(modelDispatches).toBe(0);
});

it("retains the generic missing-key error for regular providers", async () => {
	const { session, getApiKey } = setup();
	getApiKey.mockResolvedValue(undefined);

	const error = await capturePromptError(session);

	expect(getApiKey).toHaveBeenCalled();
	expect(error).not.toBeInstanceOf(AIError.MissingApiKeyError);
	expect(error.message).toBe(
		`No API key found for anthropic.\n\nUse /login, set an API key environment variable, or create ${getAgentDbPath()}`,
	);
});

it("appends a refusal-attribution note when switching models after a foreign refusal (fork)", async () => {
	const { session } = setup();
	session.agent.state.messages.push(failedTurn("anthropic", "claude-opus-4-6", refusal));
	await session.setModel(to);
	const last = session.agent.state.messages.at(-1);
	expect(last?.role).toBe("developer");
	const text =
		last?.role === "developer" && Array.isArray(last.content)
			? last.content
					.filter((c): c is { type: "text"; text: string } => typeof c !== "string" && c.type === "text")
					.map(c => c.text)
					.join("")
			: "";
	expect(text).toContain("anthropic/claude-opus-4-6");
	expect(text).toContain("not your verdict");
});

it.each([
	["a same-model refusal replay", failedTurn("anthropic", "claude-sonnet-4-6", refusal)],
	[
		"a transport error from another model",
		failedTurn("openai-codex", "gpt-5.6", { errorMessage: "websocket closed (1000)" }),
	],
])("skips the attribution note for %s (fork)", async (_label, message) => {
	const { session } = setup();
	session.agent.state.messages.push(message);
	await session.setModel(to);
	expect(session.agent.state.messages.some(m => m.role === "developer")).toBe(false);
});
