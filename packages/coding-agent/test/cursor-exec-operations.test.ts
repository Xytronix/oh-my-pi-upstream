import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { type BlockState, handleServerMessage, type ToolCallState } from "@oh-my-pi/pi-ai/providers/cursor";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	AgentStoreConflictArgsSchema,
	type ExecServerMessage,
	ExecServerMessageSchema,
	RequestContextArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { ReadTool, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { SQL } from "bun";

let tmp: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-exec-ops-"));
});

afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

function toolSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	};
}

function blockState(): BlockState {
	let textBlock: BlockState["currentTextBlock"] = null;
	let thinkingBlock: BlockState["currentThinkingBlock"] = null;
	let toolCall: ToolCallState | null = null;
	return {
		get currentTextBlock() {
			return textBlock;
		},
		get currentThinkingBlock() {
			return thinkingBlock;
		},
		get currentToolCall() {
			return toolCall;
		},
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: b => {
			textBlock = b;
		},
		setThinkingBlock: b => {
			thinkingBlock = b;
		},
		setToolCall: t => {
			toolCall = t;
		},
		setFirstTokenTime: () => {},
	};
}

/** Drive one exec frame through the provider's real dispatcher; the answer decoded from its wire bytes. */
async function answerOnWire(handlers: CursorExecHandlers, message: ExecServerMessage["message"]) {
	const written: Buffer[] = [];
	const h2Request = {
		write: (chunk: Buffer) => {
			written.push(chunk);
			return true;
		},
	} as unknown as Parameters<typeof handleServerMessage>[5];
	await handleServerMessage(
		create(AgentServerMessageSchema, {
			message: {
				case: "execServerMessage",
				value: create(ExecServerMessageSchema, { id: 1, execId: "ops", message }),
			},
		}),
		{
			role: "assistant",
			content: [],
			api: "cursor-agent",
			provider: "cursor",
			model: "cursor-composer-2.5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		},
		new AssistantMessageEventStream(),
		blockState(),
		new Map(),
		h2Request,
		handlers,
		undefined,
		{ sawTokenDelta: false },
		[],
	);
	expect(written).toHaveLength(1);
	const frame = fromBinary(AgentClientMessageSchema, written[0].subarray(5, 5 + written[0].readUInt32BE(1)));
	if (frame.message.case !== "execClientMessage")
		throw new Error(`expected execClientMessage, got ${frame.message.case}`);
	return frame.message.value.message;
}

describe("CursorExecHandlers.fetch", () => {
	it("reports an HTTP error page with its status and body, and a refused connection as an error", async () => {
		const missingBody = " \tno such page\n---\n\nHTTP error detail\r\n ";
		const okBody = " \thello\n---\n\nresponse detail\r\n ";
		const server = Bun.serve({
			port: 0,
			fetch: request =>
				new URL(request.url).pathname === "/missing"
					? new Response(missingBody, { status: 404 })
					: new Response(okBody, { status: 200 }),
		});
		const handlers = new CursorExecHandlers({
			cwd: tmp,
			tools: new Map<string, Tool>([["read", new ReadTool(toolSession(tmp))]]),
		});
		try {
			const missing = await handlers.fetch({ url: `${server.url.origin}/missing`, toolCallId: "f1" });
			expect(missing.response).toMatchObject({
				content: missingBody,
				statusCode: 404,
				contentType: "text/plain",
			});
			const ok = await handlers.fetch({ url: `${server.url.origin}/ok`, toolCallId: "f2" });
			expect(ok.response).toMatchObject({ content: okBody, statusCode: 200 });
		} finally {
			server.stop(true);
		}
		const refused = await handlers.fetch({ url: `${server.url.origin}/ok`, toolCallId: "f3" });
		expect("error" in refused.response).toBe(true);
	});

	it("extracts a non-raw read wrapper without stripping a separator inside its body", async () => {
		const url = "https://example.test/page";
		const body = "first section\n---\n\nsecond section";
		const read = new ReadTool(toolSession(tmp));
		read.execute = async () => ({
			content: [
				{
					type: "text",
					text: `URL: ${url}\nContent-Type: text/plain\nMethod: text\n\n---\n\n${body}`,
				},
			],
			details: {
				kind: "url",
				url,
				finalUrl: url,
				contentType: "text/plain",
				method: "text",
				status: 200,
				notes: [],
				truncated: false,
			},
		});
		const handlers = new CursorExecHandlers({ cwd: tmp, tools: new Map<string, Tool>([["read", read]]) });

		const result = await handlers.fetch({ url, toolCallId: "wrapped" });
		expect(result.response).toEqual({ url, content: body, statusCode: 200, contentType: "text/plain" });
	});
});

describe("CursorExecHandlers.smartModeClassify", () => {
	const exec = {
		name: "run",
		label: "run",
		description: "run a command",
		parameters: {},
		approval: "exec",
		execute: async () => ({ content: [] }),
	} as unknown as AgentTool;

	function handlersWith(settings: Settings) {
		return new CursorExecHandlers({
			cwd: tmp,
			tools: new Map<string, Tool>([
				["read", new ReadTool(toolSession(tmp))],
				["run", exec],
			]),
			getToolContext: () => ({ settings }) as AgentToolContext,
		});
	}

	it("allows only what the policy allows outright; prompts and denies block, unknown actions do not classify", async () => {
		const handlers = handlersWith(Settings.isolated({ "tools.approvalMode": "write" }));
		expect(await handlers.smartModeClassify({ toolCallId: "c1", action: "read", arguments: { path: "a" } })).toEqual({
			decision: "allow",
		});
		const prompted = await handlers.smartModeClassify({ toolCallId: "c2", action: "run" });
		expect(prompted).toMatchObject({ decision: "block" });
		expect("error" in (await handlers.smartModeClassify({ toolCallId: "c3", action: "nope" }))).toBe(true);

		const denying = handlersWith(
			Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { run: "deny" } }),
		);
		expect(await denying.smartModeClassify({ toolCallId: "c4", action: "run" })).toMatchObject({ decision: "block" });
	});
});

describe("CursorExecHandlers.searchConversations", () => {
	it("ranks this workspace's other sessions and leaves out the live one", async () => {
		const sessionDir = path.join(tmp, "sessions");
		const seed = async (text: string) => {
			const manager = SessionManager.create(tmp, sessionDir);
			manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			await manager.ensureOnDisk();
			return manager;
		};
		const chess = await seed("tune the chess engine openings");
		await seed("bake sourdough bread");
		const current = await seed("chess question in the live session");

		const handlers = new CursorExecHandlers({
			cwd: tmp,
			tools: new Map(),
			getToolContext: () => ({ sessionManager: current }) as unknown as AgentToolContext,
		});
		const response = await handlers.searchConversations({ query: "chess", toolCallId: "s1" });
		if ("error" in response) throw new Error(response.error);
		expect(response.hits.map(hit => hit.conversationId)).toEqual([chess.getSessionId()]);
		expect(response.truncated).toBe(false);

		const capped = await handlers.searchConversations({ query: "e", toolCallId: "s2", limit: 1 });
		if ("error" in capped) throw new Error(capped.error);
		expect(capped.hits).toHaveLength(1);
		expect(capped.truncated).toBe(true);
	});

	it("searches the session's own storage backend, SQL included", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		try {
			const sessionDir = "/sessions/cursor-search";
			const seed = async (text: string) => {
				const manager = SessionManager.create(tmp, sessionDir, storage);
				manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
				await manager.ensureOnDisk();
				await manager.flush();
				await storage.drain();
				return manager;
			};
			const chess = await seed("tune the chess engine openings");
			await seed("bake sourdough bread");
			const current = await seed("chess question in the live session");

			const handlers = new CursorExecHandlers({
				cwd: tmp,
				tools: new Map(),
				getToolContext: () => ({ sessionManager: current }) as unknown as AgentToolContext,
			});
			const response = await handlers.searchConversations({ query: "chess", toolCallId: "s1" });
			if ("error" in response) throw new Error(response.error);
			expect(response.hits.map(hit => hit.conversationId)).toEqual([chess.getSessionId()]);
		} finally {
			await client.end();
		}
	});

	it("advertises search_conversations_enabled only while the session has a persistent store", async () => {
		const requestContextOf = async (sessionManager: SessionManager) => {
			const handlers = new CursorExecHandlers({
				cwd: tmp,
				tools: new Map(),
				getToolContext: () => ({ sessionManager }) as unknown as AgentToolContext,
			});
			const answer = await answerOnWire(handlers, {
				case: "requestContextArgs",
				value: create(RequestContextArgsSchema, {}),
			});
			if (answer.case !== "requestContextResult" || answer.value.result.case !== "success") {
				throw new Error(`expected a requestContext success, got ${answer.case}`);
			}
			return { handlers, requestContext: answer.value.result.value.requestContext };
		};

		const persistent = await requestContextOf(SessionManager.create(tmp, path.join(tmp, "sessions")));
		expect(persistent.requestContext?.searchConversationsEnabled).toBe(true);

		const inMemory = await requestContextOf(SessionManager.inMemory(tmp));
		expect(inMemory.requestContext?.searchConversationsEnabled).toBeUndefined();
		expect(await inMemory.handlers.searchConversations({ query: "chess", toolCallId: "s3" })).toEqual({
			error: "Conversation search requires a persistent session store",
		});
	});
});

describe("CursorExecHandlers.agentStoreConflicts", () => {
	const event = (id: string, seq: number, kind = "write_conflict", epoch = "e1") =>
		JSON.stringify({
			v: 1,
			event_id: id,
			journal_epoch: epoch,
			seq,
			ts_ms: 1000 + seq,
			kind,
			original_rel_path: "notes/a.md",
			original_abs_path: "/etc/passwd",
			conflict_abs_path: "/cursor/stores/s1/notes/a.conflict.md",
		});

	function handlersFor(journal: { eventsPath: string; cursorPath: string }) {
		return new CursorExecHandlers({ cwd: tmp, tools: new Map(), agentStoreJournal: journal });
	}

	it("answers a host without a journal with no events at the unchanged cursor", async () => {
		const handlers = handlersFor({
			eventsPath: path.join(tmp, "absent.jsonl"),
			cursorPath: path.join(tmp, "c.json"),
		});
		const cursor = { journalEpoch: "e9", seq: 4, lastEventId: "x" };
		expect(await handlers.agentStoreConflicts({ cursor, advance: true })).toEqual({
			events: [],
			nextCursor: cursor,
			gap: false,
		});
		await expect(fs.stat(path.join(tmp, "c.json"))).rejects.toThrow();
	});

	it("replays events after the cursor, persists it, and resumes from it", async () => {
		const journal = {
			eventsPath: path.join(tmp, "events.jsonl"),
			cursorPath: path.join(tmp, "state", "cursor.json"),
		};
		await Bun.write(
			journal.eventsPath,
			[event("a", 1), "not json", event("b", 2), event("b", 2), JSON.stringify({ kind: "other" }), ""].join("\n"),
		);
		const handlers = handlersFor(journal);

		const first = await handlers.agentStoreConflicts({ advance: true });
		expect(first.gap).toBe(false);
		expect(first.events.map(e => e.eventId)).toEqual(["a", "b"]);
		expect(first.events[0]).toMatchObject({
			originalRelPath: "notes/a.md",
			originalAbsPath: undefined,
			conflictAbsPath: "/cursor/stores/s1/notes/a.conflict.md",
		});
		expect(first.nextCursor).toEqual({ journalEpoch: "e1", seq: 2, lastEventId: "b" });

		await fs.appendFile(journal.eventsPath, `\n${event("c", 3)}\n`);
		const second = await handlers.agentStoreConflicts({ advance: false });
		expect(second.events.map(e => e.eventId)).toEqual(["c"]);
		// `advance: false` leaves the persisted position where the first drain put it.
		const again = await handlers.agentStoreConflicts({ advance: true });
		expect(again.events.map(e => e.eventId)).toEqual(["c"]);
		expect((await handlers.agentStoreConflicts({ advance: true })).events).toEqual([]);
	});

	it("reports a gap when the cursor matches nothing or the journal recorded one", async () => {
		const journal = { eventsPath: path.join(tmp, "events.jsonl"), cursorPath: path.join(tmp, "cursor.json") };
		await Bun.write(
			journal.eventsPath,
			[event("a", 1, "write_conflict", "e2"), event("g", 2, "gap", "e2")].join("\n"),
		);
		const handlers = handlersFor(journal);

		const stale = await handlers.agentStoreConflicts({
			cursor: { journalEpoch: "old", seq: 9, lastEventId: "gone" },
			advance: false,
		});
		expect(stale.gap).toBe(true);
		expect(stale.events.map(e => e.eventId)).toEqual(["a"]);
		expect(stale.nextCursor).toEqual({ journalEpoch: "e2", seq: 2, lastEventId: "g" });

		const afterA = await handlers.agentStoreConflicts({
			cursor: { journalEpoch: "e2", seq: 1, lastEventId: "a" },
			advance: false,
		});
		expect(afterA).toMatchObject({ events: [], gap: true });
	});

	describe("quota notices", () => {
		const quotaEvent = JSON.stringify({
			v: 1,
			event_id: "q",
			journal_epoch: "e1",
			seq: 2,
			ts_ms: 1002,
			kind: "quota_exceeded",
			store_id: "s1",
			original_rel_path: "big.bin",
			scope_kind: "team",
			limit_bytes: 1073741824,
			usage_bytes: 1073700000,
		});

		async function journalWithQuota() {
			const journal = { eventsPath: path.join(tmp, "events.jsonl"), cursorPath: path.join(tmp, "cursor.json") };
			await Bun.write(journal.eventsPath, [event("a", 1), quotaEvent].join("\n"));
			return journal;
		}

		it("carries quota fields on the wire and replays held quota events once the session opts in", async () => {
			const handlers = handlersFor(await journalWithQuota());
			const drainOnWire = async (args: { includeQuotaNotices?: boolean }) => {
				const answer = await answerOnWire(handlers, {
					case: "agentStoreConflictArgs",
					value: create(AgentStoreConflictArgsSchema, args),
				});
				if (answer.case !== "agentStoreConflictResult" || answer.value.result.case !== "success") {
					throw new Error(`expected an agent-store success, got ${answer.case}`);
				}
				return answer.value.result.value;
			};

			// Notices off (the initial preference): every event is still answered, and
			// the quota one is held because this drain advanced the session's own cursor.
			const first = await drainOnWire({});
			expect(first.events.map(e => e.eventId)).toEqual(["a", "q"]);
			expect(first.events[1]).toMatchObject({
				kind: "quota_exceeded",
				scopeKind: "team",
				limitBytes: 1073741824n,
				usageBytes: 1073700000n,
			});
			expect(first.nextCursor).toMatchObject({ journalEpoch: "e1", seq: 2n, lastEventId: "q" });

			// Opting in replays the held quota event although the cursor is past it.
			const optedIn = await drainOnWire({ includeQuotaNotices: true });
			expect(optedIn.events.map(e => e.eventId)).toEqual(["q"]);
			expect(optedIn.nextCursor).toMatchObject({ seq: 2n, lastEventId: "q" });

			// The preference sticks and the replay was delivered once.
			expect((await drainOnWire({})).events).toEqual([]);
		});

		it("holds nothing back for a drain from an explicit cursor", async () => {
			const handlers = handlersFor(await journalWithQuota());
			const explicit = await handlers.agentStoreConflicts({
				cursor: { journalEpoch: "", seq: 0, lastEventId: "" },
				advance: true,
				includeQuotaNotices: false,
			});
			expect(explicit.events.map(e => e.eventId)).toEqual(["a", "q"]);
			expect((await handlers.agentStoreConflicts({ advance: true, includeQuotaNotices: true })).events).toEqual([]);
		});
	});
});
