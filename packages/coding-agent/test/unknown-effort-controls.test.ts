import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Effort, streamSimple, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { toSessionScopedModels } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AUTO_THINKING, resolveTaskEffortLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const requests: Record<string, unknown>[] = [];
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const body = await request.json();
		if (!isRecord(body)) return new Response("Expected object", { status: 400 });
		requests.push(body);
		const chunk = { id: "chatcmpl-session-loopback", object: "chat.completion.chunk", created: 0, model: body.model };
		return new Response(
			[
				{ ...chunk, choices: [{ index: 0, delta: { content: "ok" } }] },
				{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("") + "data: [DONE]\n\n",
			{
				headers: { "content-type": "text/event-stream" },
			},
		);
	},
});
afterAll(() => server.stop(true));
afterEach(() => vi.restoreAllMocks());

const loopbackFetch: FetchImpl = Object.assign(
	async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== `http://127.0.0.1:${server.port}`)
			throw new Error("Non-loopback request forbidden in effort smoke");
		return fetch(input, init);
	},
	{ preconnect: fetch.preconnect },
);

function unknown(id: string, reasoning = false) {
	return buildModel({
		id,
		name: id,
		provider: "manual-loopback-sdk",
		api: "openai-completions",
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		reasoning,
		reasoningEffortSupport: "unknown",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 65_536,
	});
}

async function openSession(options: {
	models: Model[];
	settings: Settings;
	thinkingLevel?: ConfiguredThinkingLevel;
	scopedModels?: { model: Model; thinkingLevel?: ThinkingLevel }[];
	model?: Model;
	sessionManager?: SessionManager;
}) {
	const temp = TempDir.createSync("omp-unknown-effort-controls-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("manual-loopback-sdk", "loopback-only");
	const registry = new ModelRegistry(auth, path.join(temp.path(), "models.yml"));
	vi.spyOn(registry, "getAll").mockImplementation(() => options.models);
	vi.spyOn(registry, "getAvailable").mockImplementation(() => options.models);
	vi.spyOn(registry, "find").mockImplementation((provider, id) =>
		options.models.find(model => model.provider === provider && model.id === id),
	);
	try {
		const { session } = await createAgentSession({
			cwd: temp.path(),
			agentDir: temp.path(),
			authStorage: auth,
			modelRegistry: registry,
			settings: options.settings,
			model: options.model,
			thinkingLevel: options.thinkingLevel,
			scopedModels: options.scopedModels,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		// Drive the real agent loop and real provider transport, with the test's
		// isolated authentication and a destination guard instead of live services.
		session.agent.streamFn = (model, context, opts) =>
			streamSimple(model, context, {
				...opts,
				apiKey: "loopback-only",
				fetch: loopbackFetch,
			});
		return {
			session,
			registry,
			async close() {
				await session.dispose();
				auth.close();
				temp.removeSync();
			},
		};
	} catch (error) {
		auth.close();
		temp.removeSync();
		throw error;
	}
}

async function captureAgent(session: AgentSession) {
	const index = requests.length;
	await session.agent.prompt("hello");
	expect(requests.length).toBe(index + 1);
	const assistant = session.agent.state.messages.at(-1);
	expect(assistant).toMatchObject({ role: "assistant", stopReason: "stop" });
	return requests[index]!;
}

describe("unknown effort choices across SDK, session, CLI, roles and cycling", () => {
	for (const reasoning of [false, true]) {
		test(`initial schema default and bare cycle remain conservative with reasoning=${reasoning}`, async () => {
			const models = [unknown("opaque-first", reasoning), unknown("opaque-second", reasoning)];
			const settings = Settings.isolated({});
			expect(settings.isConfigured(cfgDefaultThinkingLevel)).toBe(false);
			const scopedModels = toSessionScopedModels(
				models.map(model => ({ model, explicitThinkingLevel: false })),
				settings,
			);
			expect(scopedModels.map(entry => entry.thinkingLevel)).toEqual([undefined, undefined]);
			const harness = await openSession({ models, settings, model: models[0], scopedModels });
			try {
				expect(harness.session.thinkingLevel).toBeUndefined();
				expect((await captureAgent(harness.session)).reasoning_effort).toBeUndefined();
				await harness.session.cycleModel();
				expect(harness.session.model?.id).toBe("opaque-second");
				expect(harness.session.thinkingLevel).toBeUndefined();
				expect((await captureAgent(harness.session)).reasoning_effort).toBeUndefined();
				for (const effort of STANDARD_EFFORTS) {
					harness.session.setThinkingLevel(effort);
					expect(harness.session.thinkingLevel).toBe(effort);
					expect(resolveTaskEffortLevel(models[1], effort)).toBe(effort);
					expect((await captureAgent(harness.session)).reasoning_effort).toBe(effort);
				}
				harness.session.setThinkingLevel(AUTO_THINKING);
				expect(harness.session.thinkingLevel).toBeUndefined();
				expect((await captureAgent(harness.session)).reasoning_effort).toBeUndefined();
			} finally {
				await harness.close();
			}
		}, 20_000);
	}

	test("a fresh transcript does not start sending schema effort to an unknown model", async () => {
		const model = unknown("opaque-chat");
		const settings = Settings.isolated({ modelRoleStorage: "session" });
		const harness = await openSession({ models: [model], model, settings });
		try {
			expect(await harness.session.newSession()).toBe(true);
			expect((await captureAgent(harness.session)).reasoning_effort).toBeUndefined();
			cfgDefaultThinkingLevel.set(settings, Effort.Max);
			expect(await harness.session.newSession()).toBe(true);
			expect((await captureAgent(harness.session)).reasoning_effort).toBe(Effort.Max);
		} finally {
			await harness.close();
		}
	}, 20_000);

	test("authored default effort opts in, unlike the schema default", async () => {
		const model = unknown("opaque-chat");
		const settings = Settings.isolated({});
		cfgDefaultThinkingLevel.set(settings, Effort.Max);
		const scoped = toSessionScopedModels([{ model, explicitThinkingLevel: false }], settings);
		expect(scoped[0]?.thinkingLevel).toBe(Effort.Max);
		const harness = await openSession({ models: [model], model, settings });
		try {
			expect(harness.session.thinkingLevel).toBe(Effort.Max);
			expect((await captureAgent(harness.session)).reasoning_effort).toBe(Effort.Max);
		} finally {
			await harness.close();
		}
	}, 20_000);

	test("explicit role :max survives session reload and produces a real max request", async () => {
		const model = unknown("opaque-chat", true);
		const settings = Settings.isolated({});
		settings.setModelRole("default", `${model.provider}/${model.id}:max`, { preserveRuntime: true });
		const manager = SessionManager.inMemory();
		let harness = await openSession({ models: [model], settings, sessionManager: manager });
		try {
			expect(harness.session.thinkingLevel).toBe(Effort.Max);
			expect((await captureAgent(harness.session)).reasoning_effort).toBe(Effort.Max);
			harness.session.setThinkingLevel(Effort.Max);
		} finally {
			await harness.close();
		}
		harness = await openSession({ models: [model], settings, sessionManager: manager });
		try {
			expect(harness.session.thinkingLevel).toBe(Effort.Max);
			expect((await captureAgent(harness.session)).reasoning_effort).toBe(Effort.Max);
		} finally {
			await harness.close();
		}
	}, 20_000);

	test("CLI :max and an explicit task max remain exact manual choices", async () => {
		const model = unknown("opaque-chat");
		const settings = Settings.isolated({});
		const harness = await openSession({ models: [model], model, settings });
		try {
			const cli = resolveCliModel({
				cliModel: `${model.provider}/${model.id}:max`,
				settings,
				modelRegistry: harness.registry,
			});
			expect(cli.error).toBeUndefined();
			expect(cli.thinkingLevel).toBe(Effort.Max);
			harness.session.setThinkingLevel(cli.thinkingLevel);
			expect((await captureAgent(harness.session)).reasoning_effort).toBe(Effort.Max);
			expect(() => resolveTaskEffortLevel(model, Effort.Max, Effort.High)).toThrow(
				/exceeds the session.s effort ceiling/,
			);
		} finally {
			await harness.close();
		}
	}, 20_000);
});
