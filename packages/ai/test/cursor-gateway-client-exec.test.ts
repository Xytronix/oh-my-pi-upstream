import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as http2 from "node:http2";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { argumentJsonSuffix } from "@oh-my-pi/pi-ai/providers/cursor";
import {
	AgentClientMessageSchema,
	type AgentRunRequest,
	type AgentServerMessage,
	AgentServerMessageSchema,
	type ExecClientMessage,
	McpArgsSchema,
	type McpToolDefinition,
	RequestContextArgsSchema,
	ToolRequestsListedUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, decodeJsonValue, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

function frame(data: Uint8Array): Buffer {
	const framed = Buffer.alloc(5 + data.length);
	framed.writeUInt32BE(data.length, 1);
	framed.set(data, 5);
	return framed;
}

function serverFrame(message: AgentServerMessage["message"]): Buffer {
	return frame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message })));
}

const chatResponseSchema = type({
	choices: type({
		"finish_reason?": "string | null",
		"message?": { "tool_calls?": "unknown[]", "content?": "string | null" },
		"delta?": {
			"content?": "string | null",
			"tool_calls?": type({
				"id?": "string",
				"function?": { "name?": "string", "arguments?": "string" },
			}).array(),
		},
	}).array(),
});

interface ServedRun {
	request: AgentRunRequest;
	allowedTools: http2.IncomingHttpHeaders[string];
	advertised: McpToolDefinition[];
	execReplies: ExecClientMessage[];
	cancelled: boolean;
	closed: Promise<void>;
}

async function chatChoices(response: Response, stream: boolean) {
	if (!stream) {
		const body = chatResponseSchema.assert(await response.json());
		return body.choices;
	}
	return (await response.text())
		.split("\n")
		.filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
		.flatMap(line => {
			const payload = chatResponseSchema.assert(JSON.parse(line.slice(6)));
			return payload.choices;
		});
}

function finished(text: string): Buffer {
	return Buffer.concat([
		serverFrame({
			case: "interactionUpdate",
			value: { message: { case: "textDelta", value: { text } } },
		}),
		serverFrame({
			case: "interactionUpdate",
			value: { message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, { outputTokens: 31n }) } },
		}),
	]);
}

// Real gateway JSON/SSE -> Cursor HTTP/2 -> client tool result -> Cursor resume.
// No fake provider registration or handoff callback: losing clientExecutesTools
// in either gateway branch must fail this consumer-visible round trip.
describe("Cursor gateway client-exec lifecycle", () => {
	it.each([
		{ continuation: "the open Run", restartGateway: false, stream: false },
		{ continuation: "the open Run", restartGateway: false, stream: true },
		{ continuation: "a restarted gateway", restartGateway: true, stream: false },
		{ continuation: "a restarted gateway", restartGateway: true, stream: true },
	])(
		"hands off tools and resumes with the actual result using $continuation (stream=$stream)",
		async ({ stream, restartGateway }) => {
			const runs: ServedRun[] = [];
			const history: Array<{ role: string; id?: string; content: unknown[] }> = [];
			const sessions = new Set<http2.Http2Session>();
			const upstream = http2.createServer();
			upstream.on("session", session => {
				sessions.add(session);
				session.on("close", () => sessions.delete(session));
			});
			upstream.on("stream", (socket: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
				let pending: Buffer = Buffer.alloc(0);
				let remainingBlobs = 0;
				let run: ServedRun | undefined;
				let ended = false;
				const end = () => {
					ended = true;
					socket.end(finished("Delivered."));
				};
				socket.on("data", (chunk: Buffer) => {
					pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
					while (pending.length >= 5) {
						const length = pending.readUInt32BE(1);
						if (pending.length < 5 + length) break;
						const decoded = fromBinary(AgentClientMessageSchema, pending.subarray(5, 5 + length));
						pending = pending.subarray(5 + length);
						if (decoded.message.case === "runRequest") {
							const closed = Promise.withResolvers<void>();
							run = {
								request: decoded.message.value,
								allowedTools: headers["x-cursor-agent-allowed-tools"],
								advertised: [],
								execReplies: [],
								cancelled: false,
								closed: closed.promise,
							};
							const served = run;
							socket.on("close", () => {
								served.cancelled = !ended;
								closed.resolve();
							});
							runs.push(run);
							socket.respond({ ":status": 200, "content-type": "application/connect+proto" });
							socket.write(
								serverFrame({
									case: "execServerMessage",
									value: {
										id: 1,
										execId: "request-context",
										message: { case: "requestContextArgs", value: create(RequestContextArgsSchema, {}) },
									},
								}),
							);
						} else if (decoded.message.case === "kvClientMessage") {
							const result = decoded.message.value.message;
							if (result.case !== "getBlobResult") continue;
							history.push(JSON.parse(Buffer.from(result.value.blobData ?? []).toString()));
							if (--remainingBlobs === 0) end();
						} else if (decoded.message.case === "execClientMessage") {
							if (!run) throw new Error("expected a Run before an exec reply");
							const reply = decoded.message.value;
							if (reply.message.case === "requestContextResult") {
								const result = reply.message.value.result;
								run.advertised = result.case === "success" ? (result.value.requestContext?.tools ?? []) : [];
								if (run === runs[0]) {
									// Keep the Run waiting for the client's real result across HTTP requests.
									socket.write(
										Buffer.concat([
											serverFrame({
												case: "execServerMessage",
												value: {
													id: 7,
													execId: "external-tool",
													message: {
														case: "mcpArgs",
														value: create(McpArgsSchema, {
															name: "send_message",
															toolName: "send_message",
															toolCallId: "call-external-1",
															providerIdentifier: "external-client",
															args: { text: Buffer.from(JSON.stringify("hello")) },
														}),
													},
												},
											}),
											serverFrame({
												case: "interactionUpdate",
												value: {
													message: {
														case: "toolRequestsListed",
														value: create(ToolRequestsListedUpdateSchema, { callCount: 1 }),
													},
												},
											}),
										]),
									);
								} else {
									const ids = run.request.conversationState?.rootPromptMessagesJson ?? [];
									remainingBlobs = ids.length;
									for (const [id, blobId] of ids.entries()) {
										socket.write(
											serverFrame({
												case: "kvServerMessage",
												value: { id, message: { case: "getBlobArgs", value: { blobId } } },
											}),
										);
									}
								}
								continue;
							}
							run.execReplies.push(reply);
							expect(run).toBe(runs[0]);
							expect(reply).toMatchObject({ id: 7, execId: "external-tool", message: { case: "mcpResult" } });
							if (reply.message.case !== "mcpResult") continue;
							const result = reply.message.value.result;
							expect(result.case).toBe("success");
							if (result.case !== "success") continue;
							expect(
								result.value.content
									.map(item => (item.content.case === "text" ? item.content.value.text : ""))
									.join(""),
							).toBe("receipt-42");
							end();
						}
					}
				});
			});
			const listening = Promise.withResolvers<void>();
			upstream.once("error", listening.reject);
			upstream.listen(0, "127.0.0.1", listening.resolve);
			await listening.promise;
			const address = upstream.address();
			if (!address || typeof address === "string") throw new Error("expected TCP address");
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-gateway-"));
			const storage = await AuthStorage.create(path.join(dir, "auth.db"));
			storage.keys.setRuntime("cursor", "cursor-test-token");
			const model = buildModel({
				id: "composer-2.5",
				name: "Composer",
				provider: "cursor",
				api: "cursor-agent",
				baseUrl: `http://127.0.0.1:${address.port}`,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 64_000,
			});
			const gatewayOptions = {
				bind: "127.0.0.1:0",
				bearerTokens: ["gateway-token"],
				storage,
				resolveModel: () => model,
				version: "test",
			};
			let gateway = startAuthGateway(gatewayOptions);
			const tools = [
				{
					type: "function",
					function: {
						name: "send_message",
						description: "Send a message",
						parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
					},
				},
			];
			const user = { role: "user", content: `Send it (${crypto.randomUUID()}).` };
			const post = (messages: unknown[], streaming: boolean) =>
				fetch(`${gateway.url}/v1/chat/completions`, {
					method: "POST",
					headers: { Authorization: "Bearer gateway-token", "Content-Type": "application/json" },
					body: JSON.stringify({ model: "cursor/composer-2.5", messages, tools, stream: streaming }),
					signal: AbortSignal.timeout(5_000),
				});
			try {
				const response = await post([user], stream);
				expect(response.status).toBe(200);
				const choices = await chatChoices(response, stream);
				let calls: unknown[];
				if (stream) {
					expect(choices.find(choice => choice.finish_reason)?.finish_reason).toBe("tool_calls");
					const deltas = choices.flatMap(choice => choice.delta?.tool_calls ?? []);
					expect(deltas.filter(call => call.id).map(call => call.id)).toEqual(["call-external-1"]);
					calls = [
						{
							id: "call-external-1",
							type: "function",
							function: {
								name: deltas.find(call => call.function?.name)?.function?.name,
								arguments: deltas.map(call => call.function?.arguments ?? "").join(""),
							},
						},
					];
				} else {
					expect(choices[0]?.finish_reason).toBe("tool_calls");
					calls = choices[0]?.message?.tool_calls ?? [];
				}
				expect(calls).toEqual([
					{
						id: "call-external-1",
						type: "function",
						function: { name: "send_message", arguments: '{"text":"hello"}' },
					},
				]);
				expect(runs).toHaveLength(1);
				expect(runs[0].request.action?.action.case).toBe("userMessageAction");
				expect(runs[0].execReplies).toEqual([]);
				expect(runs[0].cancelled).toBe(false);
				if (restartGateway) {
					await gateway.close();
					await runs[0].closed;
					expect(runs[0].cancelled).toBe(true);
					expect(runs[0].execReplies).toEqual([]);
					gateway = startAuthGateway(gatewayOptions);
				}
				const resumed = await post(
					[
						user,
						{ role: "assistant", content: null, tool_calls: calls },
						{ role: "tool", tool_call_id: "call-external-1", content: "receipt-42" },
					],
					stream,
				);
				expect(resumed.status).toBe(200);
				const resumedChoices = await chatChoices(resumed, stream);
				expect(resumedChoices.find(choice => choice.finish_reason)?.finish_reason).toBe("stop");
				expect(
					stream
						? resumedChoices.map(choice => choice.delta?.content ?? "").join("")
						: resumedChoices[0]?.message?.content,
				).toBe("Delivered.");
				expect(runs).toHaveLength(restartGateway ? 2 : 1);
				for (const run of runs) {
					expect(run.allowedTools).toBe("mcp_tool_call,get_mcp_tools_tool_call");
					expect(
						run.advertised.map(({ name, description, providerIdentifier, toolName, inputSchema }) => ({
							name,
							description,
							providerIdentifier,
							toolName,
							inputSchema: decodeJsonValue(inputSchema),
						})),
					).toEqual([
						{
							name: "send_message",
							description: "Send a message",
							providerIdentifier: "pi-agent",
							toolName: "send_message",
							inputSchema: tools[0].function.parameters,
						},
					]);
				}
				if (restartGateway) {
					expect(
						runs.map(run => [run.request.action?.action.case, run.execReplies.length, run.cancelled]),
					).toEqual([
						["userMessageAction", 0, true],
						["resumeAction", 0, false],
					]);
					// Cursor hides every external-executor tool behind its dynamic namespace, so the rebuilt history
					// carries the tools' signatures as a rule and replays the call in `CallDynamicTool` shape.
					expect(history.filter(message => ["user", "assistant", "tool"].includes(message.role))).toEqual([
						{
							role: "user",
							content: expect.stringContaining("- `send_message`: `{ text: string, }`"),
						},
						{
							role: "user",
							content: [{ type: "text", text: user.content }],
						},
						{
							role: "assistant",
							content: [
								{
									type: "tool-call",
									toolCallId: "call-external-1",
									toolName: "CallDynamicTool",
									args: { namespace: "pi-agent", toolName: "send_message", arguments: { text: "hello" } },
								},
							],
						},
						{
							role: "tool",
							id: "call-external-1",
							content: [
								{
									type: "tool-result",
									toolName: "CallDynamicTool",
									toolCallId: "call-external-1",
									result: "receipt-42",
								},
							],
						},
					]);
				} else {
					expect(runs[0].execReplies).toHaveLength(1);
					expect(runs[0].execReplies[0]).toMatchObject({
						id: 7,
						execId: "external-tool",
						message: { case: "mcpResult" },
					});
					expect(history).toEqual([]);
				}
			} finally {
				await gateway.close();
				for (const session of sessions) session.destroy();
				await new Promise<void>((resolve, reject) => upstream.close(error => (error ? reject(error) : resolve())));
				storage.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
		15_000,
	);

	it("completes a whitespace-formatted streamed argument prefix to valid JSON", () => {
		const streamed = '{"text": "hel';
		const args = { text: "hello", note: "a b" };
		expect(JSON.parse(streamed + argumentJsonSuffix(streamed, args))).toEqual(args);
	});
});
