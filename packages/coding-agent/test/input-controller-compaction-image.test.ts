/**
 * Images attached during compaction survive the compaction queue:
 * `queueCompactionMessage` carries them (consuming the pending-image state) and
 * `flushCompactionQueue` forwards them on delivery. Restoring queued
 * image-messages into a draft that already holds images keeps the merged
 * `[Image #N]` markers aligned with the merged `pendingImages` order (#2531).
 */

import { beforeAll, describe, expect, mock, test } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { imageAttachmentSource, tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { Composer } from "../src/ui/composer/composer";
import { QueueModel } from "../src/ui/dock/queue";
import { initTheme } from "../src/ui/theme/service";
import { pngImage as img } from "./helpers/tcodingagen16";

function setImageDraft(composer: Composer, text: string, images: ImageContent[], links: string[]): void {
	composer.setDraft(text, images);
	composer.pendingImageLinks.splice(0, composer.pendingImageLinks.length, ...links);
}

beforeAll(() => {
	initTheme();
});

type PromptOpts =
	| { streamingBehavior?: "steer" | "followUp"; images?: ImageContent[]; queuedInputId?: string }
	| undefined;

function makeCtx(
	initialQueue: (Omit<CompactionQueuedMessage, "queuedInputId"> & { queuedInputId?: string })[] = [],
	initialSessionQueue: { steering?: RestoredQueuedMessage[]; followUp?: RestoredQueuedMessage[] } = {},
) {
	const promptCalls: Array<{ text: string; opts: PromptOpts }> = [];
	const steerCalls: Array<{ text: string; images?: ImageContent[] }> = [];
	const followUpCalls: Array<{ text: string; images?: ImageContent[] }> = [];
	const steering = [...(initialSessionQueue.steering ?? [])];
	const followUp = [...(initialSessionQueue.followUp ?? [])];
	let nextInputId = 0;

	const session = {
		isStreaming: false,
		isCompacting: false,
		extensionRunner: undefined,
		customCommands: [] as Array<{ command: { name: string } }>,
		stagePendingInput: mock(
			async (_text: string, _mode: "steer" | "followUp", _images?: ImageContent[], _options?: unknown) =>
				`pending-${++nextInputId}`,
		),
		updatePendingInputDispatch: mock(async (_id: string, _text: string, _images?: ImageContent[]) => {}),
		markPendingInputInFlight: mock(async (_id: string) => {}),
		completePendingInput: mock(async (_id: string) => {}),
		releasePendingInput: mock((_id: string) => {}),
		cancelPendingInputs: mock(async (_ids?: readonly string[]) => {}),
		peekLastQueuedInputId: () => undefined,
		getPendingInputRecovery: () => [],
		getQueuedMessages: () => ({
			steering: steering.map(entry => entry.text),
			followUp: followUp.map(entry => entry.text),
		}),
		clearQueue: () => ({ steering: steering.splice(0), followUp: followUp.splice(0) }),
		dropQueuedMessages: mock((_messages: Iterable<unknown>) => {}),
		prompt: mock(async (text: string, opts?: PromptOpts): Promise<void> => {
			promptCalls.push({ text, opts });
		}),
		steer: mock(async (text: string, images?: ImageContent[]): Promise<void> => {
			steerCalls.push({ text, images });
			steering.push({ text, images });
		}),
		followUp: mock(async (text: string, images?: ImageContent[]): Promise<void> => {
			followUpCalls.push({ text, images });
			followUp.push({ text, images });
		}),
	};
	const editor = new Composer();
	const ctx = {
		session,
		viewSession: session,
		sessionManager: { getSessionId: () => "session", getLeafId: () => null },
		compactionQueuedMessages: initialQueue.map((entry, index) => ({
			...entry,
			queuedInputId: entry.queuedInputId ?? `recovered-${index}`,
		})),
		hud: { queue: new QueueModel() },
		composer: editor,
		keybindings: { keysFor: () => ["alt+up"] },
		fileSlashCommands: new Set<string>(),
		skillCommands: new Map(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (text: string) => text.startsWith("/"),
		recordLocalSubmission: () => () => {},
		async withLocalSubmission<T>(_text: string, fn: () => Promise<T>): Promise<T> {
			return await fn();
		},
		updatePendingMessagesDisplay: () => helpers.updatePendingMessagesDisplay(),
		showError: mock((_message: string) => {}),
		showStatus: mock((_message: string) => {}),
		showWarning: mock((_message: string) => {}),
		settings: Settings.isolated(),
		isGuidedGoalInterviewActive: () => false,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.queueCompactionMessage = helpers.queueCompactionMessage.bind(helpers);
	ctx.flushCompactionQueue = helpers.flushCompactionQueue.bind(helpers);
	ctx.dispatchPendingInput = helpers.dispatchPendingInput.bind(helpers);

	return { ctx, editor, session, promptCalls, steerCalls, followUpCalls };
}

describe("compaction queue image forwarding", () => {
	test("queueCompactionMessage stores images and consumes pending-image state", async () => {
		const image = img("aGVsbG8=");
		const { ctx } = makeCtx();
		ctx.composer.pendingImages.push(image);
		ctx.composer.pendingImageLinks.push("clipboard");
		ctx.composer.setRichText(["look at this screenshot"], [image], ["clipboard"]);

		await new UiHelpers(ctx).queueCompactionMessage("look at this screenshot", "steer", [image]);

		expect(ctx.compactionQueuedMessages).toMatchObject([
			{ queuedInputId: "pending-1", text: "look at this screenshot", mode: "steer", images: [image] },
		]);
		// Pending state is consumed so the next message does not resend the image.
		expect(ctx.composer.pendingImages).toEqual([]);
		expect(ctx.composer.pendingImageLinks).toEqual([]);
	});

	test("empty image list is normalized to undefined on the queued entry", async () => {
		const { ctx } = makeCtx();
		await new UiHelpers(ctx).queueCompactionMessage("no images here", "followUp", []);
		expect(ctx.compactionQueuedMessages).toMatchObject([
			{ queuedInputId: "pending-1", text: "no images here", mode: "followUp", images: undefined },
		]);
	});

	test("flush forwards the first queued prompt's images via session.prompt", async () => {
		const image = img("d29ybGQ=");
		const { ctx, promptCalls } = makeCtx([{ text: "describe this", mode: "steer", images: [image] }]);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await Promise.resolve();
		await Promise.resolve();

		expect(promptCalls).toHaveLength(1);
		expect(promptCalls[0].text).toBe("describe this");
		expect(promptCalls[0].opts?.images).toEqual([image]);
	});

	test("willRetry flush forwards a follow-up's images via session.followUp", async () => {
		const image = img("Zm9v");
		const { ctx, followUpCalls } = makeCtx([{ text: "and this one", mode: "followUp", images: [image] }]);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });

		expect(followUpCalls).toEqual([{ text: "and this one", images: [image] }]);
	});
});

describe("compaction queue Alt+Up restore", () => {
	test("drains a compaction-queued skill and returns its images to the pending buffer", async () => {
		const image = img("YmF6");
		const { ctx } = makeCtx([
			{ text: "/skill:foo bar", mode: "followUp", images: undefined },
			{ text: "look", mode: "steer", images: [image] },
		]);
		expect(await new InputController(ctx).restoreQueuedMessagesToEditor()).toBe(2);
		expect(ctx.composer.expandedText()).toBe("look\n\n/skill:foo bar");
		expect(ctx.composer.pendingImages).toEqual([image]);
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	test("session and compaction queues restore in pending-bar order", async () => {
		const { ctx, session } = makeCtx(
			[
				{ text: "compaction steer", mode: "steer", images: undefined },
				{ text: "compaction followup", mode: "followUp", images: undefined },
			],
			{ steering: [{ text: "session steer" }], followUp: [{ text: "session followup" }] },
		);
		ctx.updatePendingMessagesDisplay();
		expect(ctx.hud.queue.groups()).toEqual([
			{ kind: "steering", messages: [["session steer"], "compaction steer"] },
			{ kind: "follow-up", messages: [["session followup"], "compaction followup"] },
		]);

		const controller = new InputController(ctx);
		const restored = await controller.restoreQueuedMessagesToEditor();
		expect(restored).toBe(4);
		expect(ctx.composer.expandedText()).toBe(
			"session steer\n\ncompaction steer\n\nsession followup\n\ncompaction followup",
		);
		expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: [] });
		expect(ctx.hud.queue.groups()).toEqual([]);
		expect(await controller.restoreQueuedMessagesToEditor()).toBe(0);
	});
});

/**
 * Restore path: when the editor draft already holds pending image(s) and a
 * queued image-message is restored (Alt+Up, Esc-abort, …), the merged text's
 * `[Image #N]` markers must still map positionally to `pendingImages`. The
 * old code prepended queued text but appended queued images, so the queued
 * markers (1..K) collided with the draft markers (1..M) and resolved to the
 * wrong images at submit time.
 */
describe("restoreQueuedMessagesToEditor image marker alignment", () => {
	function makeRestoreCtx(opts: {
		draftText?: string;
		draftImages?: ImageContent[];
		queued?: { text: string; images?: ImageContent[] }[];
	}) {
		const { ctx, editor } = makeCtx([], { steering: opts.queued });
		editor.setDraft(opts.draftText ?? "", opts.draftImages);
		return { ctx, editor };
	}

	test("renumbers queued markers when the draft already holds a pending image", async () => {
		const draftImg = img("ZHJhZnQ=");
		const queuedImg = img("cXVldWVk");
		const { ctx, editor } = makeRestoreCtx({
			draftText: "[Image #1] draft text",
			draftImages: [draftImg],
			queued: [{ text: "[Image #1] queued text", images: [queuedImg] }],
		});

		const restored = await new InputController(ctx).restoreQueuedMessagesToEditor();

		// The draft marker stays at #1 (its image kept slot 0); the queued
		// marker is bumped to #2 because the queued image is appended at slot 1.
		expect(restored).toBe(1);
		expect(editor.expandedText()).toBe('<IMG id="2"/> queued text\n\n<IMG id="1"/> draft text');
		expect(ctx.composer.pendingImages).toEqual([draftImg, queuedImg]);
		expect(
			editor
				.richText()
				.filter(part => typeof part !== "string" && part.type === "image")
				.map(part => (part as { n: number }).n)
				.sort((a, b) => a - b),
		).toEqual([1, 2]);
		// Marker → image positional mapping after restore.
		expect(ctx.composer.pendingImages[0]).toBe(draftImg); // matches [Image #1]
		expect(ctx.composer.pendingImages[1]).toBe(queuedImg); // matches [Image #2]
	});

	test("preserves the WxH metadata tail when renumbering", async () => {
		const draftImg = img("ZHJhZnQ=");
		const queuedImg = img("cXVldWVk");
		const { ctx, editor } = makeRestoreCtx({
			draftText: "[Image #1, 100x100]",
			draftImages: [draftImg],
			queued: [{ text: "look [Image #1, 800x600] now", images: [queuedImg] }],
		});

		await new InputController(ctx).restoreQueuedMessagesToEditor();

		expect(editor.expandedText()).toBe('look <IMG id="2" size="800x600"/> now\n\n<IMG id="1" size="100x100"/>');
	});

	test("accumulates the offset across multiple queued image-messages", async () => {
		const draftImg = img("ZHJhZnQ=");
		const queued1 = img("cTE=");
		const queued2a = img("cTJh");
		const queued2b = img("cTJi");
		const { ctx, editor } = makeRestoreCtx({
			draftText: "see [Image #1]",
			draftImages: [draftImg],
			queued: [
				{ text: "first [Image #1]", images: [queued1] },
				{ text: "second [Image #1] and [Image #2]", images: [queued2a, queued2b] },
			],
		});

		await new InputController(ctx).restoreQueuedMessagesToEditor();

		// msg1 markers shift by 1 (draft images), msg2 markers shift by 1+1=2.
		expect(editor.expandedText()).toBe(
			'first <IMG id="2"/>\n\nsecond <IMG id="3"/> and <IMG id="4"/>\n\nsee <IMG id="1"/>',
		);
		expect(ctx.composer.pendingImages).toEqual([draftImg, queued1, queued2a, queued2b]);
	});

	test("leaves the queued text untouched when the draft has no pending images", async () => {
		const queuedImg = img("cXVldWVk");
		const { ctx, editor } = makeRestoreCtx({
			queued: [{ text: "[Image #1] queued", images: [queuedImg] }],
		});

		await new InputController(ctx).restoreQueuedMessagesToEditor();

		expect(editor.expandedText()).toBe('<IMG id="1"/> queued');
		expect(ctx.composer.pendingImages).toEqual([queuedImg]);
	});
});

describe("durable composer admission", () => {
	test("real Enter awaits durable staging, rejects duplicate Enter, and preserves a newer draft", async () => {
		const original = tagImageAttachmentSource(img("b3JpZ2luYWw="), "/tmp/original.png", "image");
		const newer = img("bmV3ZXI=");
		const { ctx, editor, session } = makeCtx();
		session.isCompacting = true;
		const persisted = Promise.withResolvers<string>();
		const queued = Promise.withResolvers<void>();
		session.stagePendingInput.mockImplementation(() => persisted.promise);
		const queue = ctx.queueCompactionMessage;
		ctx.queueCompactionMessage = async (text, mode, images, options) => {
			await queue(text, mode, images, options);
			queued.resolve();
		};
		const history = mock((_text: string) => {});
		editor.addToHistory = history;
		new InputController(ctx).setupEditorSubmitHandler();
		setImageDraft(editor, "inspect [Image #1]", [original], ["/tmp/original.png"]);

		editor.submit();
		editor.submit();
		expect(session.stagePendingInput).toHaveBeenCalledTimes(1);
		expect(editor.expandedText()).toBe('inspect <IMG id="1"/>');
		expect(editor.pendingImages).toEqual([original]);
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(history).not.toHaveBeenCalled();
		expect(ctx.showStatus).not.toHaveBeenCalled();

		setImageDraft(editor, "a newer draft [Image #1]", [newer], ["/tmp/newer.png"]);
		persisted.resolve("durable-enter");
		await queued.promise;

		expect(editor.expandedText()).toBe('a newer draft <IMG id="1"/>');
		expect(editor.pendingImages).toEqual([newer]);
		expect(editor.pendingImageLinks).toEqual(["/tmp/newer.png"]);
		expect(ctx.compactionQueuedMessages).toMatchObject([
			{
				queuedInputId: "durable-enter",
				text: 'inspect <IMG id="1"/>',
				mode: "steer",
				images: [original],
				imageLinks: ["/tmp/original.png"],
			},
		]);
		expect(imageAttachmentSource(ctx.compactionQueuedMessages[0].images![0])).toEqual({
			path: "/tmp/original.png",
			kind: "image",
		});
	});

	test("real Enter persistence failure leaves the sole draft, images, and history untouched", async () => {
		const image = tagImageAttachmentSource(img("a2VlcA=="), "/tmp/keep.png", "image");
		const { ctx, editor, session } = makeCtx();
		session.isCompacting = true;
		const persisted = Promise.withResolvers<string>();
		const failed = Promise.withResolvers<void>();
		session.stagePendingInput.mockImplementation(() => persisted.promise);
		ctx.showError = () => failed.resolve();
		const history = mock((_text: string) => {});
		editor.addToHistory = history;
		new InputController(ctx).setupEditorSubmitHandler();
		setImageDraft(editor, "  retain [Image #1]  ", [image], ["/tmp/keep.png"]);

		editor.submit();
		persisted.reject(new Error("journal unavailable"));
		await failed.promise;

		expect(editor.expandedText()).toBe('  retain <IMG id="1"/>  ');
		expect(editor.pendingImages).toEqual([image]);
		expect(editor.pendingImageLinks).toEqual(["/tmp/keep.png"]);
		expect(imageAttachmentSource(editor.pendingImages[0])?.path).toBe("/tmp/keep.png");
		expect(history).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(ctx.showStatus).not.toHaveBeenCalled();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	test("CtrlEnter stages before clearing or acknowledging a compaction draft", async () => {
		const image = img("Zm9sbG93dXA=");
		const { ctx, editor, session } = makeCtx();
		session.isCompacting = true;
		const persisted = Promise.withResolvers<string>();
		session.stagePendingInput.mockImplementation(() => persisted.promise);
		setImageDraft(editor, "later [Image #1]", [image], ["/tmp/later.png"]);
		const submit = new InputController(ctx).handleFollowUp();
		expect(editor.expandedText()).toBe('later <IMG id="1"/>');
		expect(editor.pendingImages).toEqual([image]);
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(ctx.showStatus).not.toHaveBeenCalled();
		persisted.resolve("durable-followup");
		await submit;
		expect(editor.expandedText()).toBe("");
		expect(ctx.compactionQueuedMessages).toMatchObject([
			{ queuedInputId: "durable-followup", mode: "followUp", images: [image], imageLinks: ["/tmp/later.png"] },
		]);
	});

	test("/queue admission failure neither clears nor records the draft nor enqueues any input", async () => {
		const image = img("cXVldWU=");
		const { ctx, editor, session } = makeCtx();
		session.isCompacting = true;
		session.stagePendingInput.mockRejectedValue(new Error("durable journal failed"));
		const history = mock((_text: string) => {});
		editor.addToHistory = history;
		setImageDraft(editor, "/queue inspect [Image #1]", [image], ["/tmp/queue.png"]);
		await new InputController(ctx).handleQueueCommand("inspect [Image #1]");
		expect(editor.expandedText()).toBe('/queue inspect <IMG id="1"/>');
		expect(editor.pendingImages).toEqual([image]);
		expect(editor.pendingImageLinks).toEqual(["/tmp/queue.png"]);
		expect(history).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(session.followUp).not.toHaveBeenCalled();
	});

	test("hook-free Editor submit retains its synchronous behavior", () => {
		const editor = new Composer();
		const submitted = mock((_text: string) => {});
		editor.onSubmit = submitted;
		editor.setText("ordinary Enter");
		editor.submit();
		expect(submitted).toHaveBeenCalledWith("ordinary Enter", ["ordinary Enter"]);
		expect(editor.text()).toBe("");
	});

	test("durable cancellation settles before compaction removal and restores exact image sources", async () => {
		const image = tagImageAttachmentSource(img("cmVzdG9yZQ=="), "/tmp/restore.png", "image");
		const { ctx, session, editor } = makeCtx([
			{
				queuedInputId: "cancel-me",
				text: "normalized",
				rawText: 'original <IMG id="1" path="/tmp/restore.png"/>',
				mode: "followUp",
				images: [image],
				imageLinks: ["/tmp/restore.png"],
			},
		]);
		const cancelled = Promise.withResolvers<void>();
		session.cancelPendingInputs.mockImplementation(() => cancelled.promise);
		const restore = new InputController(ctx).restoreQueuedMessagesToEditor({ abort: false });
		expect(ctx.compactionQueuedMessages).toHaveLength(1);
		expect(editor.text()).toBe("");
		cancelled.resolve();
		await restore;
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(editor.expandedText()).toBe('original <IMG id="1" path="/tmp/restore.png"/>');
		expect(editor.pendingImageLinks).toEqual(["/tmp/restore.png"]);
		expect(imageAttachmentSource(editor.pendingImages[0])?.path).toBe("/tmp/restore.png");
		expect(session.prompt).not.toHaveBeenCalled();
		expect(session.followUp).not.toHaveBeenCalled();
	});

	test("failed durable cancellation leaves the compaction queue and current draft intact", async () => {
		const { ctx, session, editor } = makeCtx([{ queuedInputId: "keep-me", text: "queued", mode: "steer" }]);
		editor.setText("new draft");
		session.cancelPendingInputs.mockRejectedValue(new Error("cancel write failed"));
		await expect(new InputController(ctx).restoreQueuedMessagesToEditor()).rejects.toThrow("cancel write failed");
		expect(ctx.compactionQueuedMessages[0].queuedInputId).toBe("keep-me");
		expect(editor.text()).toBe("new draft");
	});
});

test("disposing the interactive host during real Enter admission preserves the draft and releases recovery without dispatch", async () => {
	const { ctx, editor, session } = makeCtx();
	session.isCompacting = true;
	Object.defineProperty(ctx, "pendingInputAdmissionEpoch", { configurable: true, value: 0 });
	const persisted = Promise.withResolvers<string>();
	const released = Promise.withResolvers<void>();
	session.stagePendingInput.mockImplementation(() => persisted.promise);
	session.releasePendingInput.mockImplementation(() => released.resolve());
	new InputController(ctx).setupEditorSubmitHandler();
	const image = img("c3RvcHBlZA==");
	setImageDraft(editor, "preserve [Image #1]", [image], ["/tmp/preserve.png"]);
	editor.submit();
	Object.defineProperty(ctx, "pendingInputAdmissionEpoch", { configurable: true, value: 1 });
	persisted.resolve("stopped-admission-id");
	await released.promise;
	expect(editor.expandedText()).toBe('preserve <IMG id="1"/>');
	expect(editor.pendingImages).toEqual([image]);
	expect(editor.pendingImageLinks).toEqual(["/tmp/preserve.png"]);
	expect(ctx.compactionQueuedMessages).toEqual([]);
	expect(session.prompt).not.toHaveBeenCalled();
	expect(session.cancelPendingInputs).not.toHaveBeenCalled();
	expect(ctx.showStatus).not.toHaveBeenCalled();
});
