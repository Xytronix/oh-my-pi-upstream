import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { obfuscateProviderStream } from "@oh-my-pi/pi-coding-agent/secrets/provider-stream";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real RPC mode and AgentSession behind the session's secret redaction, with a retry
// budget and a fallback chain that could resend the prompt. The first request fails
// the way Codex reports a prompt-policy denial (a 502 stamped as a provider-policy
// refusal) and carries a registered secret in its error text; any later request
// answers "resent", which a terminal denial must never reach. Keep the constants
// in sync with test/rpc-provider-policy.test.ts.
const POLICY_SECRET = "policy-fixture-secret-0123456789";
const POLICY_TEXT = `Codex error event: Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt. (request ${POLICY_SECRET})`;

const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const obfuscator = new SecretObfuscator([{ type: "plain", content: POLICY_SECRET }], "Q".repeat(43));
let requests = 0;

function denial(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		stopDetails: { type: "refusal", category: "provider_policy" },
		errorMessage: POLICY_TEXT,
		errorStatus: 502,
		errorId: AIError.create(AIError.Flag.ContentBlocked),
		timestamp: Date.now(),
	};
}

function resent(): AssistantMessage {
	const { stopDetails: _details, errorMessage: _message, errorStatus: _status, errorId: _id, ...base } = denial();
	return { ...base, stopReason: "stop", content: [{ type: "text", text: "resent" }] };
}

const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
	streamFn: () => {
		const inner = new AssistantMessageEventStream();
		const first = requests++ === 0;
		queueMicrotask(() => {
			if (first) inner.push({ type: "error", reason: "error", error: denial() });
			else inner.push({ type: "done", reason: "stop", message: resent() });
		});
		return obfuscator.withOutputRedaction(() => obfuscateProviderStream(obfuscator, inner));
	},
});
const settings = Settings.isolated({
	"compaction.enabled": false,
	"retry.enabled": true,
	"retry.maxRetries": 3,
	"retry.baseDelayMs": 1,
	"retry.modelFallback": true,
	"retry.fallbackChains": { default: ["anthropic/claude-haiku-4-5"] },
});
settings.setModelRole("default", "anthropic/claude-sonnet-4-5");
const session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(cwd), settings, modelRegistry });
await runRpcMode(session);
