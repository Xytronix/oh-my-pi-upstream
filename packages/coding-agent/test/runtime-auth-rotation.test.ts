import { afterEach, expect, test, vi } from "bun:test";
import { Settings } from "../src/config/settings";
import * as sdk from "../src/sdk";
import { runSubprocess } from "../src/task/executor";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
import { AgentRegistry } from "../src/registry/agent-registry";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { AgentStorage } from "../src/session/agent-storage";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { loadEntriesFromFile } from "../src/session/session-loader";

const directoryEnvKeys = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
afterEach(() => vi.restoreAllMocks());

for (const exhausted of [false, true]) {
	test(
		exhausted
			? "real streamed exhaustion retains both failed child statuses"
			: "real child sessions rotate a streamed auth failure and execute yield",
		async () => {
			const temp = TempDir.createSync("runtime-rotation-");
			const savedEnv = Object.fromEntries(directoryEnvKeys.map(key => [key, process.env[key]]));
			setAgentDir(temp.path());
			const authStorage = createInMemoryAuthStorage();
			const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
			const attempts: string[] = [];
			const authorizations: Array<string | null> = [];
			const foreignRequests: unknown[][] = [];
			const createSession = sdk.createAgentSession;
			vi.spyOn(sdk, "createAgentSession").mockImplementation(options =>
				createSession({
					...options,
					agentDir: temp.path(),
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					rules: [],
				}),
			);
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const body = (await request.json()) as { model: string };
					attempts.push(body.model);
					authorizations.push(request.headers.get("authorization"));
					if (body.model === "first") authStorage.keys.setRuntime("rotation-test", "rotated-fixture-key");
					const failed = exhausted || body.model === "first";
					const events = failed
						? `data: ${JSON.stringify({ error: { code: 401, message: "fixture auth rejected" } })}\n\n`
						: `data: ${JSON.stringify({
								id: "rotation",
								object: "chat.completion.chunk",
								choices: [
									{
										index: 0,
										delta: {
											tool_calls: [
												{
													index: 0,
													id: "yield-fixture",
													type: "function",
													function: { name: "yield", arguments: '{"data":"done"}' },
												},
											],
										},
									},
								],
							})}\n\n` +
							'data: {"id":"rotation","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
					return new Response(events, { headers: { "content-type": "text/event-stream" } });
				},
			});
			vi.spyOn(fetch, "preconnect").mockImplementation(() => {});
			const realFetch = globalThis.fetch;
			const guardedFetch = asGlobalFetch(async (input, init) => {
				const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
				if (new URL(url).origin !== server.url.origin) {
					foreignRequests.push([input, init]);
					throw new Error("Network disabled outside the runtime auth fixture");
				}
				return realFetch(input, init);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(guardedFetch);
			modelRegistry.registerProvider("rotation-test", {
				api: "openai-completions",
				baseUrl: `${server.url.origin}/v1`,
				apiKey: "local-fixture-key",
				models: ["first", "second"].map(id => ({
					id,
					name: id,
					reasoning: false,
					input: ["text" as const],
					contextWindow: 100_000,
					maxTokens: 1024,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				})),
			});
			try {
				const result = await runSubprocess({
					outputSchema: {},
					artifactsDir: temp.path(),
					cwd: temp.path(),
					index: 0,
					id: "RuntimeRotation",
					task: "same assignment",
					agent: {
						name: "task",
						description: "test",
						systemPrompt: "Submit done.",
						source: "bundled",
						tools: ["yield"],
					},
					modelOverride: ["rotation-test/first", "rotation-test/second"],
					modelRegistry,
					authStorage,
					settings: Settings.isolated({
						"retry.modelFallback": true,
						"retry.enabled": true,
						"retry.maxRetries": 0,
						"retry.baseDelayMs": 1,
						"task.agentModelOverrides": { task: ["rotation-test/first", "rotation-test/second"] },
						"compaction.enabled": false,
						"todo.enabled": false,
						"autolearn.enabled": false,
						"features.unexpectedStopDetection": "none",
					}),
					keepAlive: false,
					enableIrc: false,
					enableLsp: false,
					enableMCP: false,
					maxRuntimeMs: 15_000,
				});
				expect(attempts[0]).toBe("first");
				expect(authorizations[0]).toBe("Bearer local-fixture-key");
				expect(attempts[1]).toBe("first");
				expect(authorizations.slice(1).every(value => value === "Bearer rotated-fixture-key")).toBe(true);
				expect([...new Set(attempts)]).toEqual(["first", "second"]);
				expect(attempts.lastIndexOf("first")).toBeLessThan(attempts.indexOf("second"));
				expect(foreignRequests).toEqual([]);
				const originalEntries = await loadEntriesFromFile(temp.join("RuntimeRotation.jsonl"), undefined, {
					throwIfMissing: true,
				});
				// One-shot sessions release in-memory history; the transcript is the durable consumer boundary.
				for (const model of ["first", "second"]) {
					const assistants = originalEntries.flatMap(entry =>
						entry.type === "message" && entry.message.role === "assistant" && entry.message.model === model
							? [entry.message]
							: [],
					);
					expect(
						assistants.every(message => message.provider === "rotation-test" && message.model === model),
					).toBe(true);
					const lastAssistant = assistants.at(-1);
					expect(lastAssistant).toMatchObject({ provider: "rotation-test", model });
					if (model === "first" || exhausted) {
						expect(lastAssistant).toMatchObject({ stopReason: "error", errorStatus: 401 });
						expect(AIError.is(lastAssistant?.errorId, AIError.Flag.AuthFailed)).toBe(true);
					} else {
						expect(
							originalEntries.some(
								entry =>
									entry.type === "message" &&
									entry.message.role === "toolResult" &&
									entry.message.toolName === "yield" &&
									entry.message.isError === false,
							),
						).toBe(true);
					}
				}
				if (exhausted) {
					expect(result.exitCode).toBe(1);
					expect(result.error).toContain("rotation-test/second");
				} else {
					expect(result.exitCode).toBe(0);
					expect(result.output).toBe('"done"');
					expect(result.resolvedModelIsFallback).toBe(true);
				}
				expect(
					originalEntries.some(
						entry =>
							entry.type === "model_change" &&
							entry.model === "rotation-test/second" &&
							entry.role === "fallback" &&
							entry.resolvedModelIsFallback === true,
					),
				).toBe(true);
			} finally {
				server.stop(true);
				authStorage.close();
				AgentStorage.close();
				closeModelCache();
				AgentLifecycleManager.resetGlobalForTests();
				AgentRegistry.resetGlobalForTests();
				for (const key of directoryEnvKeys) {
					if (savedEnv[key] === undefined) {
						delete process.env[key];
						delete Bun.env[key];
					} else {
						process.env[key] = savedEnv[key];
						Bun.env[key] = savedEnv[key];
					}
				}
				__resetDirsFromEnvForTests();
				await temp.remove();
			}
		},
		20_000,
	);
}
