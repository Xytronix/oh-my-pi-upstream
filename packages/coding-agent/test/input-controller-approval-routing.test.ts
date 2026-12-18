/**
 * A main-session approval owns the composer even while a worker is focused.
 * Its draft must steer main rather than leaving that approval unresolved.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { WorkerView } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { createInputContext } from "./helpers/tcodingagen16";

function createContext(approvalOwnsComposer: boolean) {
	const focusedPrompt = vi.fn<WorkerView["prompt"]>(async () => {});
	const admitted = Promise.withResolvers<string>();
	const stagePendingInput = vi.fn(() => admitted.promise);
	const focusedWorker: WorkerView = {
		id: "Worker",
		backend: "native",
		capabilities: {
			steer: { available: true },
			followUp: { available: true },
			interrupt: { available: true },
			cancel: { available: true },
			resume: { available: false, reason: "The worker is already live" },
			images: { available: true },
		},
		isStreaming: true,
		messages: [],
		prompt: focusedPrompt,
		interrupt: async () => {},
		cancel: async () => {},
		resume: async () => "Worker",
	};
	const t = createInputContext({
		ctx: {
			viewSession: { isStreaming: true, queuedMessageCount: 0 },
			focusedAgentId: focusedWorker.id,
			focusedWorker,
			approvalOwnsComposer,
		},
		session: { isStreaming: true, prompt: vi.fn(async () => true), stagePendingInput },
	});
	return { ...t, admitted, stagePendingInput, focusedPrompt };
}

describe("approval composer routing from a focused view", () => {
	it.each([true, false])("submits the real draft to its owner (main approval=%s)", async owned => {
		const h = createContext(owned);
		const controller = new InputController(h.ctx);
		controller.setupEditorSubmitHandler();
		const submitted = Promise.withResolvers<void>();
		const onSubmit = h.editor.onSubmit;
		h.editor.onSubmit = (text, richText) => {
			const completion = Promise.resolve(onSubmit?.(text, richText) as unknown);
			void completion.then(() => submitted.resolve(), submitted.reject);
		};
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "YXBwcm92YWw=" };
		h.editor.setDraft("keep the build dir [Image #1]", [image]);
		h.editor.pendingImageLinks[0] = "local://approval.png";

		h.editor.submit();
		if (owned) {
			// The draft stays until the main session durably admits it.
			expect(h.editor.expandedText()).toBe('keep the build dir <IMG id="1"/>');
			expect(h.editor.pendingImages).toEqual([image]);
			expect(h.editor.pendingImageLinks).toEqual(["local://approval.png"]);
			expect(h.session.prompt).not.toHaveBeenCalled();
			expect(h.focusedPrompt).not.toHaveBeenCalled();
		}
		h.admitted.resolve(crypto.randomUUID());
		await submitted.promise;
		await controller.waitForSubmissionDispatches();

		expect(h.session.prompt).toHaveBeenCalledTimes(owned ? 1 : 0);
		expect(h.focusedPrompt).toHaveBeenCalledTimes(owned ? 0 : 1);
		expect(h.stagePendingInput).toHaveBeenCalledTimes(owned ? 1 : 0);
		expect(h.editor.expandedText()).toBe("");
		expect(h.editor.pendingImages).toEqual([]);
		expect(h.editor.pendingImageLinks).toEqual([]);
		expect(h.ctx.showError).not.toHaveBeenCalled();
	});
});
