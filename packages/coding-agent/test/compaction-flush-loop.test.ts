import { beforeAll, describe, expect, mock, test } from "bun:test";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { PendingInputRecovery } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { initTheme } from "../src/ui/theme/service";

type QueuedFixture = Omit<CompactionQueuedMessage, "queuedInputId"> & { queuedInputId?: string };

beforeAll(() => {
	initTheme();
});

const tick = async () => {
	await Promise.resolve();
	await Promise.resolve();
};

function makeCtx(
	initialQueue: QueuedFixture[],
	loopPrompt?: string,
	promptBehavior: "forward" | "consume" | "throw" = "consume",
) {
	let currentLoopPrompt = loopPrompt;
	const pauseLoop = mock(() => {
		currentLoopPrompt = undefined;
	});
	// Mirror AgentSession.prompt: a void custom command is consumed locally
	// (false) instead of starting a turn (true).
	const prompt = mock(
		async (
			text: string,
			_options?: { queuedInputId?: string; streamingBehavior?: string; images?: unknown },
		): Promise<boolean> => {
			if (promptBehavior === "throw") throw new Error("attachment too large");
			if (promptBehavior === "forward") return true;
			return text !== "/void-cmd";
		},
	);
	const ctx = {
		session: {
			customCommands: [],
			prompt,
			promptCustomMessage: mock(async () => true),
			markPendingInputInFlight: mock(async (_id: string) => {}),
			completePendingInput: mock(async (_id: string) => {}),
			releasePendingInput: mock((_id: string) => {}),
			getPendingInputRecovery: (): PendingInputRecovery[] => [],
			dropQueuedMessages: () => {},
		},
		composer: { setText: () => {} },
		compactionQueuedMessages: initialQueue.map((entry, index) => ({
			...entry,
			queuedInputId: entry.queuedInputId ?? `raw-${index}`,
		})),
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (text: string) => text === "/void-cmd",
		recordLocalSubmission: () => () => {},
		withLocalSubmission: async (_text: string, fn: () => Promise<unknown>) => fn(),
		updatePendingMessagesDisplay: mock(() => {}),
		showError: mock((_msg: string) => {}),
		showStatus: mock((_msg: string) => {}),
		showWarning: mock((_msg: string) => {}),
		get loopPrompt() {
			return currentLoopPrompt;
		},
		set loopPrompt(value: string | undefined) {
			currentLoopPrompt = value;
		},
		pauseLoop,
	} as unknown as InteractiveModeContext;
	const flush = () => new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
	return { ctx, prompt, pauseLoop, flush, getLoopPrompt: () => currentLoopPrompt };
}

function makeBuiltinCtx(queue: QueuedFixture[]) {
	const { ctx } = makeCtx(queue);
	const helpers = new UiHelpers(ctx);
	ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
	ctx.dispatchPendingInput = helpers.dispatchPendingInput.bind(helpers);
	let sessionId = "previous";
	ctx.handleNewCommand = async () => {
		sessionId = "new";
	};
	const requests: Array<{ sessionId: string; text: string }> = [];
	ctx.session.prompt = mock(async text => {
		requests.push({ sessionId, text });
		return true;
	});
	return { ctx, helpers, requests, sessionId: () => sessionId };
}

describe("queued builtins", () => {
	test("queued /new starts a new session before the next prompt", async () => {
		const { helpers, requests } = makeBuiltinCtx([
			{ text: "/new", mode: "followUp" },
			{ text: "work in the new session", mode: "steer" },
		]);
		await helpers.flushCompactionQueue({ willRetry: false });
		await tick();
		expect(requests).toEqual([{ sessionId: "new", text: "work in the new session" }]);
	});

	test("a queued builtin without a following prompt runs locally", async () => {
		const { helpers, requests, sessionId } = makeBuiltinCtx([{ text: "/new", mode: "followUp" }]);
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(sessionId()).toBe("new");
		expect(requests).toEqual([]);
	});

	test("a queued builtin's inline prompt starts a turn without sending the slash text", async () => {
		const { ctx, helpers, requests } = makeBuiltinCtx([{ text: "/loop 2 investigate", mode: "followUp" }]);
		ctx.handleLoopCommand = async () => "investigate";
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(requests.map(r => r.text)).toEqual(["investigate"]);
	});
});

describe("flushCompactionQueue loop parking", () => {
	test.each([
		["all-slash", [{ queuedInputId: "void-id", text: "/void-cmd", mode: "steer" }]],
		[
			"pre-command",
			[
				{ queuedInputId: "void-id", text: "/void-cmd", mode: "steer" },
				{ queuedInputId: "plain-id", text: "plain follow-up", mode: "followUp" },
			],
		],
	] as Array<[string, CompactionQueuedMessage[]]>)(
		"%s drain parks the loop when the body is consumed locally",
		async (_name, queued) => {
			const { flush, prompt, pauseLoop, getLoopPrompt } = makeCtx(queued, "/void-cmd");
			await flush();
			await tick();
			expect(prompt).toHaveBeenCalledWith(
				"/void-cmd",
				expect.objectContaining({ queuedInputId: "void-id", streamingBehavior: "steer" }),
			);
			expect(pauseLoop).toHaveBeenCalledTimes(1);
			expect(getLoopPrompt()).toBeUndefined();
		},
	);

	test("drain keeps the loop armed when the body starts a turn", async () => {
		const { flush, pauseLoop, getLoopPrompt } = makeCtx(
			[{ queuedInputId: "plain-id", text: "plain body", mode: "steer" }],
			"plain body",
		);
		await flush();
		await tick();
		expect(pauseLoop).not.toHaveBeenCalled();
		expect(getLoopPrompt()).toBe("plain body");
	});

	test("failed drain quarantines input for explicit recovery and prevents automatic loop replay", async () => {
		const queued: CompactionQueuedMessage[] = [{ queuedInputId: "failed-id", text: "queued body", mode: "steer" }];
		const { ctx, flush, pauseLoop, getLoopPrompt } = makeCtx(queued, "queued body", "throw");
		await flush();
		await tick();
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(ctx.session.releasePendingInput).toHaveBeenCalledWith("failed-id");
		expect(pauseLoop).toHaveBeenCalledTimes(1);
		expect(getLoopPrompt()).toBeUndefined();
	});
});

function recoveredInput(overrides: Partial<PendingInputRecovery> = {}): PendingInputRecovery {
	return {
		id: "recovered-command",
		order: 1,
		mode: "followUp",
		state: "pending",
		source: "compaction",
		text: "/new",
		rawText: "/new",
		submittedAt: 1,
		requiresDispatch: true,
		...overrides,
	};
}

test("explicit raw recovery awaits in-flight persistence and consumes /new before session effects", async () => {
	const { ctx, helpers } = makeBuiltinCtx([]);
	const marked = Promise.withResolvers<void>();
	const effects: string[] = [];
	ctx.session.markPendingInputInFlight = async () => {
		await marked.promise;
		effects.push("in-flight");
	};
	ctx.session.completePendingInput = async id => {
		effects.push(`consumed:${id}`);
	};
	ctx.handleNewCommand = async () => {
		expect(effects).toEqual(["in-flight", "consumed:recovered-command"]);
		effects.push("new-session");
	};
	const dispatched = helpers.dispatchPendingInput(recoveredInput());
	expect(effects).toEqual([]);
	expect(ctx.session.prompt).not.toHaveBeenCalled();
	marked.resolve();
	await dispatched;
	expect(effects.indexOf("consumed:recovered-command")).toBeLessThan(effects.indexOf("new-session"));
	expect(ctx.session.prompt).not.toHaveBeenCalled();
});

test("raw recovery preserves the original ID through a builtin residual prompt", async () => {
	const { ctx, helpers } = makeBuiltinCtx([]);
	ctx.handleLoopCommand = async () => "investigate";
	await helpers.dispatchPendingInput(recoveredInput({ text: "/loop 2 investigate", rawText: "/loop 2 investigate" }));
	expect(ctx.session.prompt).toHaveBeenCalledWith("investigate", {
		streamingBehavior: "followUp",
		images: undefined,
		queuedInputId: "recovered-command",
		queueOnly: true,
		onPromptQueued: undefined,
	});
	expect(ctx.session.completePendingInput).not.toHaveBeenCalled();
});

test("startup notice, pending list, and escaped selector do not dispatch recovered payload", async () => {
	const { ctx, helpers } = makeBuiltinCtx([]);
	const input = recoveredInput({ state: "in-flight" });
	ctx.session.getPendingInputRecovery = () => [input];
	const confirm = mock(async (_ids: string[]) => ({ confirmed: [] as string[] }));
	ctx.session.confirmPendingInputs = confirm;
	ctx.showHookSelector = async () => undefined;
	helpers.showPendingInputRecoveryNotice();
	await executeBuiltinSlashCommand("/pending-inputs list", { ctx, draftDetached: true });
	await executeBuiltinSlashCommand("/pending-inputs", { ctx, draftDetached: true });
	expect(ctx.showWarning).toHaveBeenCalledWith(
		"1 pending human input recovered; use /pending-inputs to review. Nothing will run until you confirm.",
	);
	expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("WARNING: possibly delivered"));
	expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining(input.id));
	expect(confirm).not.toHaveBeenCalled();
	expect(ctx.session.prompt).not.toHaveBeenCalled();
	expect(ctx.session.markPendingInputInFlight).not.toHaveBeenCalled();
});

test("/pending-inputs confirm dispatches raw builtins only after explicit ID selection", async () => {
	const { ctx } = makeBuiltinCtx([]);
	const input = recoveredInput({ state: "in-flight" });
	ctx.session.getPendingInputRecovery = () => [input];
	const newSession = mock(async () => {});
	ctx.handleNewCommand = newSession;
	ctx.session.confirmPendingInputs = async (ids, options) => {
		expect(ids).toEqual([input.id]);
		if (!options?.dispatch) throw new Error("Raw input requires the actual host dispatcher");
		await options.dispatch(input);
		return { confirmed: [input.id] };
	};
	await executeBuiltinSlashCommand(`/pending-inputs confirm ${input.id}`, { ctx, draftDetached: true });
	expect(newSession).toHaveBeenCalledTimes(1);
	expect(ctx.session.markPendingInputInFlight).toHaveBeenCalledWith(input.id);
	expect(ctx.session.prompt).not.toHaveBeenCalled();
	expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("possibly delivered"));
});

test("/pending-inputs discard all is durable and never invokes the host dispatcher", async () => {
	const { ctx } = makeBuiltinCtx([]);
	let pending = [recoveredInput(), recoveredInput({ id: "second-id", order: 2 })];
	ctx.session.getPendingInputRecovery = () => pending;
	const discard = mock((ids: string[]) => {
		pending = pending.filter(input => !ids.includes(input.id));
		return { discarded: ids };
	});
	ctx.session.discardPendingInputs = discard;
	await executeBuiltinSlashCommand("/pending-inputs discard all", { ctx, draftDetached: true });
	expect(discard).toHaveBeenCalledWith(["recovered-command", "second-id"]);
	expect(pending).toEqual([]);
	expect(ctx.session.markPendingInputInFlight).not.toHaveBeenCalled();
	expect(ctx.session.prompt).not.toHaveBeenCalled();
});

test("a recovered prompt-bearing mode keeps its UUID pending until the correlated prompt receipt", async () => {
	const { ctx, helpers } = makeBuiltinCtx([]);
	ctx.handlePlanModeCommand = async (prompt, input) => {
		await ctx.session.prompt(prompt ?? "", {
			streamingBehavior: input?.queueOnly ? undefined : "steer",
			images: input?.images,
			queuedInputId: input?.queuedInputId,
			queueOnly: input?.queueOnly,
		});
		return true;
	};
	await helpers.dispatchPendingInput(recoveredInput({ text: "/plan review this", rawText: "/plan review this" }));
	expect(ctx.session.prompt).toHaveBeenCalledWith("review this", {
		streamingBehavior: undefined,
		images: undefined,
		queuedInputId: "recovered-command",
		queueOnly: true,
	});
	expect(ctx.session.markPendingInputInFlight).toHaveBeenCalledWith("recovered-command");
	expect(ctx.session.completePendingInput).not.toHaveBeenCalled();
});

test("raw TUI recovery awaits local handler completion after prompt admission", async () => {
	const { ctx, helpers } = makeBuiltinCtx([]);
	const admitted = Promise.withResolvers<void>();
	const localCompleted = Promise.withResolvers<void>();
	ctx.session.prompt = mock(async (_text, options) => {
		expect(options?.queueOnly).toBe(true);
		options?.onPromptAdmitted?.();
		admitted.resolve();
		await localCompleted.promise;
		return false;
	});
	let dispatched = false;
	const recovery = helpers
		.dispatchPendingInput(recoveredInput({ text: "/void-cmd", rawText: "/void-cmd" }))
		.then(() => {
			dispatched = true;
		});
	await admitted.promise;
	expect(dispatched).toBe(false);
	localCompleted.resolve();
	await recovery;
	expect(dispatched).toBe(true);
});

describe("flushCompactionQueue after a queued compaction", () => {
	test("holds follow-ups until the queued compaction runs, not an earlier auto pass", async () => {
		const { ctx, prompt, flush } = makeCtx(
			[{ text: "held behind /compact", mode: "followUp" }],
			undefined,
			"forward",
		);
		ctx.yieldCompaction = { text: "/compact", sessionId: "s1", leafId: "e1" };
		await flush();

		expect(prompt).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages).toEqual([
			{ queuedInputId: "raw-0", text: "held behind /compact", mode: "followUp" },
		]);
	});

	test.each([
		["hands held follow-ups back when /tree moved to another branch", [{ id: "e9" }], true],
		[
			"delivers them when the branch still continues from where they were queued",
			[{ id: "e1" }, { id: "e2" }],
			false,
		],
	])("%s", async (_name, branch, restored) => {
		const { ctx, prompt, flush } = makeCtx(
			[{ text: "held behind /compact", mode: "followUp" }],
			undefined,
			"forward",
		);
		const restoreCompactionQueueToEditor = mock(() => {});
		Object.assign(ctx, {
			yieldCompaction: undefined,
			// Set by the queued pass when it took over from the request.
			compactionQueueOrigin: { sessionId: "s1", leafId: "e1" },
			sessionManager: { getSessionId: () => "s1", getBranch: () => branch },
			restoreCompactionQueueToEditor,
		});
		await flush();
		expect(restoreCompactionQueueToEditor).toHaveBeenCalledTimes(restored ? 1 : 0);
		expect(prompt).toHaveBeenCalledTimes(restored ? 0 : 1);
		expect(ctx.compactionQueueOrigin).toBeUndefined();
	});
});

test("a queued compaction hands raw input back to Main without overwriting a focused worker's draft", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
	const { ctx } = makeCtx(
		[
			{
				text: "normalized input",
				rawText: "original input [Image #1]",
				mode: "followUp",
				rawImages: [image],
				rawImageLinks: ["/tmp/original.png"],
			},
		],
		undefined,
	);
	const restoreWorkerDraft = mock((_id: string, _text: string, _images?: unknown, _links?: unknown) => {});
	Object.assign(ctx, {
		focusedAgentId: "worker",
		yieldCompaction: { text: "/compact", sessionId: "s1", leafId: "e1" },
		compactionQueueOrigin: { sessionId: "s1", leafId: "e1" },
		restoreWorkerDraft,
	});

	new InputController(ctx).restoreCompactionQueueToEditor();

	expect(restoreWorkerDraft).toHaveBeenCalledWith(
		MAIN_AGENT_ID,
		"/compact\n\noriginal input [Image #1]",
		[image],
		["/tmp/original.png"],
	);
	expect(ctx.session.releasePendingInput).toHaveBeenCalledWith("raw-0");
	expect(ctx.compactionQueuedMessages).toEqual([]);
	expect(ctx.yieldCompaction).toBeUndefined();
	expect(ctx.compactionQueueOrigin).toBeUndefined();
});
