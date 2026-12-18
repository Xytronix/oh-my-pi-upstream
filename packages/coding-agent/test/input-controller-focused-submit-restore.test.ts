/**
 * Focused input respects changing worker capabilities without touching Main.
 * Rejected-draft merging is covered by the real SessionFocusController tests.
 * Ctrl+C clears drafts or interrupts a native turn, never terminates a worker,
 * and retains the shared double-tap shutdown behavior.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { WorkerView, WorkerViewCapabilities } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { Composer } from "../src/ui/composer/composer";
import { draftParts } from "./helpers/tcodingagen16";

const IMAGE_DENIED = "This worker cannot take images";

function createContext(
	opts: {
		pendingImages?: ImageContent[];
		pendingImageLinks?: (string | undefined)[];
		backend?: WorkerView["backend"];
	} = {},
) {
	const prompt = vi.fn<WorkerView["prompt"]>(async () => {});
	const sessionPrompt = vi.fn(async () => {
		throw new Error("viewSession.prompt must not receive focused submits");
	});
	const interrupt = vi.fn(async () => {});
	const cancel = vi.fn(async () => {});
	const resume = vi.fn(async () => "Worker");
	const showError = vi.fn();
	const showStatus = vi.fn();
	const focusAgentSession = vi.fn(async () => {});
	const capabilities: WorkerViewCapabilities = {
		steer: { available: true },
		followUp: { available: true },
		interrupt:
			opts.backend === "supervisor"
				? { available: false, reason: "This worker cannot interrupt an individual turn" }
				: { available: true },
		cancel: { available: true },
		resume: { available: false, reason: "The worker is already live" },
		images: { available: true },
	};
	const worker: WorkerView = {
		id: "Worker",
		backend: opts.backend ?? "native",
		capabilities,
		isStreaming: true,
		messages: [],
		prompt,
		interrupt,
		cancel,
		resume,
	};
	let focusedWorker: WorkerView | undefined = worker;

	const editor = new Composer();
	vi.spyOn(editor, "addToHistory");
	editor.pendingImages.push(...(opts.pendingImages ?? []));
	editor.pendingImageLinks.push(...(opts.pendingImageLinks ?? (opts.pendingImages ?? []).map(() => undefined)));
	const session = {
		isStreaming: true,
		isCompacting: false,
		extensionRunner: undefined,
		queuedMessageCount: 0,
		prompt: sessionPrompt,
		abort: vi.fn(async () => {}),
	};
	const shutdown = vi.fn(async () => {});

	const ctx = {
		composer: editor,
		session,
		viewSession:
			opts.backend === "supervisor"
				? session
				: { isStreaming: true, queuedMessageCount: 0, prompt: sessionPrompt, abort: vi.fn(async () => {}) },
		sessionManager: { flushSync: vi.fn() },
		isShuttingDown: false,
		teardownFailed: false,
		lastSigintTime: 0,
		shutdown,
		clearEditor: () => editor.clearDraft(),
		focusedAgentId: "Worker",
		get focusedWorker() {
			return focusedWorker;
		},
		restoreWorkerDraft: vi.fn(),
		focusAgentSession,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		showError,
		showStatus,
		updatePendingMessagesDisplay: vi.fn(),
		withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
		settings: Settings.isolated(),
	} as unknown as InteractiveModeContext;

	return {
		ctx,
		editor,
		prompt,
		sessionPrompt,
		interrupt,
		cancel,
		resume,
		showError,
		showStatus,
		focusAgentSession,
		capabilities,
		shutdown,
		dropFocus: () => {
			focusedWorker = undefined;
		},
	};
}

async function submit(ctx: InteractiveModeContext, text: string) {
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	ctx.composer.onSubmit?.(text, [text]);
	await controller.waitForSubmissionDispatches();
	return controller;
}

describe("InputController focused capabilities and interrupts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the draft when images are denied and does not prompt", async () => {
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		const { ctx, editor, prompt, showStatus, capabilities } = createContext({
			pendingImages: [image],
			pendingImageLinks: ["local://draft.png"],
		});
		capabilities.images = { available: false, reason: IMAGE_DENIED };
		editor.setRichText(draftParts(editor, "look [Image #1]"));
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		// The real composer clears the draft before invoking the submit callback.
		editor.submit();
		await controller.waitForSubmissionDispatches();

		expect(prompt).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith(IMAGE_DENIED);
		expect(editor.expandedText()).toBe('look <IMG id="1" path="local://draft.png"/>');
		expect(ctx.composer.pendingImages).toEqual([image]);
		expect(ctx.composer.pendingImageLinks).toEqual(["local://draft.png"]);
	});

	it("stops prompting after steer is closed, without clearing the new draft", async () => {
		const { ctx, editor, prompt, resume, capabilities } = createContext();
		editor.setText("first");
		const controller = await submit(ctx, "first");
		expect(prompt).toHaveBeenCalledTimes(1);

		capabilities.steer = { available: false, reason: "Steer is closed" };
		capabilities.resume = { available: false, reason: "Resume is closed" };
		editor.setText("second");
		ctx.composer.onSubmit?.("second", ["second"]);
		await controller.waitForSubmissionDispatches();

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(editor.text()).toBe("second");
		expect(resume).not.toHaveBeenCalled();
	});

	it("resumes when steer is closed and focuses the returned id only while that worker stays selected", async () => {
		const { ctx, editor, prompt, resume, focusAgentSession, capabilities, dropFocus } = createContext();
		capabilities.steer = { available: false, reason: "The worker is parked" };
		capabilities.resume = { available: true };
		resume.mockImplementation(async () => "sub_next");
		editor.setText("continue");

		const controller = await submit(ctx, "continue");

		expect(prompt).not.toHaveBeenCalled();
		expect(resume).toHaveBeenCalledWith("continue");
		expect(focusAgentSession).toHaveBeenCalledWith("sub_next");
		expect(editor.text()).toBe("");

		resume.mockImplementation(async () => {
			dropFocus();
			return "sub_later";
		});
		editor.setText("again");
		ctx.composer.onSubmit?.("again", ["again"]);
		await controller.waitForSubmissionDispatches();

		expect(resume).toHaveBeenCalledWith("again");
		expect(focusAgentSession).toHaveBeenCalledTimes(1);
	});

	it("clears text and image drafts before interrupting a native turn without terminating the worker", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const { ctx, editor, interrupt, cancel, shutdown } = createContext();
		editor.setText("keep until cleared");
		const controller = new InputController(ctx);

		controller.handleCtrlC();
		expect(editor.text()).toBe("");
		expect(interrupt).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();

		now.mockReturnValue(1_500);
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		editor.pendingImages.push(image);
		controller.handleCtrlC();
		expect(editor.pendingImages).toEqual([]);
		expect(interrupt).not.toHaveBeenCalled();

		now.mockReturnValue(2_000);
		controller.handleCtrlC();
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(cancel).not.toHaveBeenCalled();
		expect(shutdown).not.toHaveBeenCalled();
		expect(ctx.session.prompt).not.toHaveBeenCalled();
		expect(ctx.session.abort).not.toHaveBeenCalled();
	});

	it("starts the double-tap exit window when Ctrl+C clears a focused draft", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const { ctx, editor, interrupt, cancel, shutdown } = createContext({ backend: "supervisor" });
		editor.setText("unsent worker draft");
		const controller = new InputController(ctx);

		controller.handleCtrlC();
		expect(editor.text()).toBe("");
		expect(shutdown).not.toHaveBeenCalled();

		now.mockReturnValue(1_499);
		controller.handleCtrlC();
		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(interrupt).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
		expect(ctx.session.prompt).not.toHaveBeenCalled();
		expect(ctx.session.abort).not.toHaveBeenCalled();
	});

	it.each(["native", "supervisor"] as const)(
		"keeps unavailable %s interrupts safe while allowing a fast second Ctrl+C to exit",
		backend => {
			const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
			const { ctx, interrupt, cancel, showStatus, capabilities, shutdown } = createContext({ backend });
			const reason =
				backend === "native"
					? "The worker has no active native turn to interrupt"
					: "This worker cannot interrupt an individual turn";
			capabilities.interrupt = { available: false, reason };
			const controller = new InputController(ctx);

			controller.handleCtrlC();
			expect(showStatus).toHaveBeenCalledWith(reason);
			expect(interrupt).not.toHaveBeenCalled();
			expect(cancel).not.toHaveBeenCalled();
			expect(ctx.session.prompt).not.toHaveBeenCalled();
			expect(ctx.session.abort).not.toHaveBeenCalled();
			expect(ctx.viewSession.abort).not.toHaveBeenCalled();
			expect(shutdown).not.toHaveBeenCalled();

			now.mockReturnValue(1_499);
			controller.handleCtrlC();
			expect(shutdown).toHaveBeenCalledTimes(1);
			expect(interrupt).not.toHaveBeenCalled();
			expect(cancel).not.toHaveBeenCalled();
			expect(ctx.session.prompt).not.toHaveBeenCalled();
			expect(ctx.session.abort).not.toHaveBeenCalled();
			expect(ctx.viewSession.abort).not.toHaveBeenCalled();
		},
	);

	it.each([499, 500])("applies the focused double-tap boundary at %i ms", delay => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const { ctx, interrupt, cancel, shutdown } = createContext();
		const controller = new InputController(ctx);

		controller.handleCtrlC();
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(shutdown).not.toHaveBeenCalled();

		now.mockReturnValue(1_000 + delay);
		controller.handleCtrlC();
		expect(shutdown).toHaveBeenCalledTimes(delay < 500 ? 1 : 0);
		expect(interrupt).toHaveBeenCalledTimes(delay < 500 ? 1 : 2);
		expect(cancel).not.toHaveBeenCalled();
	});
});
