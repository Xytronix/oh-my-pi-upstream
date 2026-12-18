import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as decisionResolver from "@oh-my-pi/pi-coding-agent/decision/resolve";
import { buildDecisionResult } from "@oh-my-pi/pi-coding-agent/decision/result";
import type { DecisionCallContext, DecisionRequest } from "@oh-my-pi/pi-coding-agent/decision/types";
import { goalFromModeData } from "@oh-my-pi/pi-coding-agent/goals/state";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToLlm, wrapSteeringForModel } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { QueuedInputJournalEvent } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { QUEUED_INPUT_CUSTOM_TYPE, type RawFileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriter,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { imageAttachmentSource, tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fakeBackend } from "./decision/fixtures";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const SUBMITTED_AT = 1_728_000_000_000;
const IMAGE_PATH = "/private/originals/screenshot.png";
const IMAGE = tagImageAttachmentSource(
	{
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
	},
	IMAGE_PATH,
	"image",
);

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: [
					message.content
						.filter(part => part.type === "text")
						.map(part => part.text)
						.join(""),
				];
	});
}

function sessionFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a file-backed session");
	return file;
}

function parseFileEntries(content: string): RawFileEntry[] {
	return content
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as RawFileEntry);
}

async function fileEntries(file: string): Promise<RawFileEntry[]> {
	const content = await Bun.file(file).text();
	return parseFileEntries(content);
}

function journal(entries: readonly RawFileEntry[]): QueuedInputJournalEvent[] {
	return entries.flatMap(entry =>
		entry.type === "custom" && entry.customType === QUEUED_INPUT_CUSTOM_TYPE
			? [entry.data as QueuedInputJournalEvent]
			: [],
	);
}

function preparedImage(manager: SessionManager, id: string): ImageContent {
	const prepared = journal(manager.getEntries())
		.filter(event => event.op === "prepared")
		.findLast(event => event.id === id);
	const primary = prepared?.messages.at(-1);
	if (!primary || (primary.role !== "user" && primary.role !== "developer") || typeof primary.content === "string")
		throw new Error("Expected an accepted prepared user or developer image");
	const image = primary.content.find(part => part.type === "image");
	if (!image) throw new Error("Expected an accepted prepared image");
	return { type: "image", mimeType: image.mimeType, data: image.data };
}

function largeImageFixture() {
	const pixels = new Uint8Array(200 * 200 * 3);
	let seed = 0x6d2b79f5;
	for (let index = 0; index < pixels.length; index++) {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		pixels[index] = seed & 0xff;
	}
	const bytes = encodeRawPng(pixels, 200, 200, 3, 0);
	const image = tagImageAttachmentSource(
		{ type: "image", mimeType: "image/png", data: bytes.toString("base64") },
		"/originals/large-rgb.png",
		"image",
	);
	return { bytes, image };
}

class FaultingFileStorage extends FileSessionStorage {
	failure: "write" | "flush" | undefined;
	readonly error = new Error("injected pending-input persistence failure");

	override writeTextSync(file: string, content: string, options?: SessionStorageWriteOptions): void {
		if (this.failure === "write") throw this.error;
		super.writeTextSync(file, content, options);
	}

	override async writeTextAtomic(file: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (this.failure === "write") throw this.error;
		await super.writeTextAtomic(file, content, options);
	}

	override openWriter(
		file: string,
		options?: { flags?: "a" | "w"; onError?: (error: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(file, options);
		return {
			append: line => (this.failure === "write" ? Promise.reject(this.error) : writer.append(line)),
			appendSync: line => {
				if (this.failure === "write") throw this.error;
				writer.appendSync!(line);
			},
			flush: () => (this.failure === "flush" ? Promise.reject(this.error) : writer.flush()),
			flushSync: () => {
				if (this.failure === "flush") throw this.error;
				writer.flushSync!();
			},
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}
}

describe("durable pending human input", () => {
	let directory: TempDir;
	const sessions = new Set<AgentSession>();

	beforeEach(() => {
		directory = TempDir.createSync("@pi-pending-input-recovery-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			for (const session of [...sessions].reverse()) await dispose(session);
		} finally {
			directory.removeSync();
		}
	});

	async function dispose(session: AgentSession): Promise<void> {
		if (!sessions.delete(session)) return;
		await session.dispose();
	}

	function isolateNativeBlobs(root = directory.join("blobs")) {
		let store = new BlobStore(root);
		const native = {
			put: BlobStore.prototype.put,
			putSync: BlobStore.prototype.putSync,
			get: BlobStore.prototype.get,
			getSync: BlobStore.prototype.getSync,
			sizeSync: BlobStore.prototype.sizeSync,
			has: BlobStore.prototype.has,
		};
		vi.spyOn(BlobStore.prototype, "put").mockImplementation((data, options) => native.put.call(store, data, options));
		const putSync = vi
			.spyOn(BlobStore.prototype, "putSync")
			.mockImplementation((data, options) => native.putSync.call(store, data, options));
		vi.spyOn(BlobStore.prototype, "get").mockImplementation(hash => native.get.call(store, hash));
		vi.spyOn(BlobStore.prototype, "getSync").mockImplementation(hash => native.getSync.call(store, hash));
		vi.spyOn(BlobStore.prototype, "sizeSync").mockImplementation(hash => native.sizeSync.call(store, hash));
		vi.spyOn(BlobStore.prototype, "has").mockImplementation(hash => native.has.call(store, hash));
		return {
			putSync,
			useDirectory: (nextRoot: string) => {
				store = new BlobStore(nextRoot);
			},
		};
	}

	function setup(
		options: {
			manager?: SessionManager;
			storage?: FileSessionStorage;
			responses?: MockResponseSource;
			streamFn?: StreamFn;
			promptTemplates?: PromptTemplate[];
			settings?: Settings;
			wrapSteering?: boolean;
			withModel?: boolean;
			contextWindow?: number;
		} = {},
	) {
		const manager =
			options.manager ?? SessionManager.create(directory.path(), directory.join("sessions"), options.storage);
		const mock = createMockModel({
			responses: options.responses ?? Array.from({ length: 12 }, () => ({ content: ["done"] })),
		});
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: options.contextWindow ?? 8192,
			maxTokens: 2048,
		});
		const requests: Context[] = [];
		// Requests use the local provider; decisions still inspect credential row identities, the
		// pre-prompt idle compaction gate peeks for a Stencil credential, and a held head change
		// looks the model up to learn whether its prompt cache ever goes cold.
		const registry = {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			authStorage: { credentials: { list: () => [] }, keys: { source: () => undefined } },
		} as unknown as ModelRegistry;
		const agent = new Agent({
			initialState: {
				model: options.withModel === false ? undefined : model,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
			getApiKey: () => "test-key",
			convertToLlm,
			transformContext: options.wrapSteering ? async messages => wrapSteeringForModel(messages) : undefined,
			streamFn: (model, context, streamOptions) => {
				requests.push(structuredClone(context));
				return (options.streamFn ?? mock.stream)(model, context, streamOptions);
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			modelRegistry: registry,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			transformContext: options.wrapSteering ? wrapSteeringForModel : undefined,
			promptTemplates: options.promptTemplates,
		});
		sessions.add(session);
		return { session, agent, manager, mock, requests };
	}

	async function reopen(file: string, options: Omit<NonNullable<Parameters<typeof setup>[0]>, "manager"> = {}) {
		const manager = await SessionManager.open(file, directory.join("sessions"), undefined, {
			initialCwd: directory.path(),
			suppressBreadcrumb: true,
		});
		return setup({ ...options, manager });
	}

	async function restoreGoalFromJournal(session: AgentSession) {
		const context = session.sessionManager.buildSessionContext();
		const goal = goalFromModeData(context.modeData);
		if (!goal || (context.mode !== "goal" && context.mode !== "goal_paused"))
			throw new Error("Expected persisted goal mode");
		session.setGoalModeState({
			enabled: context.mode === "goal",
			mode: "active",
			goal,
			pendingInputId:
				typeof context.modeData?.pendingInputId === "string" ? context.modeData.pendingInputId : undefined,
		});
		return session.goalRuntime.onThreadResumed({ preserveActiveGoal: true });
	}

	async function stageForRecovery(text: string, mode: "steer" | "followUp" = "followUp", images?: ImageContent[]) {
		const original = setup();
		const id = await original.session.stagePendingInput(text, mode, images, { submittedAt: SUBMITTED_AT });
		const file = sessionFile(original.manager);
		await dispose(original.session);
		return { ...(await reopen(file)), id, file };
	}

	async function preservePreparedForRestart(
		original: { session: AgentSession; agent: Agent; manager: SessionManager; requests: Context[] },
		admit: () => Promise<void>,
	) {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removeGate = original.agent.addBeforeQueuedMessageDequeueHook(async () => {
			reached.resolve();
			await release.promise;
		});
		let consumer: Promise<PromiseSettledResult<void>[]> | undefined;
		try {
			await admit();
			// Enqueueing a follow-up on an empty transcript deliberately does not start a turn.
			if (!original.session.isStreaming) consumer = Promise.allSettled([original.agent.continue()]);
			await reached.promise;
		} finally {
			const aborting = original.session.abort({ goalReason: "internal" });
			release.resolve();
			await aborting;
			await consumer;
			removeGate();
		}
		expect(original.requests).toEqual([]);
		const file = sessionFile(original.manager);
		await dispose(original.session);
		return file;
	}

	it("preserves oversized journal strings and externalized image bytes through prepared recovery and provider dispatch", async () => {
		const blobs = isolateNativeBlobs();
		const { bytes, image } = largeImageFixture();
		expect(image.data.length).toBeGreaterThan(1024);
		expect(bytes.length).toBeLessThan(128_000);
		expect(await new Bun.Image(bytes).metadata()).toMatchObject({ width: 200, height: 200, format: "png" });
		const text = `body-start:${"x".repeat(500_100)}:body-end`;
		const rawText = `raw-start:${"r".repeat(500_200)}:raw-end`;
		expect(text.length).toBeGreaterThan(500_000);
		expect(rawText.length).toBeGreaterThan(500_000);
		const original = setup({ contextWindow: 2_000_000 });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removeGate = original.agent.addBeforeQueuedMessageDequeueHook(async () => {
			reached.resolve();
			await release.promise;
		});
		const id = await original.session.stagePendingInput(text, "followUp", [image], {
			rawText,
			submittedAt: SUBMITTED_AT,
		});
		await original.session.followUp(text, [image], { queuedInputId: id });
		const consumer = Promise.allSettled([original.agent.continue()]);
		await reached.promise;
		const file = sessionFile(original.manager);
		const events = journal(await fileEntries(file));
		const put = events.filter(event => event.op === "put").find(event => event.input.id === id);
		expect(put?.input.text).toBe(text);
		expect(put?.input.rawText).toBe(rawText);
		expect(put?.input.images?.[0]?.data).toMatch(/^blob:sha256:[0-9a-f]{64}$/);
		const prepared = events.filter(event => event.op === "prepared").find(event => event.id === id);
		const preparedUser = prepared?.messages.find(message => message.role === "user");
		if (!preparedUser || typeof preparedUser.content === "string")
			throw new Error("Expected prepared text/image user payload");
		expect(
			preparedUser.content
				.filter(part => part.type === "text")
				.map(part => part.text)
				.join(""),
		).toBe(text);
		const acceptedImage = preparedImage(original.manager, id);
		expect(preparedUser.content.find(part => part.type === "image")?.data).toMatch(/^blob:sha256:[0-9a-f]{64}$/);
		expect(blobs.putSync.mock.calls.some(([data]) => data.equals(bytes))).toBe(true);
		expect(blobs.putSync.mock.calls.some(([data]) => data.equals(Buffer.from(acceptedImage.data, "base64")))).toBe(
			true,
		);
		expect(original.requests).toEqual([]);
		const aborting = original.session.abort();
		release.resolve();
		await aborting;
		await consumer;
		removeGate();
		await dispose(original.session);

		const restored = await reopen(file, { contextWindow: 2_000_000 });
		const [input] = restored.session.getPendingInputRecovery();
		expect(input?.id).toBe(id);
		expect(input?.text).toBe(text);
		expect(input?.rawText).toBe(rawText);
		expect(input?.requiresDispatch).toBe(false);
		expect(input?.images?.[0]?.data).toBe(image.data);
		expect(imageAttachmentSource(input!.images![0]!)).toEqual({ path: "/originals/large-rgb.png", kind: "image" });
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		await restored.session.confirmPendingInputs([id]);
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		expect(restored.requests).toHaveLength(1);
		const providerUser = restored.requests[0]!.messages.findLast(message => message.role === "user");
		if (!providerUser || typeof providerUser.content === "string")
			throw new Error("Expected provider text/image user payload");
		expect(
			providerUser.content
				.filter(part => part.type === "text")
				.map(part => part.text)
				.join(""),
		).toBe(text);
		expect(providerUser.content.find(part => part.type === "image")).toMatchObject(acceptedImage);
		await dispose(restored.session);
		const resumed = await reopen(file, { contextWindow: 2_000_000 });
		expect(resumed.session.getPendingInputRecovery()).toEqual([]);
		expect(resumed.requests).toEqual([]);
		await dispose(resumed.session);
	});

	it("rejects a real blob filesystem write failure without admission and retains the original payload for repaired persistence", async () => {
		const blockedRoot = directory.join("blocked-blobs");
		await Bun.write(blockedRoot, "not a directory");
		const blobs = isolateNativeBlobs(blockedRoot);
		const { bytes, image } = largeImageFixture();
		const text = `blob-failure-start:${"z".repeat(500_100)}:blob-failure-end`;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = setup({
			contextWindow: 2_000_000,
			responses: [
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["running answer"] };
				},
			],
		});
		const running = original.session.prompt("running request");
		await entered.promise;
		const admitted = vi.fn();
		let failedId: string | undefined;
		try {
			await expect(
				original.session.prompt(text, {
					images: [image],
					streamingBehavior: "followUp",
					onPromptAdmitted: admitted,
				}),
			).rejects.toThrow(/ENOTDIR|not a directory/);
			expect(admitted).not.toHaveBeenCalled();
			expect(original.agent.hasQueuedMessages()).toBe(false);
			expect(blobs.putSync.mock.calls.some(([data]) => data.equals(bytes))).toBe(true);
			const inputs = original.session.getPendingInputRecovery();
			expect(inputs).toHaveLength(1);
			failedId = inputs[0]!.id;
			expect(inputs[0]!.text).toBe(text);
			expect(inputs[0]!.rawText).toBe(text);
			expect(inputs[0]!.images?.[0]?.data).toBe(image.data);
			expect(imageAttachmentSource(inputs[0]!.images![0]!)).toEqual({
				path: "/originals/large-rgb.png",
				kind: "image",
			});
		} finally {
			blobs.useDirectory(directory.join("repaired-blobs"));
			await original.manager.recoverPersistenceFromCurrentState();
			release.resolve();
			await running;
		}
		expect(original.requests).toHaveLength(1);
		expect(userTexts(original.session.messages)).toEqual(["running request"]);
		const file = sessionFile(original.manager);
		const put = journal(await fileEntries(file))
			.filter(event => event.op === "put")
			.find(event => event.input.id === failedId);
		expect(put?.input.text).toBe(text);
		expect(put?.input.rawText).toBe(text);
		expect(put?.input.images?.[0]?.data).toMatch(/^blob:sha256:[0-9a-f]{64}$/);
		await dispose(original.session);
		const restored = await reopen(file, { contextWindow: 2_000_000 });
		const [input] = restored.session.getPendingInputRecovery();
		expect(input?.id).toBe(failedId);
		expect(input?.text).toBe(text);
		expect(input?.rawText).toBe(text);
		expect(input?.images?.[0]?.data).toBe(image.data);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		await dispose(restored.session);
	});

	it("forces the first accepted queue entry to JSONL before any assistant and restores image sources", async () => {
		const { session, agent, manager, requests } = setup();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removeGate = agent.addBeforeQueuedMessageDequeueHook(async () => {
			reached.resolve();
			await release.promise;
		});
		await session.followUp("  inspect [Image #1]\n", [IMAGE]);
		const file = sessionFile(manager);
		expect(agent.hasQueuedMessages()).toBe(true);
		expect(session.isStreaming).toBe(false);
		expect(requests).toEqual([]);
		const consumer = Promise.allSettled([agent.continue()]);
		await reached.promise;
		const entries = await fileEntries(file);
		const puts = journal(entries).filter(event => event.op === "put");
		expect(puts).toHaveLength(1);
		expect(puts[0]).toMatchObject({
			op: "put",
			input: {
				text: "  inspect [Image #1]\n",
				rawText: "  inspect [Image #1]\n",
				mode: "followUp",
				source: "queue",
			},
		});
		expect(entries.some(entry => entry.type === "message" && entry.message.role === "assistant")).toBe(false);
		expect(requests).toEqual([]);
		expect(session.getPendingInputRecovery()).toEqual([]);
		const aborting = session.abort();
		release.resolve();
		await aborting;
		await consumer;
		removeGate();
		await dispose(session);

		const restored = await reopen(file);
		const [input] = restored.session.getPendingInputRecovery();
		expect(input).toMatchObject({
			text: "  inspect [Image #1]\n",
			rawText: "  inspect [Image #1]\n",
			mode: "followUp",
			state: "pending",
		});
		expect(input?.images?.[0]).toMatchObject({ type: "image", mimeType: IMAGE.mimeType, data: IMAGE.data });
		expect(imageAttachmentSource(input!.images![0]!)).toEqual({ path: IMAGE_PATH, kind: "image" });
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		await restored.session.confirmPendingInputs([input!.id]);
		await restored.session.waitForIdle();
		expect(userTexts(restored.session.messages)).toEqual(["  inspect [Image #1]\n"]);
		expect(JSON.stringify(restored.requests)).toContain(IMAGE_PATH);
	});

	it("restores original submission order, modes, raw text, and source independently of queue priority", async () => {
		const original = setup();
		const modes = ["followUp", "steer", "followUp"] as const;
		const ids: string[] = [];
		for (const [index, mode] of modes.entries()) {
			ids.push(
				await original.session.stagePendingInput("identical", mode, index === 1 ? [IMAGE] : undefined, {
					rawText: `  identical ${index}\n`,
					submittedAt: SUBMITTED_AT,
					source: index === 2 ? "compaction" : "queue",
				}),
			);
		}
		const file = sessionFile(original.manager);
		await dispose(original.session);
		const restored = await reopen(file);
		const inputs = restored.session.getPendingInputRecovery();
		expect(inputs.map(input => input.id)).toEqual(ids);
		expect(inputs.map(input => input.mode)).toEqual([...modes]);
		expect(inputs.map(input => input.text)).toEqual(["identical", "identical", "identical"]);
		expect(inputs.map(input => input.rawText)).toEqual(["  identical 0\n", "  identical 1\n", "  identical 2\n"]);
		expect(inputs.map(input => input.source)).toEqual(["queue", "queue", "compaction"]);
		expect(inputs.map(input => input.submittedAt)).toEqual([SUBMITTED_AT, SUBMITTED_AT, SUBMITTED_AT]);
		expect(inputs[0]!.order).toBeLessThan(inputs[1]!.order);
		expect(inputs[1]!.order).toBeLessThan(inputs[2]!.order);
		expect(imageAttachmentSource(inputs[1]!.images![0]!)).toEqual({ path: IMAGE_PATH, kind: "image" });
		expect(restored.agent.hasQueuedMessages()).toBe(false);
	});

	it("gives identical submissions at the same instant different UUIDs, order, and transcript receipts", async () => {
		const { session, manager } = setup();
		const ids = await Promise.all([
			session.stagePendingInput("same text", "followUp", undefined, { submittedAt: SUBMITTED_AT }),
			session.stagePendingInput("same text", "followUp", undefined, { submittedAt: SUBMITTED_AT }),
		]);
		expect(ids[0]).not.toBe(ids[1]);
		for (const id of ids)
			expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
		const puts = journal(await fileEntries(sessionFile(manager))).filter(event => event.op === "put");
		expect(puts.map(event => event.input.order)).toEqual(puts.map(event => event.input.order).sort((a, b) => a - b));
		expect(new Set(puts.map(event => event.input.order)).size).toBe(2);
		await session.withQueueDrainPaused(async () => {
			for (const id of ids) await session.followUp("same text", undefined, { queuedInputId: id });
		});
		await session.agent.continue();
		await session.waitForIdle();
		await session.settleInFlightMessagePersistence();
		await manager.flush();
		const users = manager
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry] : []));
		expect(users).toHaveLength(2);
		expect(users.map(entry => entry.queuedInputId)).toEqual(ids);
		expect(users.map(entry => entry.message.timestamp)).toEqual([SUBMITTED_AT, SUBMITTED_AT]);
		expect(userTexts(session.messages)).toEqual(["same text", "same text"]);
	});

	it("durably admits an automatically routed staged steer as a follow-up and recovers without interrupting or enveloping it", async () => {
		const backend = fakeBackend();
		backend.evaluate = vi.fn(async (request: DecisionRequest, context: DecisionCallContext) => {
			backend.calls++;
			return buildDecisionResult({
				request,
				backend: "typesafe",
				modelVersion: backend.modelVersion,
				results: Object.fromEntries(
					request.questions.map(question => [
						question.id,
						{
							questionId: question.id,
							version: question.version,
							abstained: false,
							answer: {
								kind: "noul" as const,
								noul: question.id === "needs_change_in_flight" ? 0.1 : 0.9,
								confidenceKind: "none" as const,
							},
						},
					]),
				),
				startedAtMs: Date.now(),
				deadlineMs: context.config.deadlineMs,
			});
		});
		vi.spyOn(decisionResolver, "resolveDecisionBackend").mockResolvedValue({ backend, requestedId: "typesafe" });
		const storage = new FileSessionStorage();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = setup({
			storage,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"todo.enabled": false,
				"decision.backend": "typesafe",
				"decision.steerRouting.mode": "automatic",
				"decision.steerRouting.log": "off",
				"decision.steerRouting.spendCapUsd": 1,
			}),
			responses: [
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["opening response"] };
				},
			],
		});
		const text = "After that, inspect the attached follow-on screenshot";
		const id = await original.session.stagePendingInput(text, "steer", [IMAGE], { submittedAt: SUBMITTED_AT });
		const file = sessionFile(original.manager);
		const admissionProof: Array<{ mode: unknown; steering: readonly string[]; followUp: readonly string[] }> = [];
		const unsubscribe = original.session.subscribe(event => {
			if (event.type !== "queue_update" || !event.followUp.includes(text)) return;
			const prepared = journal(parseFileEntries(storage.readTextSync(file)))
				.filter(event => event.op === "prepared")
				.findLast(event => event.id === id);
			admissionProof.push({ mode: prepared?.mode, steering: [...event.steering], followUp: [...event.followUp] });
		});
		const running = original.session.prompt("opening request");
		await entered.promise;
		try {
			await original.session.steer(text, [IMAGE], { queuedInputId: id });
			expect(backend.calls).toBe(1);
			expect(admissionProof).toEqual([{ mode: "followUp", steering: [], followUp: [text] }]);
			expect(original.agent.peekSteeringQueue()).toEqual([]);
			expect(userTexts(original.agent.peekFollowUpQueue())).toEqual([text]);
			expect(original.session.isStreaming).toBe(true);
			expect(original.requests).toHaveLength(1);
			expect(JSON.stringify(original.requests)).not.toContain(text);
		} finally {
			unsubscribe();
			const aborting = original.session.abort();
			release.resolve();
			await aborting;
			await running;
		}
		await dispose(original.session);
		const restored = await reopen(file, { wrapSteering: true });
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{
				id,
				mode: "followUp",
				text,
				requiresDispatch: false,
				submittedAt: SUBMITTED_AT,
			},
		]);
		expect(restored.requests).toEqual([]);
		const recoveredQueues: Array<{ steering: readonly string[]; followUp: readonly string[] }> = [];
		const stopObserving = restored.session.subscribe(event => {
			if (event.type === "queue_update" && event.followUp.includes(text)) {
				recoveredQueues.push({ steering: [...event.steering], followUp: [...event.followUp] });
			}
		});
		expect(await restored.session.confirmPendingInputs([id])).toEqual({ confirmed: [id] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		stopObserving();
		expect(recoveredQueues).toEqual([{ steering: [], followUp: [text] }]);
		// Replay drops the aborted assistant, so native follow-up delivery waits for
		// the surviving opening request to finish before consuming the confirmed input.
		expect(userTexts(restored.requests[0]!.messages)).toEqual(["opening request"]);
		const followUpRequests = restored.requests.filter(request => userTexts(request.messages).includes(text));
		expect(followUpRequests).toHaveLength(1);
		const providerUser = followUpRequests[0]!.messages.findLast(message => message.role === "user");
		expect(providerUser && userTexts([providerUser])).toEqual([text]);
		if (!providerUser || typeof providerUser.content === "string")
			throw new Error("Expected recovered follow-up image");
		expect(providerUser.content.find(part => part.type === "image")).toMatchObject(
			preparedImage(restored.manager, id),
		);
		expect(JSON.stringify(providerUser)).not.toContain("<system-notice>");
		const receipts = (await fileEntries(file)).filter(
			entry => entry.type === "message" && entry.message.role === "user" && entry.queuedInputId === id,
		);
		expect(receipts).toHaveLength(1);
		expect(userTexts(restored.session.messages).filter(value => value === text)).toEqual([text]);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.session.getPendingInputRecovery()).toEqual([]);
		await expect(restored.session.confirmPendingInputs([id])).rejects.toThrow("no longer available");
	});

	it("restores a promoted plain-user steering envelope after restart without forcing one onto a promoted skill", async () => {
		const original = setup();
		const text = "Use <tag> & retain the attached screenshot";
		const skillInvocation = "/skill:reviewer focus on the changed policy";
		const skillText = "Expanded reviewer policy for the accepted skill invocation.";
		const userId = await original.session.stagePendingInput(text, "followUp", [IMAGE], { submittedAt: SUBMITTED_AT });
		const skillId = await original.session.stagePendingInput(skillInvocation, "followUp", undefined, {
			submittedAt: SUBMITTED_AT + 1,
		});
		const file = await preservePreparedForRestart(original, async () => {
			await original.session.followUp(text, [IMAGE], { queuedInputId: userId });
			await original.session.promptCustomMessage(
				{
					customType: "skill-prompt",
					content: skillText,
					display: true,
					attribution: "user",
				},
				{
					streamingBehavior: "followUp",
					queueOnly: true,
					queueChipText: skillInvocation,
					queuedInputId: skillId,
				},
			);
			expect(original.session.promoteQueuedMessage(text)).toBe(true);
			expect(original.session.promoteQueuedMessage(skillInvocation)).toBe(true);
			// The snapshot also carries each chip's rich text since the v19.4.2 richtext atoms.
			expect(original.session.getQueuedMessages()).toMatchObject({
				steering: [text, skillInvocation],
				followUp: [],
				liveSteered: 0,
			});
		});
		const preparedUser = journal(await fileEntries(file))
			.filter(event => event.op === "prepared")
			.find(event => event.id === userId)
			?.messages.findLast(message => message.role === "user");
		expect(preparedUser).not.toHaveProperty("steering");
		const restored = await reopen(file, { wrapSteering: true });
		restored.session.setSteeringMode("all", false);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id: userId, mode: "steer", requiresDispatch: false },
			{ id: skillId, mode: "steer", requiresDispatch: false },
		]);
		expect(await restored.session.confirmPendingInputs([skillId, userId])).toEqual({ confirmed: [userId, skillId] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		expect(restored.requests).toHaveLength(1);
		const providerUsers = restored.requests[0]!.messages.filter(message => message.role === "user");
		const providerSteer = providerUsers.find(message => userTexts([message]).some(value => value.includes(text)));
		expect(providerSteer && userTexts([providerSteer])[0]).toContain("<system-notice>");
		expect(providerSteer && userTexts([providerSteer])[0]).toContain(text);
		if (!providerSteer || typeof providerSteer.content === "string")
			throw new Error("Expected promoted steering image");
		expect(providerSteer.content.find(part => part.type === "image")).toMatchObject(
			preparedImage(restored.manager, userId),
		);
		const providerSkill = providerUsers.find(message => userTexts([message]).includes(skillText));
		expect(providerSkill && userTexts([providerSkill])).toEqual([skillText]);
		expect(JSON.stringify(providerSkill)).not.toContain("<system-notice>");
		const deliveredUser = restored.session.messages.find(
			message => message.role === "user" && userTexts([message]).includes(text),
		);
		expect(deliveredUser).toMatchObject({ role: "user", steering: true, timestamp: SUBMITTED_AT });
		const deliveredSkill = restored.session.messages.find(
			message => message.role === "custom" && message.customType === "skill-prompt",
		);
		expect(deliveredSkill).toMatchObject({ role: "custom", content: skillText, attribution: "user" });
		expect(deliveredSkill).not.toHaveProperty("steering");
		const receipts = (await fileEntries(file)).flatMap(entry =>
			(entry.type === "message" && entry.message.role === "user") || entry.type === "custom_message"
				? [entry.queuedInputId]
				: [],
		);
		expect(receipts.filter(id => id === userId)).toHaveLength(1);
		expect(receipts.filter(id => id === skillId)).toHaveLength(1);
		await dispose(restored.session);
		expect((await reopen(file)).session.getPendingInputRecovery()).toEqual([]);
	});

	it("offers recovery without enqueueing on resume or an unrelated prompt and consumes a receipt without a terminal marker", async () => {
		const { session, agent, manager, requests, id, file } = await stageForRecovery("recover only by confirmation");
		expect(session.getPendingInputRecovery().map(input => input.id)).toEqual([id]);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(requests).toEqual([]);
		await session.prompt("unrelated request");
		await session.waitForIdle();
		expect(userTexts(session.messages)).toEqual(["unrelated request"]);
		expect(JSON.stringify(requests)).not.toContain("recover only by confirmation");
		const complete = vi.spyOn(session, "completePendingInput").mockImplementation(async () => {});
		expect(await session.confirmPendingInputs([id, id])).toEqual({ confirmed: [id] });
		await session.waitForIdle();
		await session.settleInFlightMessagePersistence();
		await manager.flush();
		const entries = await fileEntries(file);
		expect(entries.filter(entry => entry.type === "message" && entry.queuedInputId === id)).toHaveLength(1);
		expect(journal(entries).some(event => event.op === "complete" && event.ids.includes(id))).toBe(false);
		expect(userTexts(session.messages)).toEqual(["unrelated request", "recover only by confirmation"]);
		expect(JSON.stringify(requests)).not.toContain(id);
		await dispose(session);
		complete.mockRestore();

		const resumed = await reopen(file);
		expect(resumed.session.getPendingInputRecovery()).toEqual([]);
		await expect(resumed.session.confirmPendingInputs([id])).rejects.toThrow("no longer available");
		await resumed.session.waitForIdle();
		expect(resumed.requests).toEqual([]);
		expect(userTexts(resumed.session.messages).filter(text => text === "recover only by confirmation")).toHaveLength(
			1,
		);
	});

	it("restores an input hook's accepted compaction payload while preserving its original editor identity", async () => {
		const original = setup();
		const rawText = "  original [Image #1]\n";
		const acceptedText = "accepted replacement [Image #1]";
		const acceptedImage = tagImageAttachmentSource(
			{
				type: "image",
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			},
			"/accepted/review-frames.png",
			"video",
		);
		const id = await original.session.stagePendingInput(rawText, "steer", [IMAGE], {
			source: "compaction",
			rawText,
			submittedAt: SUBMITTED_AT,
		});
		const file = sessionFile(original.manager);
		const [put] = journal(await fileEntries(file)).filter(event => event.op === "put");
		await original.session.updatePendingInputDispatch(id, acceptedText, [acceptedImage]);
		expect(original.session.getPendingInputRecovery()).toEqual([]);
		expect(original.requests).toEqual([]);
		expect(journal(await fileEntries(file))).toContainEqual(
			expect.objectContaining({
				op: "dispatch",
				id,
				text: acceptedText,
				images: [expect.objectContaining({ data: acceptedImage.data })],
				imageSources: [{ path: "/accepted/review-frames.png", kind: "video" }],
				requiresDispatch: true,
			}),
		);
		await dispose(original.session);
		const restored = await reopen(file);
		const [input] = restored.session.getPendingInputRecovery();
		expect(restored.session.getPendingInputRecovery()).toHaveLength(1);
		expect(input).toMatchObject({
			id,
			order: put!.input.order,
			mode: "steer",
			state: "pending",
			source: "compaction",
			requiresDispatch: true,
			text: acceptedText,
			rawText,
			submittedAt: SUBMITTED_AT,
			images: [{ type: "image", mimeType: acceptedImage.mimeType, data: acceptedImage.data }],
		});
		expect(input!.images![0]!.data).not.toBe(IMAGE.data);
		expect(imageAttachmentSource(input!.images![0]!)).toEqual({ path: "/accepted/review-frames.png", kind: "video" });
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		await restored.session.prompt("unrelated after hook recovery");
		await restored.session.waitForIdle();
		expect(userTexts(restored.session.messages)).toEqual(["unrelated after hook recovery"]);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id, text: acceptedText, rawText, requiresDispatch: true },
		]);
	});

	it("recovers a human-bound guided-goal kickoff as the original synthetic developer group, not as raw prose", async () => {
		const original = setup();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removeGate = original.agent.addBeforeQueuedMessageDequeueHook(async () => {
			reached.resolve();
			await release.promise;
		});
		const internalKickoff = "ordinary internal synthetic kickoff";
		await original.session.followUp(internalKickoff, undefined, { synthetic: true });
		const consumer = Promise.allSettled([original.agent.continue()]);
		await reached.promise;
		expect(journal(original.manager.getEntries())).toEqual([]);
		const rawText = "  human guided goal [Image #1]\n";
		const generatedKickoff = "Begin executing the accepted guided goal and report its outcome.";
		const id = await original.session.stagePendingInput(rawText, "followUp", [IMAGE], {
			source: "compaction",
			submittedAt: SUBMITTED_AT,
		});
		await original.session.followUp(generatedKickoff, [IMAGE], { synthetic: true, queuedInputId: id });
		const queuedDeveloper = original.agent
			.peekFollowUpQueue()
			.find(
				message =>
					message.role === "developer" &&
					Array.isArray(message.content) &&
					message.content.some(part => part.type === "text" && part.text === generatedKickoff),
			);
		if (queuedDeveloper?.role !== "developer") throw new Error("Expected queued developer kickoff");
		expect(queuedDeveloper).toMatchObject({
			role: "developer",
			synthetic: true,
			attribution: "agent",
			timestamp: SUBMITTED_AT,
		});
		const preparedShape = structuredClone(queuedDeveloper);
		const file = sessionFile(original.manager);
		const stagedEntries = await fileEntries(file);
		expect(journal(stagedEntries).filter(event => event.op === "put")).toHaveLength(1);
		expect(journal(stagedEntries).filter(event => event.op === "prepared")).toHaveLength(1);
		expect(journal(stagedEntries).some(event => event.op === "complete" && event.ids.includes(id))).toBe(false);
		expect(JSON.stringify(journal(stagedEntries))).not.toContain(internalKickoff);
		expect(stagedEntries.some(entry => entry.type === "message" && entry.queuedInputId === id)).toBe(false);
		expect(original.requests).toEqual([]);
		const aborting = original.session.abort();
		release.resolve();
		await aborting;
		await consumer;
		removeGate();
		await dispose(original.session);

		const restored = await reopen(file);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{
				id,
				text: rawText,
				rawText,
				source: "compaction",
				mode: "followUp",
				requiresDispatch: false,
			},
		]);
		expect(restored.session.getPendingInputRecovery()).toHaveLength(1);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		const completionProof: Array<{ primaryReceiptOnDisk: boolean; terminalAlreadyWritten: boolean }> = [];
		const completePendingInput = restored.session.completePendingInput.bind(restored.session);
		const complete = vi.spyOn(restored.session, "completePendingInput").mockImplementation(async completedId => {
			const entries = await fileEntries(file);
			completionProof.push({
				primaryReceiptOnDisk:
					completedId === id &&
					entries.some(
						entry =>
							entry.type === "message" &&
							entry.queuedInputId === id &&
							entry.queuedInputPart === 0 &&
							entry.message.role === "developer" &&
							entry.message.synthetic === true &&
							entry.message.attribution === "agent",
					),
				terminalAlreadyWritten: journal(entries).some(event => event.op === "complete" && event.ids.includes(id)),
			});
			await completePendingInput(completedId);
		});
		expect(await restored.session.confirmPendingInputs([id])).toEqual({ confirmed: [id] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		await restored.manager.flush();
		const deliveredDevelopers = restored.session.messages.filter(message => message.role === "developer");
		expect(structuredClone(deliveredDevelopers)).toEqual([preparedShape]);
		expect(userTexts(restored.session.messages)).toEqual([]);
		expect(restored.requests).toHaveLength(1);
		expect(JSON.stringify(restored.requests)).toContain(generatedKickoff);
		expect(JSON.stringify(restored.requests)).not.toContain(internalKickoff);
		expect(JSON.stringify(restored.requests)).not.toContain(id);
		expect(completionProof).toEqual([{ primaryReceiptOnDisk: true, terminalAlreadyWritten: false }]);
		expect(journal(await fileEntries(file)).some(event => event.op === "complete" && event.ids.includes(id))).toBe(
			true,
		);
		expect(restored.session.getPendingInputRecovery()).toEqual([]);
		await expect(restored.session.confirmPendingInputs([id])).rejects.toThrow("no longer available");
		await dispose(restored.session);
		complete.mockRestore();
		const resumed = await reopen(file);
		expect(resumed.session.getPendingInputRecovery()).toEqual([]);
		expect(structuredClone(resumed.session.messages.filter(message => message.role === "developer"))).toEqual([
			preparedShape,
		]);
		expect(resumed.requests).toEqual([]);
	});

	it("persists a goal's exact human activation binding before emitting and distinguishes tool resume from user approval", async () => {
		const { session, manager, requests } = setup();
		const objective = "Ship the explicitly approved change";
		const id = await session.stagePendingInput(`/goal ${objective}`, "followUp", undefined, { source: "compaction" });
		const observed: Array<{
			type: string;
			goalId?: string;
			pendingInputId?: unknown;
			persistedPendingInputId?: unknown;
			persistedGoalId?: string;
		}> = [];
		manager.onEntryAppended = entry => {
			if (entry.type === "mode_change")
				observed.push({
					type: "mode_change",
					persistedPendingInputId: entry.data?.pendingInputId,
					persistedGoalId: goalFromModeData(entry.data)?.id,
				});
		};
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "goal_updated" || !event.goal) return;
			const persisted = manager.getBranch().findLast(entry => entry.type === "mode_change");
			observed.push({
				type: "goal_updated",
				goalId: event.goal.id,
				pendingInputId: event.state?.pendingInputId,
				persistedPendingInputId: persisted?.type === "mode_change" ? persisted.data?.pendingInputId : undefined,
				persistedGoalId: persisted?.type === "mode_change" ? goalFromModeData(persisted.data)?.id : undefined,
			});
		});
		const created = await session.goalRuntime.createGoal({ objective, queuedInputId: id });
		unsubscribe();
		manager.onEntryAppended = undefined;
		expect(observed).toEqual([
			{ type: "mode_change", persistedPendingInputId: id, persistedGoalId: created.goal.id },
			{
				type: "goal_updated",
				goalId: created.goal.id,
				pendingInputId: id,
				persistedPendingInputId: id,
				persistedGoalId: created.goal.id,
			},
		]);
		await manager.flush();
		const createdModes = (await fileEntries(sessionFile(manager))).filter(entry => entry.type === "mode_change");
		expect(createdModes).toHaveLength(1);
		expect(createdModes[0]!.data).toMatchObject({ pendingInputId: id, goal: { id: created.goal.id, objective } });
		expect(session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(true);
		expect(session.hasUnconfirmedGoalActivation("some-other-goal")).toBe(false);
		expect(session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		expect(session.goalRuntime.buildActivePrompt()).toBeUndefined();
		expect(session.goalRuntime.buildActivePrompt("unrelated-input")).toBeUndefined();
		expect(session.goalRuntime.buildActivePrompt(id)).toContain(objective);
		const paused = await session.goalRuntime.onThreadResumed({ preserveActiveGoal: true });
		expect(paused).toMatchObject({
			enabled: false,
			pendingInputId: id,
			goal: { id: created.goal.id, status: "paused" },
		});
		const toolResumed = await session.goalRuntime.resumeGoal();
		expect(toolResumed).toMatchObject({
			enabled: true,
			pendingInputId: id,
			goal: { id: created.goal.id, status: "active" },
		});
		expect(session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(true);
		expect(session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		const recreated = await session.goalRuntime.createGoal({ objective, queuedInputId: id });
		const replaced = await session.goalRuntime.replaceGoal({ objective, queuedInputId: id });
		for (const replayed of [recreated, replaced]) {
			expect(replayed.pendingInputId).toBe(id);
			expect(replayed.goal.id).toBe(created.goal.id);
			expect(replayed.goal.tokensUsed).toBe(toolResumed.goal.tokensUsed);
			expect(replayed.goal.timeUsedSeconds).toBe(toolResumed.goal.timeUsedSeconds);
		}
		await session.goalRuntime.pauseGoal();
		const approved = await session.goalRuntime.resumeGoal({ userInitiated: true });
		expect(approved.goal.id).toBe(created.goal.id);
		expect(approved.pendingInputId).toBeUndefined();
		expect(session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(false);
		expect(session.goalRuntime.buildContinuationPrompt()).toContain(objective);
		const file = sessionFile(manager);
		await dispose(session);
		const restored = await reopen(file);
		const restoredGoal = await restoreGoalFromJournal(restored.session);
		expect(restoredGoal).toMatchObject({ enabled: true, goal: { id: created.goal.id, status: "active" } });
		expect(restoredGoal?.pendingInputId).toBeUndefined();
		expect(restored.session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(false);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([{ id, rawText: `/goal ${objective}` }]);
		expect(requests).toEqual([]);
		expect(restored.requests).toEqual([]);
	});

	it("restores an unreceived prepared goal kickoff as paused and confirms the same goal exactly once through its primary receipt", async () => {
		const original = setup();
		const objective = "Complete the durable guided-goal handoff";
		const rawText = `/goal ${objective}`;
		const id = await original.session.stagePendingInput(rawText, "followUp", undefined, {
			source: "compaction",
			submittedAt: SUBMITTED_AT,
		});
		const created = await original.session.goalRuntime.createGoal({ objective, queuedInputId: id });
		const kickoff = original.session.goalRuntime.buildActivePrompt(id);
		if (!kickoff) throw new Error("Expected the exact human kickoff to access its active goal prompt");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removeGate = original.agent.addBeforeQueuedMessageDequeueHook(async () => {
			reached.resolve();
			await release.promise;
		});
		await original.session.followUp(kickoff, undefined, { synthetic: true, queuedInputId: id });
		const consumer = Promise.allSettled([original.agent.continue()]);
		await reached.promise;
		const aborting = original.session.abort({ goalReason: "internal" });
		release.resolve();
		await aborting;
		await consumer;
		removeGate();
		expect(original.session.getGoalModeState()).toMatchObject({
			enabled: true,
			pendingInputId: id,
			goal: { id: created.goal.id, status: "active" },
		});
		const file = sessionFile(original.manager);
		await dispose(original.session);
		const restored = await reopen(file, { responses: [{ content: ["confirmed guided-goal response"] }] });
		expect(restored.manager.buildSessionContext()).toMatchObject({
			mode: "goal",
			modeData: { pendingInputId: id, goal: { id: created.goal.id } },
		});
		const paused = await restoreGoalFromJournal(restored.session);
		expect(paused).toMatchObject({
			enabled: false,
			pendingInputId: id,
			goal: { id: created.goal.id, status: "paused" },
		});
		expect(restored.session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(true);
		expect(restored.session.hasUnconfirmedGoalActivation("another-goal")).toBe(false);
		expect(restored.session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		expect(restored.session.goalRuntime.buildActivePrompt()).toBeUndefined();
		expect(restored.session.getPendingInputRecovery()).toMatchObject([{ id, rawText, requiresDispatch: false }]);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		const receiptObservations: Array<{ goalId?: string; guard: boolean; alreadyComplete: boolean }> = [];
		restored.manager.onEntryAppended = entry => {
			if (entry.type !== "message" || entry.queuedInputId !== id || entry.message.role !== "developer") return;
			receiptObservations.push({
				goalId: restored.session.getGoalModeState()?.goal.id,
				guard: restored.session.hasUnconfirmedGoalActivation(created.goal.id),
				alreadyComplete: journal(restored.manager.getEntries()).some(
					event => event.op === "complete" && event.ids.includes(id),
				),
			});
		};
		expect(await restored.session.confirmPendingInputs([id])).toEqual({ confirmed: [id] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		await restored.manager.flush();
		restored.manager.onEntryAppended = undefined;
		expect(receiptObservations).toEqual([{ goalId: created.goal.id, guard: false, alreadyComplete: false }]);
		expect(restored.session.getGoalModeState()).toMatchObject({
			enabled: true,
			pendingInputId: id,
			goal: { id: created.goal.id, status: "active" },
		});
		expect(restored.session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(false);
		expect(restored.session.goalRuntime.buildActivePrompt()).toContain(objective);
		expect(restored.session.goalRuntime.buildContinuationPrompt()).toContain(objective);
		expect(restored.requests).toHaveLength(1);
		expect(
			restored.session.messages.filter(
				message =>
					message.role === "developer" &&
					Array.isArray(message.content) &&
					message.content.some(part => part.type === "text" && part.text === kickoff),
			),
		).toHaveLength(1);
		expect(journal(await fileEntries(file)).some(event => event.op === "complete" && event.ids.includes(id))).toBe(
			true,
		);
		await expect(restored.session.confirmPendingInputs([id])).rejects.toThrow("no longer available");
		await dispose(restored.session);
		const resumed = await reopen(file);
		const resumedGoal = await restoreGoalFromJournal(resumed.session);
		expect(resumedGoal).toMatchObject({ enabled: true, goal: { id: created.goal.id, status: "active" } });
		expect(resumed.session.hasUnconfirmedGoalActivation(created.goal.id)).toBe(false);
		expect(resumed.session.getPendingInputRecovery()).toEqual([]);
		expect(resumed.requests).toEqual([]);
	});

	it("publishes a recovered goal primary's human chip and durable identity before a synchronous queue consumer restores it", async () => {
		const original = setup();
		const objective = "Complete the user-approved screenshot review";
		const rawText = `/goal ${objective} [Image #1]`;
		const id = await original.session.stagePendingInput(rawText, "followUp", [IMAGE], {
			source: "compaction",
			submittedAt: SUBMITTED_AT,
		});
		await original.session.goalRuntime.createGoal({ objective, queuedInputId: id });
		const kickoff = original.session.goalRuntime.buildActivePrompt(id);
		if (!kickoff) throw new Error("Expected the human-bound goal kickoff");
		const file = await preservePreparedForRestart(original, async () => {
			await original.session.followUp(kickoff, [IMAGE], { synthetic: true, queuedInputId: id });
		});
		const restored = await reopen(file);
		await restoreGoalFromJournal(restored.session);
		const storage = new FileSessionStorage();
		const snapshots: Array<{ steering: readonly string[]; followUp: readonly string[]; liveSteered: number }> = [];
		let taken: RestoredQueuedMessage | undefined;
		let cancellationCount = 0;
		let handled = false;
		const unsubscribe = restored.session.subscribe(event => {
			if (event.type !== "queue_update") return;
			const primary = restored.agent
				.peekFollowUpQueue()
				.find(
					message =>
						message.role === "developer" &&
						message.synthetic === true &&
						Array.isArray(message.content) &&
						message.content.some(part => part.type === "text" && part.text === kickoff),
				);
			if (!handled && !primary) return;
			snapshots.push({
				steering: [...event.steering],
				followUp: [...event.followUp],
				liveSteered: event.liveSteered,
			});
			if (handled) return;
			handled = true;
			taken = restored.session.takeQueuedMessage(rawText, "followUp");
			cancellationCount = journal(parseFileEntries(storage.readTextSync(file))).filter(
				event => event.op === "cancel" && event.ids.includes(id),
			).length;
		});
		expect(await restored.session.confirmPendingInputs([id])).toEqual({ confirmed: [id] });
		await restored.session.waitForIdle();
		unsubscribe();
		expect(snapshots).toEqual([
			{ steering: [], followUp: [rawText], liveSteered: 0 },
			{ steering: [], followUp: [], liveSteered: 0 },
		]);
		expect(taken).toMatchObject({
			text: rawText,
			images: [{ type: "image", mimeType: IMAGE.mimeType, data: IMAGE.data }],
		});
		expect(imageAttachmentSource(taken!.images![0]!)).toEqual({ path: IMAGE_PATH, kind: "image" });
		expect(cancellationCount).toBe(1);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		expect(restored.session.getPendingInputRecovery()).toEqual([]);
		expect((await fileEntries(file)).some(entry => entry.type === "message" && entry.queuedInputId === id)).toBe(
			false,
		);
		await dispose(restored.session);
		expect((await reopen(file)).session.getPendingInputRecovery()).toEqual([]);
	});

	it("reuses an accepted prepared group instead of expanding its raw command again", async () => {
		const original = setup({
			promptTemplates: [{ name: "review", description: "Review", content: "Original $1", source: "(test)" }],
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		original.agent.addBeforeQueuedMessageDequeueHook(async () => {
			reached.resolve();
			await release.promise;
		});
		await original.session.followUp("/review code", [IMAGE]);
		const consumer = Promise.allSettled([original.agent.continue()]);
		await reached.promise;
		const file = sessionFile(original.manager);
		const aborting = original.session.abort();
		release.resolve();
		await aborting;
		await consumer;
		await dispose(original.session);
		const restored = await reopen(file, {
			promptTemplates: [{ name: "review", description: "Review", content: "Changed $1", source: "(test)" }],
		});
		const [input] = restored.session.getPendingInputRecovery();
		expect(input).toMatchObject({ rawText: "/review code", requiresDispatch: false });
		await restored.session.confirmPendingInputs([input!.id]);
		await restored.session.waitForIdle();
		expect(userTexts(restored.session.messages)).toEqual(["Original code"]);
		expect(JSON.stringify(restored.requests)).not.toContain("Changed code");
		expect(JSON.stringify(restored.requests)).toContain(IMAGE_PATH);
	});

	it("persists explicit discard and cancellation without cancelling an unselected record", async () => {
		const original = setup();
		const discarded = await original.session.stagePendingInput("discard me", "steer");
		const cancelled = await original.session.stagePendingInput("cancel me", "followUp");
		const kept = await original.session.stagePendingInput("keep me", "followUp", [IMAGE], {
			source: "compaction",
			rawText: "  keep me\n",
		});
		const file = sessionFile(original.manager);
		await dispose(original.session);
		const restored = await reopen(file);
		expect(restored.session.discardPendingInputs([discarded, discarded, "missing"])).toEqual({
			discarded: [discarded],
		});
		await restored.session.cancelPendingInputs([cancelled]);
		expect(restored.session.getPendingInputRecovery().map(input => input.id)).toEqual([kept]);
		await dispose(restored.session);
		const resumed = await reopen(file);
		expect(resumed.session.getPendingInputRecovery()).toMatchObject([
			{ id: kept, source: "compaction", text: "keep me", rawText: "  keep me\n", mode: "followUp" },
		]);
		expect(imageAttachmentSource(resumed.session.getPendingInputRecovery()[0]!.images![0]!)).toEqual({
			path: IMAGE_PATH,
			kind: "image",
		});
		await expect(resumed.session.confirmPendingInputs([discarded, cancelled])).rejects.toThrow("no longer available");
		expect(resumed.requests).toEqual([]);
	});

	it("durably cancels removed and cleared runtime entries before returning them to the editor", async () => {
		const { session, manager, agent } = setup();
		const ids: string[] = [];
		await session.withQueueDrainPaused(async () => {
			for (const text of ["remove me", "clear me"]) {
				const id = await session.stagePendingInput(text, "followUp", [IMAGE], { rawText: `  ${text}\n` });
				ids.push(id);
				await session.followUp(text, [IMAGE], { queuedInputId: id });
			}
			expect(session.removeQueuedMessage("remove me", "followUp")).toBe(true);
			const restored = session.clearQueue();
			expect(restored.followUp).toMatchObject([
				{
					text: "  clear me\n",
					images: [{ type: "image", mimeType: IMAGE.mimeType, data: IMAGE.data }],
				},
			]);
			expect(imageAttachmentSource(restored.followUp[0]!.images![0]!)).toEqual({ path: IMAGE_PATH, kind: "image" });
			expect(agent.hasQueuedMessages()).toBe(false);
			const cancelled = journal(await fileEntries(sessionFile(manager))).flatMap(event =>
				event.op === "cancel" ? event.ids : [],
			);
			expect(cancelled).toEqual(expect.arrayContaining(ids));
		});
		const file = sessionFile(manager);
		await dispose(session);
		const restored = await reopen(file);
		expect(restored.session.getPendingInputRecovery()).toEqual([]);
		await expect(restored.session.confirmPendingInputs(ids)).rejects.toThrow("no longer available");
	});

	it("leaves the queue intact when a durable removal tombstone cannot be written", async () => {
		const storage = new FaultingFileStorage();
		const { session, manager, agent } = setup({ storage });
		await session.withQueueDrainPaused(async () => {
			await session.followUp("do not lose on failed removal", [IMAGE]);
			storage.failure = "write";
			try {
				expect(() => session.removeQueuedMessage("do not lose on failed removal", "followUp")).toThrow(
					storage.error.message,
				);
				expect(session.getQueuedMessages().followUp).toEqual(["do not lose on failed removal"]);
				expect(
					agent
						.peekFollowUpQueue()
						.some(message => userTexts([message]).includes("do not lose on failed removal")),
				).toBe(true);
			} finally {
				storage.failure = undefined;
				await manager.recoverPersistenceFromCurrentState();
			}
			const recoveredJournal = journal(await fileEntries(sessionFile(manager)));
			expect(recoveredJournal.some(event => event.op === "cancel")).toBe(false);
			expect(recoveredJournal).toContainEqual(
				expect.objectContaining({
					op: "put",
					input: expect.objectContaining({
						text: "do not lose on failed removal",
						images: [expect.objectContaining({ data: IMAGE.data })],
					}),
				}),
			);
			expect(session.removeQueuedMessage("do not lose on failed removal", "followUp")).toBe(true);
		});
		const file = sessionFile(manager);
		await dispose(session);
		expect((await reopen(file)).session.getPendingInputRecovery()).toEqual([]);
	});

	it("refuses to replay raw compaction builtins as ordinary model prose without a host dispatcher", async () => {
		const original = setup();
		const id = await original.session.stagePendingInput("/new", "steer", undefined, { source: "compaction" });
		const file = sessionFile(original.manager);
		await dispose(original.session);
		const restored = await reopen(file);
		await expect(restored.session.confirmPendingInputs([id])).rejects.toThrow("command dispatcher");
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id, text: "/new", source: "compaction", state: "pending", requiresDispatch: true },
		]);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		await dispose(restored.session);
		expect((await reopen(file)).session.getPendingInputRecovery()).toMatchObject([{ id, state: "pending" }]);
	});

	it("dispatches a restored raw /new batch into the new session while completing the original UUIDs only after durable delivery", async () => {
		const original = setup();
		const newCommandId = await original.session.stagePendingInput("/new", "steer", undefined, {
			source: "compaction",
			submittedAt: SUBMITTED_AT,
		});
		const nextText = "next plain prompt";
		const nextId = await original.session.stagePendingInput(nextText, "followUp", undefined, {
			source: "compaction",
			submittedAt: SUBMITTED_AT + 1,
		});
		const originalFile = sessionFile(original.manager);
		await dispose(original.session);
		const restored = await reopen(originalFile, { responses: [{ content: ["SDK-host confirmed response"] }] });
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id: newCommandId, rawText: "/new", source: "compaction", requiresDispatch: true },
			{ id: nextId, rawText: nextText, source: "compaction", requiresDispatch: true },
		]);
		expect(restored.requests).toEqual([]);
		const proof: Array<{ file: string; primaryReceiptOnDisk: boolean; originAlreadyComplete: boolean }> = [];
		const completePendingInput = restored.session.completePendingInput.bind(restored.session);
		const complete = vi.spyOn(restored.session, "completePendingInput").mockImplementation(async id => {
			if (id === nextId) {
				const file = sessionFile(restored.manager);
				const currentEntries = await fileEntries(file);
				proof.push({
					file,
					primaryReceiptOnDisk: currentEntries.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							entry.queuedInputId === nextId &&
							entry.queuedInputPart === 0 &&
							userTexts([entry.message]).includes(nextText),
					),
					originAlreadyComplete: journal(await fileEntries(originalFile)).some(
						event => event.op === "complete" && event.ids.includes(nextId),
					),
				});
			}
			await completePendingInput(id);
		});
		const dispatched: string[] = [];
		expect(
			await restored.session.confirmPendingInputs([newCommandId, nextId], {
				dispatch: async input => {
					dispatched.push(input.id);
					await restored.session.markPendingInputInFlight(input.id);
					if (input.rawText === "/new") {
						expect(await restored.session.newSession()).toBe(true);
						await restored.session.completePendingInput(input.id);
						return;
					}
					await restored.session.prompt(input.rawText, {
						images: input.images,
						queuedInputId: input.id,
						streamingBehavior: input.mode,
						queueOnly: true,
					});
				},
			}),
		).toEqual({ confirmed: [newCommandId, nextId] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		await restored.manager.flush();
		const currentFile = sessionFile(restored.manager);
		expect(currentFile).not.toBe(originalFile);
		expect(dispatched).toEqual([newCommandId, nextId]);
		expect(proof).toEqual([{ file: currentFile, primaryReceiptOnDisk: true, originAlreadyComplete: false }]);
		expect(restored.requests).toHaveLength(1);
		expect(userTexts(restored.session.messages)).toEqual([nextText]);
		expect(
			restored.session.messages.some(
				message =>
					message.role === "assistant" &&
					message.content.some(part => part.type === "text" && part.text === "SDK-host confirmed response"),
			),
		).toBe(true);
		expect(JSON.stringify(restored.requests)).not.toContain(newCommandId);
		expect(JSON.stringify(restored.requests)).not.toContain(nextId);
		const originEntries = await fileEntries(originalFile);
		expect(journal(originEntries).flatMap(event => (event.op === "complete" ? event.ids : []))).toEqual(
			expect.arrayContaining([newCommandId, nextId]),
		);
		const currentEntries = await fileEntries(currentFile);
		expect(currentEntries.filter(entry => entry.type === "message" && entry.queuedInputId === nextId)).toHaveLength(
			1,
		);
		expect(journal(currentEntries).some(event => event.op === "put" && event.input.id === nextId)).toBe(false);
		await dispose(restored.session);
		complete.mockRestore();
		const reopenedOrigin = await reopen(originalFile);
		expect(reopenedOrigin.session.getPendingInputRecovery()).toEqual([]);
		expect(reopenedOrigin.requests).toEqual([]);
		const reopenedCurrent = await reopen(currentFile);
		expect(reopenedCurrent.session.getPendingInputRecovery()).toEqual([]);
		expect(userTexts(reopenedCurrent.session.messages)).toEqual([nextText]);
		expect(reopenedCurrent.requests).toEqual([]);
	});

	it("admits an SDK-host mixed prepared and raw confirmation in primary order without a direct raw overtake", async () => {
		const original = setup();
		const preparedText = "prepared A [Image #1]";
		const preparedRaw = "  original A [Image #1]\n";
		const rawText = "raw B [Image #1]";
		const rawImage = tagImageAttachmentSource(
			{
				type: "image",
				mimeType: IMAGE.mimeType,
				data: IMAGE.data,
			},
			"/private/originals/raw-b.png",
			"image",
		);
		const preparedId = await original.session.stagePendingInput(preparedText, "followUp", [IMAGE], {
			rawText: preparedRaw,
			source: "compaction",
			submittedAt: SUBMITTED_AT,
		});
		let rawId = "";
		const file = await preservePreparedForRestart(original, async () => {
			await original.session.followUp(preparedText, [IMAGE], { queuedInputId: preparedId });
			rawId = await original.session.stagePendingInput(rawText, "followUp", [rawImage], {
				source: "compaction",
				submittedAt: SUBMITTED_AT + 1,
			});
		});
		const restored = await reopen(file);
		restored.session.setFollowUpMode("one-at-a-time", false);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id: preparedId, mode: "followUp", rawText: preparedRaw, requiresDispatch: false },
			{ id: rawId, mode: "followUp", rawText, requiresDispatch: true },
		]);
		const rawAdmitted = Promise.withResolvers<void>();
		const releaseDispatcher = Promise.withResolvers<void>();
		const dispatched: string[] = [];
		const confirmation = restored.session.confirmPendingInputs([rawId, preparedId], {
			dispatch: async input => {
				dispatched.push(input.id);
				await restored.session.markPendingInputInFlight(input.id);
				await restored.session.prompt(input.rawText, {
					images: input.images,
					queuedInputId: input.id,
					streamingBehavior: input.mode,
					queueOnly: true,
				});
				rawAdmitted.resolve();
				await releaseDispatcher.promise;
			},
		});
		void confirmation.catch(error => rawAdmitted.reject(error));
		try {
			await rawAdmitted.promise;
			expect(restored.requests).toEqual([]);
			expect(restored.session.getQueuedMessages()).toMatchObject({
				steering: [],
				followUp: [preparedText, rawText],
				liveSteered: 0,
			});
			const primaries = restored.agent.peekFollowUpQueue().filter(message => message.role === "user");
			expect(userTexts(primaries)).toEqual([preparedText, rawText]);
			for (const [index, primary] of primaries.entries()) {
				if (primary.role !== "user" || typeof primary.content === "string")
					throw new Error("Expected queued primary images");
				expect(primary.content.find(part => part.type === "image")).toMatchObject(
					preparedImage(restored.manager, [preparedId, rawId][index]!),
				);
			}
		} finally {
			releaseDispatcher.resolve();
		}
		expect(await confirmation).toEqual({ confirmed: [preparedId, rawId] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		expect(dispatched).toEqual([rawId]);
		expect(restored.requests).toHaveLength(2);
		const providerPrimaries = restored.requests.map(request =>
			request.messages.findLast(message => message.role === "user"),
		);
		expect(providerPrimaries.map(message => message && userTexts([message])[0])).toEqual([preparedText, rawText]);
		for (const [index, primary] of providerPrimaries.entries()) {
			if (!primary || typeof primary.content === "string") throw new Error("Expected provider primary images");
			expect(primary.content.find(part => part.type === "image")).toMatchObject(
				preparedImage(restored.manager, [preparedId, rawId][index]!),
			);
		}
		expect(JSON.stringify(restored.requests[0])).toContain(IMAGE_PATH);
		expect(JSON.stringify(restored.requests[1])).toContain("/private/originals/raw-b.png");
		expect(JSON.stringify(restored.requests)).not.toContain(preparedId);
		expect(JSON.stringify(restored.requests)).not.toContain(rawId);
		const entries = await fileEntries(file);
		const receipts = entries.flatMap(entry =>
			entry.type === "message" &&
			entry.message.role === "user" &&
			(entry.queuedInputId === preparedId || entry.queuedInputId === rawId)
				? [entry.queuedInputId]
				: [],
		);
		expect(receipts).toEqual([preparedId, rawId]);
		const completed = journal(entries).flatMap(event => (event.op === "complete" ? event.ids : []));
		expect(completed.filter(id => id === preparedId)).toHaveLength(1);
		expect(completed.filter(id => id === rawId)).toHaveLength(1);
		await dispose(restored.session);
		const reopened = await reopen(file);
		expect(reopened.session.getPendingInputRecovery()).toEqual([]);
		expect(userTexts(reopened.session.messages)).toEqual([preparedText, rawText]);
		expect(reopened.requests).toEqual([]);
	});

	it.each(["write", "flush"] as const)(
		"rejects %s failure without admitting the callback or queue and retains the original",
		async failure => {
			const storage = new FaultingFileStorage();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, agent, manager, requests } = setup({
				storage,
				responses: [
					async () => {
						entered.resolve();
						await release.promise;
						return { content: ["running answer"] };
					},
				],
			});
			const running = session.prompt("running request");
			await entered.promise;
			const admitted = vi.fn();
			storage.failure = failure;
			try {
				await expect(
					session.prompt("  original [Image #1]\n", {
						images: [IMAGE],
						streamingBehavior: "followUp",
						onPromptAdmitted: admitted,
					}),
				).rejects.toThrow(storage.error.message);
				expect(admitted).not.toHaveBeenCalled();
				expect(agent.hasQueuedMessages()).toBe(false);
				expect(session.getPendingInputRecovery()).toMatchObject([
					{ text: "  original [Image #1]\n", rawText: "  original [Image #1]\n", images: [{ data: IMAGE.data }] },
				]);
			} finally {
				storage.failure = undefined;
				await manager.recoverPersistenceFromCurrentState();
				release.resolve();
				await running;
			}
			expect(JSON.stringify(requests)).not.toContain("original [Image #1]");
			const file = sessionFile(manager);
			await dispose(session);
			const restored = await reopen(file);
			const [input] = restored.session.getPendingInputRecovery();
			expect(input).toMatchObject({
				text: "  original [Image #1]\n",
				rawText: "  original [Image #1]\n",
				images: [{ data: IMAGE.data }],
			});
			expect(imageAttachmentSource(input!.images![0]!)).toEqual({ path: IMAGE_PATH, kind: "image" });
		},
	);

	it("rejects a first-file persistence failure without silently turning the input into a draft", async () => {
		const storage = new FaultingFileStorage();
		const { session, agent, manager, requests } = setup({ storage });
		storage.failure = "write";
		await expect(session.followUp("first file must persist", [IMAGE])).rejects.toThrow(storage.error.message);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(requests).toEqual([]);
		expect(session.getPendingInputRecovery()).toMatchObject([
			{ text: "first file must persist", images: [{ data: IMAGE.data }] },
		]);
		storage.failure = undefined;
		await manager.recoverPersistenceFromCurrentState();
		const file = sessionFile(manager);
		await dispose(session);
		expect((await reopen(file)).session.getPendingInputRecovery()).toMatchObject([
			{ text: "first file must persist", images: [{ data: IMAGE.data }] },
		]);
	});

	it("keeps the original payload recoverable when image normalization rejects admission", async () => {
		const { session, agent, manager } = setup();
		const normalize = vi
			.spyOn(imageLoading, "normalizeModelContextImages")
			.mockRejectedValueOnce(new Error("image normalization failed"));
		await expect(session.followUp("original image input", [IMAGE])).rejects.toThrow("image normalization failed");
		normalize.mockRestore();
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(session.getPendingInputRecovery()).toMatchObject([
			{ text: "original image input", rawText: "original image input", images: [{ data: IMAGE.data }] },
		]);
		const file = sessionFile(manager);
		await dispose(session);
		const restored = await reopen(file);
		const [input] = restored.session.getPendingInputRecovery();
		await restored.session.confirmPendingInputs([input!.id]);
		await restored.session.waitForIdle();
		expect(userTexts(restored.session.messages)).toEqual(["original image input"]);
	});

	it("retains an aborted normalization payload without acknowledging its admission callback", async () => {
		const runningStarted = Promise.withResolvers<void>();
		const releaseRunning = Promise.withResolvers<void>();
		const { session, agent, manager } = setup({
			responses: [
				async () => {
					runningStarted.resolve();
					await releaseRunning.promise;
					return { content: ["opening answer"] };
				},
			],
		});
		const running = session.prompt("opening request");
		await runningStarted.promise;
		const id = await session.stagePendingInput("aborted image input", "followUp", [IMAGE], {
			rawText: "  aborted image input\n",
		});
		const normalizing = Promise.withResolvers<void>();
		const releaseNormalization = Promise.withResolvers<void>();
		const normalize = vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			normalizing.resolve();
			await releaseNormalization.promise;
			return images;
		});
		const admitted = vi.fn();
		const admission = session.prompt("aborted image input", {
			images: [IMAGE],
			queuedInputId: id,
			streamingBehavior: "followUp",
			onPromptAdmitted: admitted,
		});
		await normalizing.promise;
		const aborting = session.abort();
		releaseNormalization.resolve();
		releaseRunning.resolve();
		await Promise.all([admission, aborting, running]);
		normalize.mockRestore();
		expect(admitted).not.toHaveBeenCalled();
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(userTexts(session.messages)).not.toContain("aborted image input");
		expect(session.getPendingInputRecovery()).toMatchObject([
			{ id, text: "aborted image input", rawText: "  aborted image input\n", images: [{ data: IMAGE.data }] },
		]);
		const file = sessionFile(manager);
		await dispose(session);
		const restored = await reopen(file);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id, rawText: "  aborted image input\n", images: [{ data: IMAGE.data }] },
		]);
	});

	it.each(["throw", "abort"] as const)(
		"retains queued originals across preparation %s without recording a delivered user",
		async failure => {
			const { session, agent, manager, requests } = setup();
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const prepare = agent.prepareQueuedMessages;
			agent.prepareQueuedMessages = async (messages, signal, queue, liveMessages) => {
				started.resolve();
				if (failure === "throw") throw new Error("queue preparation failed");
				await release.promise;
				return prepare?.(messages, signal, queue, liveMessages);
			};
			const id = await session.stagePendingInput("original before preparation", "steer", [IMAGE], {
				rawText: "  original before preparation\n",
			});
			await session.steer("original before preparation", [IMAGE], { queuedInputId: id });
			await started.promise;
			if (failure === "abort") {
				const aborting = session.abort();
				release.resolve();
				await aborting;
			}
			await session.waitForIdle();
			expect(requests).toEqual([]);
			expect(userTexts(session.messages)).toEqual([]);
			expect(
				agent.peekSteeringQueue().some(message => userTexts([message]).includes("original before preparation")),
			).toBe(true);
			const file = sessionFile(manager);
			await dispose(session);
			const restored = await reopen(file);
			expect(restored.session.getPendingInputRecovery()).toMatchObject([
				{
					id,
					text: "original before preparation",
					rawText: "  original before preparation\n",
					images: [{ data: IMAGE.data }],
				},
			]);
			expect(restored.agent.hasQueuedMessages()).toBe(false);
			await restored.session.confirmPendingInputs([id]);
			await restored.session.waitForIdle();
			expect(userTexts(restored.session.messages)).toEqual(["original before preparation"]);
		},
	);

	it("fails a native claim closed when its in-flight durability boundary rejects", async () => {
		const storage = new FaultingFileStorage();
		const entered = Promise.withResolvers<void>();
		const permitClaim = Promise.withResolvers<void>();
		const claimReturned = Promise.withResolvers<void>();
		let claimWasRejected = false;
		let abortedBeforeReturn = false;
		const { session, agent, manager, requests } = setup({
			storage,
			streamFn: async (_model, _context, options) => {
				const live = options?.liveSteering;
				const signal = options?.signal;
				if (!live || !signal) throw new Error("Expected native live steering");
				const stream = new AssistantMessageEventStream();
				signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
				entered.resolve();
				await live.wait(signal);
				await permitClaim.promise;
				claimWasRejected = (await live.claim(signal)) === undefined;
				abortedBeforeReturn = signal.aborted;
				claimReturned.resolve();
				return stream;
			},
		});
		const id = await session.stagePendingInput("native boundary original", "steer", undefined, {
			rawText: "  native boundary original\n",
		});
		const running = session.prompt("opening request");
		await entered.promise;
		await session.steer("native boundary original", undefined, { queuedInputId: id });
		storage.failure = "flush";
		permitClaim.resolve();
		await claimReturned.promise;
		try {
			expect(claimWasRejected).toBe(true);
			expect(abortedBeforeReturn).toBe(true);
		} finally {
			storage.failure = undefined;
			await manager.recoverPersistenceFromCurrentState();
			await session.abort();
			await running;
		}
		expect(userTexts(session.messages)).not.toContain("native boundary original");
		expect(requests).toHaveLength(1);
		expect(agent.peekLiveSteeredMessages()).toEqual([]);
		const file = sessionFile(manager);
		await dispose(session);
		const restored = await reopen(file);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id, text: "native boundary original", rawText: "  native boundary original\n" },
		]);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
	});

	it("verifies the latest durable journal when a synchronous append supersedes an authoritative repair", async () => {
		const storage = new FaultingFileStorage();
		const { session, manager } = setup({ storage });
		const id = await session.stagePendingInput("keep the repair original", "followUp", [IMAGE]);
		session.releasePendingInput(id);
		const publish = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementationOnce(async (file, content, options) => {
			manager.appendCustomEntry("repair-race", { retained: true }, { durable: true, synchronous: true });
			await publish(file, content, options);
		});

		await manager.recoverPersistenceFromCurrentState();
		await manager.flush();
		const entries = await fileEntries(sessionFile(manager));
		expect(entries.some(entry => entry.type === "custom" && entry.customType === "repair-race")).toBe(true);
		expect(
			journal(entries)
				.filter(event => event.op === "put")
				.map(event => event.input.id),
		).toEqual([id]);
		expect(session.getPendingInputRecovery()).toMatchObject([
			{ id, text: "keep the repair original", images: [{ data: IMAGE.data }] },
		]);
		await dispose(session);
		const restored = await reopen(sessionFile(manager));
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{ id, text: "keep the repair original", images: [{ data: IMAGE.data }] },
		]);
		expect(restored.requests).toEqual([]);
	});

	it.each(["abort", "dispose"] as const)(
		"journals native claims before return and quarantines possibly delivered input on %s",
		async stop => {
			const entered = Promise.withResolvers<void>();
			const claimed = Promise.withResolvers<void>();
			let first = true;
			let claimedDiskState: QueuedInputJournalEvent | undefined;
			let id = "";
			let file = "";
			const fallback = createMockModel({ handler: { content: ["confirmed answer"] } });
			const fixture = setup({
				streamFn: async (model, context, options) => {
					if (!first) return fallback.stream(model, context, options);
					first = false;
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("Expected native live steering");
					const stream = new AssistantMessageEventStream();
					signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
					entered.resolve();
					await live.wait(signal);
					const claim = await live.claim(signal);
					if (!claim) throw new Error("Expected durable user claim");
					if (stop === "dispose") claim.accept();
					claimedDiskState = journal(await fileEntries(file)).findLast(
						event => event.op === "state" && event.ids.includes(id),
					);
					claimed.resolve();
					return stream;
				},
			});
			id = await fixture.session.stagePendingInput("possibly delivered native steer", "steer", undefined, {
				rawText: "  possibly delivered native steer\n",
				submittedAt: SUBMITTED_AT,
			});
			file = sessionFile(fixture.manager);
			const running = fixture.session.prompt("opening request");
			await entered.promise;
			await fixture.session.steer("possibly delivered native steer", undefined, { queuedInputId: id });
			await claimed.promise;
			expect(claimedDiskState).toMatchObject({ op: "state", state: "in-flight", ids: [id] });
			if (stop === "dispose") await dispose(fixture.session);
			else await fixture.session.abort();
			await running;
			if (stop === "abort") {
				expect(fixture.agent.hasQueuedMessages()).toBe(false);
				expect(fixture.session.getPendingInputRecovery()).toMatchObject([
					{ id, state: "in-flight", rawText: "  possibly delivered native steer\n" },
				]);
				await fixture.session.prompt("unrelated after native abort");
				expect(userTexts(fixture.session.messages)).not.toContain("possibly delivered native steer");
				await dispose(fixture.session);
			}
			const restored = await reopen(file);
			expect(restored.session.getPendingInputRecovery()).toMatchObject([
				{
					id,
					state: "in-flight",
					text: "possibly delivered native steer",
					rawText: "  possibly delivered native steer\n",
					submittedAt: SUBMITTED_AT,
				},
			]);
			expect(restored.agent.hasQueuedMessages()).toBe(false);
			expect(restored.requests).toEqual([]);
			expect(await restored.session.confirmPendingInputs([id])).toEqual({ confirmed: [id] });
			await restored.session.waitForIdle();
			expect(
				userTexts(restored.session.messages).filter(text => text === "possibly delivered native steer"),
			).toHaveLength(1);
			await expect(restored.session.confirmPendingInputs([id])).rejects.toThrow("no longer available");
		},
	);

	it("leaves non-durable native steering's original abort restoration intact", async () => {
		const claimed = Promise.withResolvers<void>();
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({
			initialState: { model: mock.model },
			streamFn: async (_model, _context, options) => {
				const signal = options?.signal;
				const live = options?.liveSteering;
				if (!signal || !live) throw new Error("Expected native live steering");
				const stream = new AssistantMessageEventStream();
				signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
				await live.wait(signal);
				if (!(await live.claim(signal))) throw new Error("Expected internal claim");
				claimed.resolve();
				return stream;
			},
		});
		const internal: AgentMessage = {
			role: "user",
			content: "internal steering",
			attribution: "agent",
			timestamp: SUBMITTED_AT,
		};
		const running = agent.prompt("opening");
		agent.steer(internal);
		await claimed.promise;
		agent.abort();
		await running;
		expect(agent.peekSteeringQueue()).toEqual([internal]);
		expect(agent.peekLiveSteeredMessages()).toEqual([]);
		expect(agent.state.messages).not.toContain(internal);
	});

	it.each(["fork", "branch", "copy", "import"] as const)(
		"does not inherit origin input IDs through a %s",
		async operation => {
			const original = setup({ withModel: false });
			original.manager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
			original.manager.appendMessage(createAssistantMessage("seed answer"));
			const originId = await original.session.stagePendingInput("origin-only input", "followUp", [IMAGE]);
			const originFile = sessionFile(original.manager);
			await dispose(original.session);
			let copied: SessionManager;
			if (operation === "fork") {
				copied = await SessionManager.forkFrom(originFile, directory.path(), directory.join("copies"), undefined, {
					copyArtifacts: false,
					suppressBreadcrumb: true,
				});
			} else {
				const source = await SessionManager.open(originFile, directory.join("sessions"), undefined, {
					suppressBreadcrumb: true,
				});
				if (operation === "branch") {
					const leaf = source.getLeafId();
					if (!leaf) throw new Error("Expected source branch leaf");
					source.createBranchedSession(leaf);
					copied = source;
				} else if (operation === "copy") {
					copied = await source.persistCopy({ sessionDir: directory.join("copies"), suppressBreadcrumb: true });
					await source.close();
				} else {
					copied = SessionManager.create(directory.path(), directory.join("imports"));
					for (const entry of source.getBranch()) {
						if (entry.type === "message") {
							if (entry.message.role === "branchSummary" || entry.message.role === "compactionSummary") {
								throw new Error("Expected a persistable transcript message");
							}
							copied.appendMessage(entry.message);
						} else if (entry.type === "custom")
							copied.appendCustomEntry(entry.customType, structuredClone(entry.data));
					}
					await copied.ensureOnDisk();
					await source.close();
				}
			}
			const target = setup({ manager: copied, withModel: false });
			expect(target.session.getPendingInputRecovery()).toEqual([]);
			await expect(target.session.confirmPendingInputs([originId])).rejects.toThrow("no longer available");
			const ownId = await target.session.stagePendingInput("current-only input", "steer");
			target.session.releasePendingInput(ownId);
			expect(target.session.getPendingInputRecovery().map(input => input.id)).toEqual([ownId]);
			const targetFile = sessionFile(copied);
			await dispose(target.session);
			const restoredTarget = await reopen(targetFile, { withModel: false });
			expect(restoredTarget.session.getPendingInputRecovery().map(input => input.id)).toEqual([ownId]);
			const restoredOrigin = await reopen(originFile, { withModel: false });
			expect(restoredOrigin.session.getPendingInputRecovery().map(input => input.id)).toEqual([originId]);
			expect(restoredTarget.requests).toEqual([]);
			expect(restoredOrigin.requests).toEqual([]);
		},
	);

	it("scopes pending records to the active tree branch and restores each branch's own records", async () => {
		const { session, manager, agent, requests } = setup({ withModel: false });
		manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const root = manager.appendMessage(createAssistantMessage("root answer"));
		const first = await session.stagePendingInput("branch A input", "followUp");
		session.releasePendingInput(first);
		const leafA = manager.appendMessage(createAssistantMessage("branch A anchor"));
		agent.replaceMessages(manager.buildSessionContext().messages);
		expect(session.getPendingInputRecovery().map(input => input.id)).toEqual([first]);
		expect((await session.navigateTree(root)).cancelled).toBe(false);
		expect(session.getPendingInputRecovery()).toEqual([]);
		const second = await session.stagePendingInput("branch B input", "steer");
		session.releasePendingInput(second);
		const leafB = manager.appendMessage(createAssistantMessage("branch B anchor"));
		agent.replaceMessages(manager.buildSessionContext().messages);
		expect((await session.navigateTree(leafA)).cancelled).toBe(false);
		expect(session.getPendingInputRecovery().map(input => input.id)).toEqual([first]);
		expect((await session.navigateTree(leafB)).cancelled).toBe(false);
		expect(session.getPendingInputRecovery().map(input => input.id)).toEqual([second]);
		const file = sessionFile(manager);
		await manager.flush();
		await dispose(session);
		expect(
			(await reopen(file, { withModel: false })).session.getPendingInputRecovery().map(input => input.id),
		).toEqual([second]);
		expect(requests).toEqual([]);
	});

	it("drops a prepared confirmation after real flush completion is delayed across sibling navigation and recovers it on its original branch", async () => {
		const original = setup();
		original.manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const root = original.manager.appendMessage(createAssistantMessage("root answer"));
		const leafB = original.manager.appendMessage(createAssistantMessage("branch B anchor"));
		original.agent.replaceMessages(original.manager.buildSessionContext().messages);
		expect((await original.session.navigateTree(root)).cancelled).toBe(false);
		original.manager.appendMessage(createAssistantMessage("branch A start"));
		const text = "prepared branch A input [Image #1]";
		const id = await original.session.stagePendingInput(text, "followUp", [IMAGE], { submittedAt: SUBMITTED_AT });
		let leafA = "";
		const file = await preservePreparedForRestart(original, async () => {
			await original.session.followUp(text, [IMAGE], { queuedInputId: id });
			leafA = original.manager.appendMessage(createAssistantMessage("branch A anchor"));
		});
		const restored = await reopen(file);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([{ id, requiresDispatch: false }]);
		const flushed = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const flush = restored.manager.flush.bind(restored.manager);
		let delayNextFlush = true;
		const delayedFlush = vi.spyOn(restored.manager, "flush").mockImplementation(async () => {
			await flush();
			if (!delayNextFlush) return;
			delayNextFlush = false;
			flushed.resolve();
			await releaseFlush.promise;
		});
		const enqueued: AgentMessage[] = [];
		const stopObserving = restored.agent.onQueueChange(() => {
			enqueued.push(...restored.agent.peekSteeringQueue(), ...restored.agent.peekFollowUpQueue());
		});
		const confirmation = restored.session.confirmPendingInputs([id]).then(
			() => undefined,
			error => error,
		);
		await flushed.promise;
		let siblingMessages: AgentMessage[] = [];
		let siblingBranch: string[] = [];
		try {
			expect((await restored.session.navigateTree(leafB)).cancelled).toBe(false);
			siblingMessages = structuredClone(restored.session.messages);
			siblingBranch = restored.manager.getBranch().map(entry => entry.id);
			expect(restored.session.getPendingInputRecovery()).toEqual([]);
			expect(restored.requests).toEqual([]);
		} finally {
			releaseFlush.resolve();
		}
		expect(await confirmation).toBeInstanceOf(PromptDroppedError);
		delayedFlush.mockRestore();
		await restored.session.waitForIdle();
		stopObserving();
		expect(enqueued).toEqual([]);
		expect(restored.agent.hasQueuedMessages()).toBe(false);
		expect(restored.requests).toEqual([]);
		expect(restored.manager.getLeafId()).toBe(leafB);
		expect(restored.manager.getBranch().map(entry => entry.id)).toEqual(siblingBranch);
		expect(restored.session.messages).toEqual(siblingMessages);
		expect((await fileEntries(file)).some(entry => entry.type === "message" && entry.queuedInputId === id)).toBe(
			false,
		);
		expect((await restored.session.navigateTree(leafA)).cancelled).toBe(false);
		expect(restored.session.getPendingInputRecovery()).toMatchObject([
			{
				id,
				mode: "followUp",
				text,
				requiresDispatch: false,
				images: [{ data: IMAGE.data }],
			},
		]);
		expect(await restored.session.confirmPendingInputs([id])).toEqual({ confirmed: [id] });
		await restored.session.waitForIdle();
		await restored.session.settleInFlightMessagePersistence();
		expect(restored.requests).toHaveLength(1);
		expect(userTexts(restored.session.messages).filter(value => value === text)).toHaveLength(1);
		expect(
			(await fileEntries(file)).filter(
				entry => entry.type === "message" && entry.message.role === "user" && entry.queuedInputId === id,
			),
		).toHaveLength(1);
	});

	it("does not re-offer the same submission on an older branch after a receipt on its sibling", async () => {
		const { session, manager, agent } = setup();
		manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		manager.appendMessage(createAssistantMessage("root answer"));
		const id = await session.stagePendingInput("one submission across branches", "followUp");
		session.releasePendingInput(id);
		const common = manager.appendMessage(createAssistantMessage("shared branch point"));
		const originalLeaf = manager.appendMessage(createAssistantMessage("original branch"));
		agent.replaceMessages(manager.buildSessionContext().messages);
		expect((await session.navigateTree(common)).cancelled).toBe(false);
		manager.appendMessage(createAssistantMessage("sibling branch"));
		agent.replaceMessages(manager.buildSessionContext().messages);
		const complete = vi.spyOn(session, "completePendingInput").mockImplementation(async () => {});
		await session.confirmPendingInputs([id]);
		await session.waitForIdle();
		await session.settleInFlightMessagePersistence();
		await manager.flush();
		expect(userTexts(session.messages).filter(text => text === "one submission across branches")).toHaveLength(1);
		expect((await session.navigateTree(originalLeaf)).cancelled).toBe(false);
		expect(userTexts(session.messages)).not.toContain("one submission across branches");
		expect(session.getPendingInputRecovery()).toEqual([]);
		const file = sessionFile(manager);
		const entries = await fileEntries(file);
		expect(entries.some(entry => entry.type === "message" && entry.queuedInputId === id)).toBe(true);
		expect(journal(entries).some(event => event.op === "complete" && event.ids.includes(id))).toBe(false);
		await dispose(session);
		complete.mockRestore();
		const restored = await reopen(file);
		expect(restored.session.getPendingInputRecovery()).toEqual([]);
		await expect(restored.session.confirmPendingInputs([id])).rejects.toThrow("no longer available");
		expect(restored.requests).toEqual([]);
	});

	it("changes recovery scope on switch and new-session without losing the source session's records", async () => {
		const first = setup({ withModel: false });
		const firstId = await first.session.stagePendingInput("first session input", "followUp");
		first.session.releasePendingInput(firstId);
		const firstFile = sessionFile(first.manager);
		const second = setup({ withModel: false });
		const secondId = await second.session.stagePendingInput("second session input", "steer");
		const secondFile = sessionFile(second.manager);
		await dispose(second.session);
		expect(await first.session.switchSession(secondFile, { keepModel: true })).toBe(true);
		expect(first.session.getPendingInputRecovery().map(input => input.id)).toEqual([secondId]);
		expect(first.agent.hasQueuedMessages()).toBe(false);
		expect(await first.session.newSession()).toBe(true);
		expect(first.session.getPendingInputRecovery()).toEqual([]);
		const newId = await first.session.stagePendingInput("new session input", "followUp");
		first.session.releasePendingInput(newId);
		const newFile = sessionFile(first.manager);
		for (const [file, id] of [
			[firstFile, firstId],
			[secondFile, secondId],
			[newFile, newId],
		]) {
			expect(await first.session.switchSession(file!, { keepModel: true })).toBe(true);
			expect(first.session.getPendingInputRecovery().map(input => input.id)).toEqual([id]);
			expect(first.agent.hasQueuedMessages()).toBe(false);
		}
		expect(first.requests).toEqual([]);
	});
});
