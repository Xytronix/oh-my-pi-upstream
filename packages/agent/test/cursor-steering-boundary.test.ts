import { afterEach, describe, expect, it } from "bun:test";
import * as http2 from "node:http2";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import type { CursorExecHandlers, Model, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AgentClientMessageSchema,
	type AgentRunRequest,
	type AgentServerMessage,
	AgentServerMessageSchema,
	type ExecClientMessage,
	McpArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const callId = "call-wait-for-steering|item\nstep";
const wireCallId = "call-wait-for-steering_item_step";
const toolName = "wait_for_steering";
const receipt = "wait completed: receipt-42";
const opening = "Wait for further instructions.";
const systemRules = "<rules>\nFollow the user's instructions.\n</rules>";
const steering = [
	{ role: "user", content: "Parent: inspect the failing request first.", timestamp: 1, attribution: "agent" },
	{ role: "user", content: "User: keep the existing client tool handoff.", timestamp: 2, attribution: "user" },
] satisfies AgentMessage[];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface WireMessage {
	role: string;
	id?: string;
	content:
		| string
		| Array<{
				type: string;
				text?: string;
				toolCallId?: string;
				toolName?: string;
				args?: unknown;
				result?: string;
		  }>;
}

interface CapturedRun {
	request: AgentRunRequest;
	socket: http2.ServerHttp2Stream;
	history: WireMessage[];
	execReplies: ExecClientMessage[];
	execReceived: PromiseWithResolvers<void>;
	requestEnded: PromiseWithResolvers<void>;
}

function serverFrame(message: AgentServerMessage["message"]): Buffer {
	const data = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message }));
	const framed = Buffer.alloc(5 + data.length);
	framed.writeUInt32BE(data.length, 1);
	framed.set(data, 5);
	return framed;
}

function textFrame(text: string): Buffer {
	return serverFrame({ case: "interactionUpdate", value: { message: { case: "textDelta", value: { text } } } });
}

function stepCompletedFrame(): Buffer {
	return serverFrame({
		case: "interactionUpdate",
		value: { message: { case: "stepCompleted", value: { stepId: 1n, stepDurationMs: 1n } } },
	});
}

function turnEndedFrame(): Buffer {
	return serverFrame({ case: "interactionUpdate", value: { message: { case: "turnEnded", value: {} } } });
}

function execFrame(): Buffer {
	return serverFrame({
		case: "execServerMessage",
		value: {
			id: 7,
			execId: "exec-wait-for-steering",
			message: {
				case: "mcpArgs",
				value: create(McpArgsSchema, {
					name: toolName,
					toolName,
					toolCallId: callId,
					providerIdentifier: "pi-agent",
					args: {},
				}),
			},
		},
	});
}

/** Decode actual Run history through Cursor's blob channel, not the Agent's pre-serialization context. */
async function startServer(
	onRun: (run: CapturedRun, index: number) => void,
	trailerError = false,
): Promise<{ baseUrl: string; runs: CapturedRun[]; firstRun: Promise<CapturedRun> }> {
	const runs: CapturedRun[] = [];
	const firstRun = Promise.withResolvers<CapturedRun>();
	const sessions = new Set<http2.Http2Session>();
	const server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (socket: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		if (headers[":path"] !== "/agent.v1.AgentService/Run") {
			socket.respond({ ":status": 404 });
			socket.end();
			return;
		}
		let pending: Buffer = Buffer.alloc(0);
		let run: CapturedRun | undefined;
		let remainingBlobs = 0;
		let runIndex = 0;
		const historyReady = () => {
			if (!run) throw new Error("History arrived before Run");
			onRun(run, runIndex);
			if (runIndex === 0) firstRun.resolve(run);
		};
		socket.on("end", () => run?.requestEnded.resolve());
		socket.on("data", (chunk: Buffer) => {
			pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
			while (pending.length >= 5) {
				const length = pending.readUInt32BE(1);
				if (pending.length < 5 + length) break;
				const decoded = fromBinary(AgentClientMessageSchema, pending.subarray(5, 5 + length));
				pending = pending.subarray(5 + length);
				if (decoded.message.case === "runRequest") {
					run = {
						request: decoded.message.value,
						socket,
						history: [],
						execReplies: [],
						execReceived: Promise.withResolvers<void>(),
						requestEnded: Promise.withResolvers<void>(),
					};
					runIndex = runs.length;
					runs.push(run);
					socket.respond(
						{ ":status": 200, "content-type": "application/connect+proto" },
						{ waitForTrailers: true },
					);
					socket.on("wantTrailers", () => {
						socket.sendTrailers(
							trailerError && runIndex === 0
								? { "grpc-status": "13", "grpc-message": encodeURIComponent("post-turn trailer failure") }
								: { "grpc-status": "0" },
						);
					});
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
					if (remainingBlobs === 0) historyReady();
				} else if (decoded.message.case === "kvClientMessage") {
					const reply = decoded.message.value;
					if (reply.message.case !== "getBlobResult" || !run) continue;
					run.history[reply.id] = JSON.parse(Buffer.from(reply.message.value.blobData ?? []).toString());
					if (--remainingBlobs === 0) historyReady();
				} else if (decoded.message.case === "execClientMessage" && run) {
					run.execReplies.push(decoded.message.value);
					run.execReceived.resolve();
					// Deliberately keep the response open: a server waiting for more work
					// does not send turnEnded merely because this execution completed.
				}
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	cleanups.push(async () => {
		for (const session of sessions) session.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(error => (error ? closed.reject(error) : closed.resolve()));
		await closed.promise;
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP address");
	return { baseUrl: `http://127.0.0.1:${address.port}`, runs, firstRun: firstRun.promise };
}

function makeAgent(baseUrl: string, mcp?: CursorExecHandlers["mcp"]): Agent {
	const model = buildModel({
		id: "cursor-steering-boundary-fixture",
		name: "Cursor steering boundary fixture",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Follow the user's instructions."] },
		steeringMode: "all",
		cursorExecHandlers: { mcp },
		streamFn: (selectedModel, context, options) =>
			streamCursor(selectedModel as Model<"cursor-agent">, context, {
				...options,
				apiKey: "cursor-test-token",
				execHandlers: options?.cursorExecHandlers,
				onToolResult: options?.cursorOnToolResult,
			}),
	});
	cleanups.push(() => agent.abort());
	return agent;
}

function toolResult(): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text: receipt }],
		isError: false,
		timestamp: 1,
	};
}

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
	});
}

function wireTextContent(message: WireMessage): string[] {
	return typeof message.content === "string"
		? [message.content]
		: message.content.flatMap(block => (block.type === "text" ? [block.text ?? ""] : []));
}

function requestUserTexts(run: CapturedRun): string[] {
	const history = run.history.flatMap(message => (message.role === "user" ? wireTextContent(message) : []));
	const action = run.request.action?.action;
	if (action?.case === "userMessageAction") history.push(action.value.userMessage?.text ?? "");
	return history;
}

function expectPairedResult(agent: Agent, run?: CapturedRun): void {
	const calls = agent.state.messages.flatMap(message =>
		message.role === "assistant"
			? message.content.flatMap(block =>
					block.type === "toolCall" ? [{ id: block.id, name: block.name, arguments: block.arguments }] : [],
				)
			: [],
	);
	expect(calls).toEqual([{ id: callId, name: toolName, arguments: {} }]);
	expect(agent.state.messages.filter(message => message.role === "toolResult")).toEqual([toolResult()]);
	if (!run) return;
	expect(
		run.history.flatMap(message =>
			message.role === "assistant" && Array.isArray(message.content)
				? message.content.filter(block => block.type === "tool-call")
				: [],
		),
	).toEqual([{ type: "tool-call", toolCallId: wireCallId, toolName, args: {} }]);
	expect(run.history.filter(message => message.role === "tool")).toEqual([
		{
			role: "tool",
			id: wireCallId,
			content: [{ type: "tool-result", toolCallId: wireCallId, toolName, result: receipt }],
		},
	]);
	const callIndex = run.history.findIndex(
		message => Array.isArray(message.content) && message.content.some(block => block.type === "tool-call"),
	);
	const resultIndex = run.history.findIndex(message => message.role === "tool");
	const steerIndex = run.history.findIndex(
		message => message.role === "user" && wireTextContent(message).includes(steering[0].content),
	);
	expect(resultIndex).toBe(callIndex + 1);
	expect(steerIndex).toBeGreaterThan(resultIndex);
}

function completeContinuation(run: CapturedRun): void {
	run.socket.end(Buffer.concat([textFrame("Both instructions received."), turnEndedFrame()]));
}

function waitForAbort(signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

function waitingTool() {
	const started = Promise.withResolvers<Parameters<NonNullable<CursorExecHandlers["mcp"]>>[1]>();
	const woken = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let executions = 0;
	cleanups.push(() => release.resolve());
	const mcp: NonNullable<CursorExecHandlers["mcp"]> = async (_call, execution) => {
		executions++;
		started.resolve(execution);
		if (!execution?.steeringSignal || !execution.signal) throw new Error("Missing Cursor execution signals");
		await waitForAbort(AbortSignal.any([execution.steeringSignal, execution.signal]));
		woken.resolve();
		await release.promise;
		return toolResult();
	};
	return {
		mcp,
		started: started.promise,
		woken: woken.promise,
		release: release.resolve,
		executions: () => executions,
	};
}

describe("Cursor Agent steering boundaries", () => {
	it("delivers both queued instructions after a waiting MCP settles, with one paired result in the next Run", async () => {
		const server = await startServer((run, index) => {
			if (index === 0) run.socket.write(execFrame());
			else completeContinuation(run);
		});
		const tool = waitingTool();
		const agent = makeAgent(server.baseUrl, tool.mcp);
		const running = agent.prompt(opening);
		const execution = await tool.started;
		expect(execution?.steeringSignal).toBeInstanceOf(AbortSignal);
		for (const message of steering) agent.steer(message);
		await tool.woken;
		expect(execution?.steeringSignal?.aborted).toBe(true);
		expect(execution?.signal?.aborted).toBe(false);
		// Waking the tool must not claim/accept the queued messages or start a new Run early.
		expect(agent.peekSteeringQueue()).toEqual(steering);
		expect(server.runs).toHaveLength(1);
		expect(userTexts(agent.state.messages)).toEqual([opening]);
		tool.release();
		await running;

		expect(server.runs).toHaveLength(2);
		expect(requestUserTexts(server.runs[1])).toEqual([
			systemRules,
			opening,
			...steering.map(message => message.content),
		]);
		expect(userTexts(agent.state.messages)).toEqual([opening, ...steering.map(message => message.content)]);
		expect(agent.state.messages.filter(message => message.role === "user" && message.liveSteered)).toEqual([]);
		expect(tool.executions()).toBe(1);
		expectPairedResult(agent, server.runs[1]);
		expect(agent.hasQueuedMessages()).toBe(false);
	}, 10_000);

	it("delivers queued steering at stepCompleted without waiting for turnEnded", async () => {
		const server = await startServer((run, index) => {
			if (index === 0) run.socket.write(textFrame("Inspecting the request."));
			else completeContinuation(run);
		});
		const agent = makeAgent(server.baseUrl);
		const running = agent.prompt(opening);
		const firstRun = await server.firstRun;
		for (const message of steering) agent.steer(message);
		firstRun.socket.write(stepCompletedFrame());
		await running;

		expect(server.runs).toHaveLength(2);
		expect(requestUserTexts(server.runs[1])).toEqual([
			systemRules,
			opening,
			...steering.map(message => message.content),
		]);
		expect(userTexts(agent.state.messages)).toEqual([opening, ...steering.map(message => message.content)]);
		expect(agent.hasQueuedMessages()).toBe(false);
	}, 10_000);

	it("retains steering on cancellation before MCP settlement and discards its late result during continuation", async () => {
		const continuation = Promise.withResolvers<CapturedRun>();
		const server = await startServer((run, index) => {
			if (index === 0) run.socket.write(execFrame());
			else continuation.resolve(run);
		});
		const tool = waitingTool();
		const agent = makeAgent(server.baseUrl, tool.mcp);
		const running = agent.prompt(opening);
		const execution = await tool.started;
		expect(execution?.steeringSignal).toBeInstanceOf(AbortSignal);
		for (const message of steering) agent.steer(message);
		await tool.woken;
		agent.abort();
		expect(execution?.signal?.aborted).toBe(true);
		await running;

		expect(agent.peekSteeringQueue()).toEqual(steering);
		expect(userTexts(agent.state.messages)).toEqual([opening]);
		expect(server.runs).toHaveLength(1);
		expect(tool.executions()).toBe(1);
		expect(agent.state.messages.findLast(message => message.role === "assistant")?.stopReason).toBe("aborted");
		expect(agent.state.messages.filter(message => message.role === "toolResult")).toEqual([]);
		expect(agent.state.isStreaming).toBe(false);

		const continuing = agent.continue();
		const continuedRun = await continuation.promise;
		// The interrupted handler returns only after a new Run owns the Agent.
		// Its late success must not enter that run's history or result buffer.
		tool.release();
		completeContinuation(continuedRun);
		await continuing;

		expect(server.runs).toHaveLength(2);
		expect(requestUserTexts(server.runs[1])).toEqual([
			systemRules,
			opening,
			...steering.map(message => message.content),
		]);
		expect(userTexts(agent.state.messages)).toEqual([opening, ...steering.map(message => message.content)]);
		expect(agent.state.messages.filter(message => message.role === "toolResult")).toEqual([]);
		expect(
			continuedRun.history.flatMap(message =>
				Array.isArray(message.content) ? message.content.filter(block => block.type === "tool-result") : [],
			),
		).toEqual([]);
		expect(agent.state.messages.findLast(message => message.role === "assistant")?.stopReason).toBe("stop");
		expect(tool.executions()).toBe(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	}, 10_000);

	it("preserves a completed MCP result across cancellation and explicit continuation without executing it again", async () => {
		const server = await startServer((run, index) => {
			if (index === 0) run.socket.write(execFrame());
			else completeContinuation(run);
		});
		let executions = 0;
		const agent = makeAgent(server.baseUrl, async () => {
			executions++;
			return toolResult();
		});
		const callPublished = Promise.withResolvers<void>();
		cleanups.push(
			agent.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end") {
					callPublished.resolve();
				}
			}),
		);
		const running = agent.prompt(opening);
		const firstRun = await server.firstRun;
		// Wait for both the visible call and its processed result, not a pending execution.
		await Promise.all([callPublished.promise, firstRun.execReceived.promise]);
		for (const message of steering) agent.steer(message);
		agent.abort();
		await running;

		expect(server.runs).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual(steering);
		expect(userTexts(agent.state.messages)).toEqual([opening]);
		expect(agent.state.messages.findLast(message => message.role === "assistant")?.stopReason).toBe("aborted");
		expectPairedResult(agent);

		await agent.continue();

		expect(server.runs).toHaveLength(2);
		expect(requestUserTexts(server.runs[1])).toEqual([
			systemRules,
			opening,
			...steering.map(message => message.content),
		]);
		expect(userTexts(agent.state.messages)).toEqual([opening, ...steering.map(message => message.content)]);
		expectPairedResult(agent, server.runs[1]);
		expect(executions).toBe(1);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(agent.state.messages.findLast(message => message.role === "assistant")?.stopReason).toBe("stop");
	}, 10_000);

	it("retains steering queued after turnEnded when a trailer fails, then delivers it on explicit continuation", async () => {
		const server = await startServer((run, index) => {
			if (index === 0) run.socket.write(execFrame());
			else completeContinuation(run);
		}, true);
		let executions = 0;
		const agent = makeAgent(server.baseUrl, async () => {
			executions++;
			return toolResult();
		});
		const running = agent.prompt(opening);
		const firstRun = await server.firstRun;
		await firstRun.execReceived.promise;
		firstRun.socket.write(Buffer.concat([textFrame("Finished before trailers."), turnEndedFrame()]));
		await firstRun.requestEnded.promise;
		for (const message of steering) agent.steer(message);
		firstRun.socket.end();
		await running;

		expect(server.runs).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual(steering);
		expect(userTexts(agent.state.messages)).toEqual([opening]);
		expectPairedResult(agent);
		expect(executions).toBe(1);
		const failedAssistant = agent.state.messages.findLast(message => message.role === "assistant");
		expect(failedAssistant?.stopReason).toBe("error");
		expect(failedAssistant?.errorMessage).toContain("post-turn trailer failure");

		await agent.continue();

		expect(server.runs).toHaveLength(2);
		expect(requestUserTexts(server.runs[1])).toEqual([
			systemRules,
			opening,
			...steering.map(message => message.content),
		]);
		expect(userTexts(agent.state.messages)).toEqual([opening, ...steering.map(message => message.content)]);
		expectPairedResult(agent, server.runs[1]);
		expect(executions).toBe(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	}, 10_000);

	it.each([false, true])(
		"keeps an unsteered MCP turn open through stepCompleted and preserves protocol trailers (error=%s)",
		async trailerError => {
			const server = await startServer(run => run.socket.write(execFrame()), trailerError);
			let executions = 0;
			const agent = makeAgent(server.baseUrl, async () => {
				executions++;
				return toolResult();
			});
			const running = agent.prompt(opening);
			const firstRun = await server.firstRun;
			await firstRun.execReceived.promise;
			firstRun.socket.write(
				Buffer.concat([stepCompletedFrame(), textFrame("Finished normally."), turnEndedFrame()]),
			);
			// turnEnded half-closes the request, but success must await the response's
			// protocol end: a late gRPC trailer can still make the turn fail.
			await firstRun.requestEnded.promise;
			expect(agent.state.isStreaming).toBe(true);
			firstRun.socket.end();
			await running;

			expect(server.runs).toHaveLength(1);
			expect(executions).toBe(1);
			expectPairedResult(agent);
			expect(firstRun.execReplies.map(reply => reply.message.case)).toEqual(["mcpResult"]);
			const reply = firstRun.execReplies[0].message;
			if (reply.case !== "mcpResult") throw new Error("Expected MCP result");
			expect(reply.value.result.case).toBe("success");
			const lastAssistant = agent.state.messages.findLast(message => message.role === "assistant");
			expect(lastAssistant?.stopReason).toBe(trailerError ? "error" : "stop");
			if (trailerError) expect(lastAssistant?.errorMessage).toContain("post-turn trailer failure");
			expect(agent.hasQueuedMessages()).toBe(false);
		},
		10_000,
	);
});
