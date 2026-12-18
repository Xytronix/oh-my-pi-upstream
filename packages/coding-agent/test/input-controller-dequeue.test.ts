/**
 * Alt+Up restores one queued message into the current composer. A follow-up
 * returns as `=>` queue shorthand so Enter queues it again instead of steering
 * it into the running turn. A focused view must leave the main session's
 * steering and compaction queues untouched.
 */
import { beforeAll, describe, expect, test, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { splitQueuedMessages } from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import type { DequeuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { Composer } from "../src/ui/composer/composer";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

const steer = (...texts: string[]): DequeuedMessage[] => texts.map(text => ({ text, queue: "steering" }));
const follow = (...texts: string[]): DequeuedMessage[] => texts.map(text => ({ text, queue: "followUp" }));

/** A compaction-queue entry; the context assigns a pending-input id when the case gives none. */
type CompactionEntry = Omit<CompactionQueuedMessage, "queuedInputId"> & { queuedInputId?: string };

function makeCtx(
	opts: {
		queue?: DequeuedMessage[];
		focusedQueue?: DequeuedMessage[];
		compaction?: CompactionEntry[];
		draft?: string;
	} = {},
) {
	const queue = [...(opts.queue ?? [])];
	const focusedQueue = [...(opts.focusedQueue ?? [])];
	const composer = new Composer({ text: opts.draft ?? "" });
	// clearQueue is spied so the test proves the dequeue path never drains the whole queue.
	const session = {
		popLastQueuedMessage: () => queue.pop(),
		clearQueue: vi.fn(() => ({ steering: [], followUp: queue.splice(0) })),
		peekLastQueuedInputId: (): string | undefined => undefined,
		cancelPendingInputs: vi.fn(async (_ids?: readonly string[]) => {}),
	};
	const ctx = {
		session,
		viewSession: opts.focusedQueue
			? {
					popLastQueuedMessage: () => focusedQueue.pop(),
					peekLastQueuedInputId: () => undefined,
					cancelPendingInputs: vi.fn(async () => {}),
				}
			: session,
		focusedAgentId: opts.focusedQueue ? "worker" : undefined,
		restoreWorkerDraft() {},
		compactionQueuedMessages: (opts.compaction ?? []).map((entry, index) => ({
			...entry,
			queuedInputId: entry.queuedInputId ?? `compaction-${index}`,
		})),
		composer,
		locallySubmittedUserSignatures: new Set<string>(),
		skillCommands: new Map([["skill:review", []]]),
		updatePendingMessagesDisplay: () => {},
		showStatus: vi.fn(),
		showError: () => {},
	} as unknown as InteractiveModeContext;
	const controller = new InputController(ctx);
	const texts = (messages: { text: string }[]) => messages.map(m => m.text);
	return {
		ctx,
		session,
		queue,
		focusedQueue,
		texts,
		dequeue: () => controller.handleDequeue(),
		getText: () => composer.text(),
	};
}

describe("InputController.handleDequeue (Alt+Up)", () => {
	test("pops only the last queued message, merging the next pop ahead of it", async () => {
		const t = makeCtx({ queue: steer("first", "second", "third") });
		await t.dequeue();
		expect(t.getText()).toBe("third");
		expect(t.texts(t.queue)).toEqual(["first", "second"]);
		await t.dequeue();
		expect(t.getText()).toBe("second\n\nthird");
		expect(t.session.clearQueue).not.toHaveBeenCalled();
	});

	test("recalls the focused subagent's last message bare, without touching main", async () => {
		const t = makeCtx({ queue: steer("main steering"), focusedQueue: follow("subagent first", "subagent last") });
		await t.dequeue();
		// The focused composer steers the subagent without parsing `=>`, so a follow-up returns bare.
		expect(t.getText()).toBe("subagent last");
		expect(t.texts(t.focusedQueue)).toEqual(["subagent first"]);
		expect(t.texts(t.queue)).toEqual(["main steering"]);
	});

	test("reports nothing to restore for an empty queue, and while focused on an empty subagent queue", async () => {
		for (const opts of [
			{},
			{
				queue: steer("main steering"),
				focusedQueue: [],
				compaction: [{ text: "main compaction", mode: "steer" as const }],
			},
		]) {
			const t = makeCtx(opts);
			await t.dequeue();
			expect(t.getText()).toBe("");
			expect(t.ctx.showStatus).toHaveBeenCalledWith("No queued messages to restore");
			expect(t.texts(t.queue)).toEqual(t.texts(opts.queue ?? []));
			expect(t.ctx.compactionQueuedMessages).toMatchObject(opts.compaction ?? []);
		}
	});

	test("restores follow-ups as queue shorthand that queues them again in order", async () => {
		const t = makeCtx({ queue: follow("first", "second") });
		await t.dequeue();
		expect(t.getText()).toBe("=> second");
		await t.dequeue();
		expect(t.getText()).toBe("=>\n1. first\n2. second");
		expect(splitQueuedMessages(t.getText().slice(2))).toEqual(["first", "second"]);
	});

	test.each([
		// Prefixing `=>` would queue the user's own draft along with it.
		["queued", "my draft", "queued\n\nmy draft"],
		// The shorthand would deliver `/skill:review` as literal text instead of running the skill.
		["/skill:review the parser", "", "/skill:review the parser"],
	])("restores follow-up %p over draft %p without the shorthand", async (queued, draft, expected) => {
		const t = makeCtx({ queue: follow(queued), draft });
		await t.dequeue();
		expect(t.getText()).toBe(expected);
	});

	test("falls back to the compaction queue and restores only its last entry with its secret atom", async () => {
		const secret = { type: "secret", id: "local-key" } as const;
		const t = makeCtx({
			compaction: [
				{ text: "compaction one", mode: "followUp", images: undefined },
				{ text: "compaction two @s:local-key", richText: ["compaction two ", secret], mode: "followUp" },
			],
		});
		await t.dequeue();
		expect(t.ctx.composer.richText()).toEqual(["=> compaction two ", secret]);
		expect(t.texts(t.ctx.compactionQueuedMessages)).toEqual(["compaction one"]);
	});

	test("persists only the selected durable cancellation before popping", async () => {
		const t = makeCtx({ queue: steer("first", "second") });
		const cancelled = Promise.withResolvers<void>();
		t.session.peekLastQueuedInputId = () => "second-id";
		t.session.cancelPendingInputs.mockImplementation(() => cancelled.promise);
		const dequeue = t.dequeue();
		expect(t.session.cancelPendingInputs).toHaveBeenCalledWith(["second-id"]);
		expect(t.texts(t.queue)).toEqual(["first", "second"]);
		expect(t.getText()).toBe("");
		cancelled.resolve();
		await dequeue;
		expect(t.texts(t.queue)).toEqual(["first"]);
		expect(t.getText()).toBe("second");
	});

	test("a persistence failure does not destructively pop or replace a draft", async () => {
		const t = makeCtx({ queue: steer("queued"), draft: "editing" });
		t.session.peekLastQueuedInputId = () => "queued-id";
		t.session.cancelPendingInputs.mockRejectedValue(new Error("cancel failed"));
		await expect(t.dequeue()).rejects.toThrow("cancel failed");
		expect(t.texts(t.queue)).toEqual(["queued"]);
		expect(t.getText()).toBe("editing");
	});
});
