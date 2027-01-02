import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwAsideStage, BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, pngImage, submitDraft } from "../../helpers/tcodingagen16";

/**
 * An editor wired for Enter while main streams, with `overrides` on `steeringTarget: aside` and the /btw side
 * taking `takes`.
 */
function streaming(
	overrides: Parameters<typeof Settings.isolated>[0] = {},
	{ takes = true }: { takes?: boolean } = {},
) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated({ steeringTarget: "aside", ...overrides }),
			askBtwWhileWorking,
		},
		session: { isStreaming: true },
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	t.editor.setDestination(target => controller.draftDestination(target));
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
	};
	return { ...t, askBtwWhileWorking, submit, controller };
}

describe("Enter while main works", () => {
	it("switches the current draft without sending, then follows the setting again", async () => {
		const t = streaming();
		t.controller.setupKeyHandlers();
		t.editor.setText("keep the old API");
		expect(t.editor.destination()?.label).toContain("Side question");
		t.press("f6");
		expect(t.editor.destination()?.label).toContain("To running work");
		expect(t.session.prompt).not.toHaveBeenCalled();
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt.mock.calls[0]?.[0]).toBe("keep the old API");
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		t.editor.setText("why?");
		expect(t.editor.destination()?.label).toContain("Side question");
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.askBtwWhileWorking.mock.calls[0]?.[0].question).toBe("why?");
	});

	it("keeps the switch when Enter collapses a typed reference", async () => {
		const t = streaming();
		t.controller.setupKeyHandlers();
		t.editor.setText("compare with pr://123");
		t.press("f6");
		expect(t.editor.destination()?.label).toContain("To running work");
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt.mock.calls[0]?.[0]).toBe("compare with pr://123");
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
	});

	it("keeps the switch for a send held until its image is in", async () => {
		const t = streaming();
		t.controller.setupKeyHandlers();
		t.editor.setText("match this ");
		const load = t.editor.beginAttachment("image");
		t.press("f6");
		t.editor.submit();
		expect(t.editor.text()).not.toBe("");
		load.land(pngImage(), undefined, undefined);
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
	});

	it("keeps the switch through dictation, and drops it once the draft is emptied", () => {
		const t = streaming();
		t.controller.setupKeyHandlers();
		t.press("f6");
		// A phrase that came to nothing takes its preview back.
		t.editor.setVolatileText("uh");
		t.editor.clearVolatileText();
		t.editor.setVolatileText("keep the");
		t.editor.commitVolatileText("keep the old API");
		expect(t.editor.destination()?.label).toContain("To running work");
		t.editor.deleteBeforeCursor(t.editor.text().length);
		expect(t.editor.destination()?.label).toContain("Side question");
	});

	it.each([false, true])(
		"keeps an empty draft's switch when a held Space starts dictation (hosted=%s)",
		async hosted => {
			const now = vi.spyOn(performance, "now").mockReturnValue(1000);
			const t = streaming();
			const onStart = vi.fn(() => t.editor.commitVolatileText("keep the old API"));
			t.ctx.dictationSpaceHold = () => ({ enabled: () => true, hosted: () => hosted, onStart, onEnd() {} });
			t.controller.setupKeyHandlers();
			try {
				t.press("f6");
				t.press("space");
				expect(t.editor.text()).toBe(" ");
				if (hosted) t.editor.field.handlers.onHold?.({ type: "hold", key: "input", held: "space", on: true });
				else for (let repeat = 0; repeat < 3; repeat++) t.press("space");
				expect(onStart).toHaveBeenCalledTimes(1);
				expect(t.editor.text()).toBe("keep the old API");
				expect(t.editor.destination()?.label).toContain("To running work");
				t.editor.submit();
				await t.controller.waitForSubmissionDispatches();
				expect(t.session.prompt.mock.calls[0]?.[0]).toBe("keep the old API");
				expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
			} finally {
				t.editor.setSpaceHold([], undefined);
				now.mockRestore();
			}
		},
	);

	it("keeps the switch when the draft comes back from the external editor", async () => {
		const t = streaming();
		t.ctx.suspend = vi.fn(async () => "keep the old API, and its tests") as never;
		const editor = process.env.VISUAL;
		process.env.VISUAL = "vim";
		try {
			t.controller.setupKeyHandlers();
			t.editor.setText("keep the old API");
			t.press("f6");
			await t.controller.openExternalEditor();
		} finally {
			if (editor === undefined) delete process.env.VISUAL;
			else process.env.VISUAL = editor;
		}
		expect(t.editor.text()).toBe("keep the old API, and its tests");
		expect(t.editor.destination()?.label).toContain("To running work");
	});

	it("labels a draft with chips by what they expand to", async () => {
		const buildUserSkillPrompt = vi.fn(async () => ({ message: "Review.", details: { name: "review" } }));
		const promptCustomMessage = vi.fn(async () => true);
		const t = streaming();
		Object.assign(t.session, { buildUserSkillPrompt, promptCustomMessage });
		t.ctx.skillCommands.set("skill:review", {
			name: "review",
			description: "",
			filePath: "/skills/review/SKILL.md",
			baseDir: "/skills/review",
			source: "test",
		});
		t.controller.setupKeyHandlers();
		for (const draft of ["/skill:review the diff", "check the diff /skill:review"]) {
			promptCustomMessage.mockClear();
			t.editor.setDraft(draft);
			expect(t.editor.chipRanges()).toHaveLength(1);
			expect(t.editor.destination()).toBeUndefined();
			t.editor.submit();
			await t.controller.waitForSubmissionDispatches();
			expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		}
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();

		t.editor.setText("");
		t.editor.insertTextAttachment("=> run the tests afterwards");
		expect(t.editor.destination()).toEqual({ label: "After this work" });

		// The address part names the recipient of an addressed draft.
		Object.assign(t.ctx, { isAddressable: (id: string) => id === "Worker" });
		t.editor.setText("");
		t.editor.insertTextAttachment("agent://Worker check the footer");
		expect(t.editor.destination()).toBeUndefined();
	});

	it("labels queued input as queued while an approval waits", async () => {
		const t = streaming();
		t.ctx.approvalOwnsComposer = true;
		t.editor.setText("use the other file");
		expect(t.editor.destination()).toEqual({ label: "Approval · Main" });
		t.editor.setText("=> run the tests afterwards");
		expect(t.editor.destination()).toEqual({ label: "After this work" });
		Object.assign(t.ctx, { releaseStaleYieldCompaction: () => {} });
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.followUp.mock.calls[0]?.[0]).toBe("run the tests afterwards");
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("labels a bare ? as the message it is sent as", async () => {
		const t = streaming({ steeringTarget: "steer" });
		t.editor.setText("? why");
		expect(t.editor.destination()).toEqual({ label: "Side question" });
		t.editor.setText("?");
		expect(t.editor.destination()?.label).toContain("To running work");
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt.mock.calls[0]?.[0]).toBe("?");
	});

	it("does not mistake queued input or a selected reply for an automatic aside", () => {
		const t = streaming();
		t.editor.setText("=> later");
		expect(t.editor.destination()).toEqual({ label: "After this work" });
		Object.assign(t.ctx, { isBtwFocused: true, btwFocusTopic: "What changed?" });
		t.editor.setText("continue");
		expect(t.editor.destination()).toEqual({ label: "Reply to: What changed?" });
	});

	it("with aside, hands a plain message to the side conversation as typed, and main gets nothing", async () => {
		const t = streaming();
		await t.submit("also add new arrivals");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.askBtwWhileWorking.mock.calls[0]![0]).toMatchObject({
			question: "also add new arrivals",
			draft: { text: "also add new arrivals" },
		});
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("steers as before with steer, for slash input, and when no side turn took the message", async () => {
		for (const [t, text] of [
			[streaming({ steeringTarget: "steer" }), "also add new arrivals"],
			[streaming(), "/unknown thing"],
			[streaming({}, { takes: false }), "also add new arrivals"],
		] as const) {
			await t.submit(text);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});

	describe("with a subagent on screen", () => {
		/** Enter goes to a focused `Worker`, whose own `isStreaming` decides. */
		function focused(isStreaming: boolean, overrides: Parameters<typeof streaming>[0] = {}) {
			const t = streaming(overrides);
			const prompt = vi.fn(async (_text: string, _options?: object) => true);
			const worker = { isStreaming, isCompacting: false, prompt, sessionManager: { getSessionId: () => "worker" } };
			Object.defineProperty(t.ctx, "viewSession", { value: worker, configurable: true });
			Object.defineProperty(t.ctx, "focusedAgentId", { value: "Worker", configurable: true });
			Object.assign(t.ctx, { withLocalSubmission: async (_text: string, run: () => Promise<unknown>) => run() });
			return { ...t, prompt };
		}

		it("hands a plain message to the side conversation", async () => {
			const t = focused(true);
			expect(t.editor.destination()?.label).toContain("to Worker");
			await t.submit("check the footer");
			expect(t.askBtwWhileWorking.mock.calls.map(([message]) => message.question)).toEqual(["check the footer"]);
			expect(t.prompt).not.toHaveBeenCalled();
			expect(t.session.prompt).not.toHaveBeenCalled();
		});

		it("names the subagent while main's question waits, since the message goes to the subagent", async () => {
			const t = focused(true);
			Object.defineProperty(t.ctx, "isAskWaiting", { value: true, configurable: true });
			t.editor.setText("check the footer");
			expect(t.editor.destination()).toEqual({ label: "To Worker" });
			await t.submit("check the footer");
			expect(t.prompt).toHaveBeenCalledTimes(1);
			expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		});

		it("steers main with a message sent there when a subagent takes the screen before it is offered", async () => {
			const t = streaming();
			const sent = t.submit("for main");
			Object.defineProperty(t.ctx, "viewSession", { value: { isStreaming: true }, configurable: true });
			await sent;
			expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![0]).toBe("for main");
		});

		it("steers the subagent on a quick second Enter, with steer, and when it is idle", async () => {
			const quick = focused(true);
			const first = quick.submit("check the footer");
			await quick.submit("");
			await first;
			const steer = focused(true, { steeringTarget: "steer" });
			await steer.submit("check the footer");
			const idle = focused(false);
			await idle.submit("check the footer");
			for (const t of [quick, steer, idle]) {
				expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
				expect(t.prompt).toHaveBeenCalledTimes(1);
				expect(t.prompt.mock.calls[0]).toMatchObject(["check the footer", { streamingBehavior: "steer" }]);
				expect(t.session.prompt).not.toHaveBeenCalled();
			}
		});
	});

	it("steers once, without asking the side conversation, on a quick second Enter", async () => {
		const t = streaming();
		const first = t.submit("also add new arrivals");
		await t.submit("");
		await first;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("also add new arrivals");
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
	});

	it("keeps the aside when the second Enter comes late", async () => {
		const t = streaming();
		await t.submit("also add new arrivals");
		await t.submit("");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps two messages sent in quick succession as two asides, in order", async () => {
		const t = streaming();
		await Promise.all([t.submit("first"), t.submit("second")]);
		expect(t.askBtwWhileWorking.mock.calls.map(([message]) => message.question)).toEqual(["first", "second"]);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("prompts main when the run ends while the message is held", async () => {
		const t = streaming();
		const sent = t.submit("also add new arrivals");
		t.session.isStreaming = false;
		await sent;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("stages an optimistic aside immediately on Enter and cancels it without committing on double-Enter", async () => {
		const staged = Promise.withResolvers<void>();
		const cancel = vi.fn();
		const commit = vi.fn(async () => true);
		const stageBtwAside = vi.fn((_message: BtwSpanMessage): BtwAsideStage => {
			staged.resolve();
			return {
				runEnded: Promise.withResolvers<"finished" | "stopped">().promise,
				cancel,
				commit,
			};
		});
		const t = createInputContext({
			ctx: { settings: Settings.isolated({ steeringTarget: "aside" }), stageBtwAside },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).setupEditorSubmitHandler();

		const first = submitDraft(t.editor, "also add new arrivals");
		await staged.promise;
		// Staged immediately before the double-Enter window elapses.
		expect(stageBtwAside).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();

		await submitDraft(t.editor, "");
		await first;
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("also add new arrivals");
	});

	it("leaves a staged aside to its card, and the editor alone, when the run stops during the double-Enter window", async () => {
		const runEnded = Promise.withResolvers<"finished" | "stopped">();
		const cancel = vi.fn();
		const commit = vi.fn(async () => true);
		const stageBtwAside = vi.fn((_message: BtwSpanMessage): BtwAsideStage => ({
			runEnded: runEnded.promise,
			cancel,
			commit,
		}));
		const t = createInputContext({
			ctx: { settings: Settings.isolated({ steeringTarget: "aside" }), stageBtwAside },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).setupEditorSubmitHandler();

		const first = submitDraft(t.editor, "also add new arrivals");
		await Promise.resolve();
		runEnded.resolve("stopped");
		await first;
		expect(cancel).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("wakes immediately and prompts main when the run finishes during the double-Enter window", async () => {
		const staged = Promise.withResolvers<void>();
		const runEnded = Promise.withResolvers<"finished" | "stopped">();
		const cancel = vi.fn();
		const commit = vi.fn(async () => true);
		const stageBtwAside = vi.fn((_message: BtwSpanMessage): BtwAsideStage => {
			staged.resolve();
			return {
				runEnded: runEnded.promise,
				cancel,
				commit,
			};
		});
		const t = createInputContext({
			ctx: { settings: Settings.isolated({ steeringTarget: "aside" }), stageBtwAside },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).setupEditorSubmitHandler();

		const start = Date.now();
		const first = submitDraft(t.editor, "also add new arrivals");
		await staged.promise;
		t.session.isStreaming = false;
		runEnded.resolve("finished");
		await first;
		expect(Date.now() - start).toBeLessThan(250);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});
});
