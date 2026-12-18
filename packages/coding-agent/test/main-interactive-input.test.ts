import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { readPipedInput, submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { discoverTitleSystemPromptFile } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const cleanupDirs: string[] = [];

afterEach(async () => {
	await Promise.all(cleanupDirs.splice(0).map(dir => removeWithRetries(dir)));
	vi.restoreAllMocks();
});

/** A temp dir holding `.omp/<file>` with `content`. */
async function projectWith(file: string, content: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-main-input-"));
	cleanupDirs.push(dir);
	await fs.mkdir(path.join(dir, ".omp"));
	await fs.writeFile(path.join(dir, ".omp", file), content);
	return dir;
}

it("discoverTitleSystemPromptFile finds TITLE_SYSTEM.md in the project omp config directory", async () => {
	const dir = await projectWith("TITLE_SYSTEM.md", "custom title prompt");
	expect(discoverTitleSystemPromptFile(dir)).toBe(path.join(dir, ".omp", "TITLE_SYSTEM.md"));
});

it("readPipedInput reads redirected stdin when Bun reports isTTY as undefined", async () => {
	const originalIsTTY = process.stdin.isTTY;
	const readText = vi.spyOn(Bun.stdin, "text").mockResolvedValue("piped prompt\n");
	Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
	try {
		expect(await readPipedInput()).toBe("piped prompt\n");
		expect(readText).toHaveBeenCalledTimes(1);
	} finally {
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
	}
});

function createMode(options: { pendingStart?: boolean; skillCommands?: Map<string, Skill>; loopPrompt?: string } = {}) {
	return {
		markPendingSubmissionStarted: vi.fn(() => options.pendingStart ?? true),
		finishPendingSubmission: vi.fn(),
		showError: vi.fn(),
		checkShutdownRequested: vi.fn(async () => {}),
		skillCommands: options.skillCommands ?? new Map<string, Skill>(),
		optimisticSkillMessagePending: false,
		renderOptimisticSkillMessage: vi.fn(),
		clearOptimisticSkillMessage: vi.fn(),
		restoreDroppedPrompt: vi.fn(),
		loopPrompt: options.loopPrompt,
		pauseLoop: vi.fn(),
	};
}

const skillPromptBuilder = { buildUserSkillPrompt: buildSkillPromptMessage };

function createSession(prompt: () => Promise<boolean> = async () => true, isStreaming = false) {
	return {
		...skillPromptBuilder,
		prompt: vi.fn(prompt),
		promptCustomMessage: vi.fn(async (_message: unknown, _options?: unknown) => true),
		resume: vi.fn(async () => {}),
		isStreaming,
	};
}

function createInput(overrides: Partial<SubmittedUserInput> = {}): SubmittedUserInput {
	return { text: "hello", images: undefined, cancelled: false, started: false, ...overrides };
}

/** Submit `input` and return the mode and session it ran against. */
async function submit(input: Partial<SubmittedUserInput>, mode = createMode(), session = createSession()) {
	const submitted = createInput(input);
	await submitInteractiveInput(mode, session, submitted);
	return { mode, session, input: submitted };
}

describe("submitInteractiveInput", () => {
	it("routes already-started continue shortcuts to session.resume instead of a prompt", async () => {
		const { mode, session, input } = await submit(
			{ text: ".", started: true, resume: true },
			createMode({ pendingStart: false }),
		);
		expect(mode.markPendingSubmissionStarted).not.toHaveBeenCalled();
		expect(session.resume).toHaveBeenCalledTimes(1);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it("skips prompting when optimistic submission was cancelled before start", async () => {
		const { mode, session, input } = await submit(
			{ queuedInputId: "cancelled-pending-id" },
			createMode({ pendingStart: false }),
		);
		expect(mode.markPendingSubmissionStarted).toHaveBeenCalledWith(input);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	});

	it("routes hidden custom submissions through promptCustomMessage with followUp queueing", async () => {
		const { mode, session, input } = await submit({ text: "continue goal", customType: "goal-continuation" });
		expect(session.prompt).not.toHaveBeenCalled();
		// Even when idle, followUp is passed so a background turn that starts in the
		// read-vs-dispatch gap queues the message instead of throwing AgentBusyError.
		expect(session.promptCustomMessage).toHaveBeenCalledWith(
			{ customType: "goal-continuation", content: "continue goal", display: false, attribution: "agent" },
			{ streamingBehavior: "followUp" },
		);
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "idle submission defaults to followUp", streaming: false, behavior: undefined, expected: "followUp" },
		{ name: "steer intent (normal Enter) is honored", streaming: true, behavior: "steer", expected: "steer" },
	] as const)("$name", async ({ streaming, behavior, expected }) => {
		const { mode, session } = await submit(
			{ text: "go", streamingBehavior: behavior },
			createMode(),
			createSession(undefined, streaming),
		);
		expect(session.prompt).toHaveBeenCalledWith("go", { images: undefined, streamingBehavior: expected });
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "parks the loop when dispatch consumes the armed body locally",
			text: "/body",
			forwarded: false,
			parks: true,
		},
		{ name: "keeps the loop armed when dispatch starts a turn", text: "/body", forwarded: true, parks: false },
		{ name: "ignores local consumption of another body", text: "/other", forwarded: false, parks: false },
	])("$name", async ({ text, forwarded, parks }) => {
		const { mode } = await submit(
			{ text },
			createMode({ loopPrompt: "/body" }),
			createSession(async () => forwarded),
		);
		expect(mode.pauseLoop).toHaveBeenCalledTimes(parks ? 1 : 0);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it("parks the loop and shows the error when dispatch rejects the armed body", async () => {
		const { mode, input } = await submit(
			{ text: "failing body" },
			createMode({ loopPrompt: "failing body" }),
			createSession(async () => {
				throw new Error("attachment too large");
			}),
		);
		expect(mode.pauseLoop).toHaveBeenCalledTimes(1);
		expect(mode.showError).toHaveBeenCalledWith("attachment too large");
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	});

	it("routes a resubmitted /skill: prompt through promptCustomMessage instead of raw text (regression for #8137-style loop resubmit)", async () => {
		const skillDir = await projectWith("recap.md", "---\nname: recap\n---\nSummarize recent changes.\n");
		const filePath = path.join(skillDir, ".omp", "recap.md");
		const skill: Skill = { name: "recap", description: "", filePath, baseDir: skillDir, source: "test" };
		const { mode, session } = await submit(
			{ text: "/skill:recap what changed", queuedInputId: "durable-skill-id" },
			createMode({ skillCommands: new Map([["skill:recap", skill]]) }),
		);
		expect(session.prompt).not.toHaveBeenCalled();
		const skillMessage = { customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user" };
		expect(session.promptCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				...skillMessage,
				display: true,
				details: expect.objectContaining({ name: "recap", args: "what changed" }),
			}),
			expect.objectContaining({ streamingBehavior: "followUp", queuedInputId: "durable-skill-id" }),
		);
		expect(JSON.stringify(session.promptCustomMessage.mock.calls[0]?.[0])).not.toContain("durable-skill-id");
		// The row paints before the awaited dispatch, so a slow preflight does not
		// leave a loop iteration invisible (issue #8895).
		expect(mode.renderOptimisticSkillMessage).toHaveBeenCalledWith(
			expect.objectContaining({ role: "custom", ...skillMessage }),
			expect.anything(),
		);
		expect(mode.showError).not.toHaveBeenCalled();
	});
});

it("main-loop handoff keeps the staged UUID and queue intent without putting recovery metadata in text", async () => {
	const mode = createMode();
	const session = {
		...skillPromptBuilder,
		prompt: vi.fn(async (_text: string, _options?: unknown) => true),
		promptCustomMessage: vi.fn(async () => true),
		resume: vi.fn(async () => {}),
		isStreaming: true,
	};
	const input = createInput({
		text: "human follow-up",
		queuedInputId: "original-submission-uuid",
		streamingBehavior: "steer",
	});
	await submitInteractiveInput(mode, session, input);
	expect(session.prompt).toHaveBeenCalledWith("human follow-up", {
		images: undefined,
		streamingBehavior: "steer",
		queuedInputId: "original-submission-uuid",
	});
	expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	expect(mode.showError).not.toHaveBeenCalled();
});

// Prepared synthetic groups replay through AgentSession.confirmPendingInputs, not editor submissions.
for (const kind of ["plain", "custom"] as const) {
	it(`main awaits queue-only ${kind} admission with the durable UUID and original mode`, async () => {
		const mode = createMode();
		const admitted = Promise.withResolvers<void>();
		const finishEnqueue = Promise.withResolvers<void>();
		const dispatch = vi.fn(async (_message: unknown, _options?: unknown) => {
			admitted.resolve();
			await finishEnqueue.promise;
			return true;
		});
		const session = {
			...skillPromptBuilder,
			prompt: dispatch,
			promptCustomMessage: dispatch,
			resume: vi.fn(async () => {}),
			isStreaming: false,
		};
		const input = createInput({
			text: "Recovered kickoff",
			queuedInputId: "recovered-main-id",
			queueOnly: true,
			streamingBehavior: "steer",
			...(kind === "custom" ? { customType: "goal-continuation" } : {}),
		});
		const submitted = submitInteractiveInput(mode, session, input);
		await admitted.promise;
		expect(dispatch.mock.calls[0]?.[1]).toEqual(
			expect.objectContaining({
				queueOnly: true,
				queuedInputId: input.queuedInputId,
				streamingBehavior: "steer",
			}),
		);
		if (kind === "custom") {
			expect(dispatch.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ attribution: "agent", display: false }));
		}
		expect(mode.finishPendingSubmission).not.toHaveBeenCalled();
		finishEnqueue.resolve();
		await submitted;
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});
}

it("main keeps the implicit saved queue mode for a recovered mode-wrapper handoff", async () => {
	const mode = createMode();
	const session = {
		...skillPromptBuilder,
		prompt: vi.fn(async (_text: string, _options?: unknown) => true),
		promptCustomMessage: vi.fn(async () => true),
		resume: vi.fn(async () => {}),
		isStreaming: false,
	};
	await submitInteractiveInput(
		mode,
		session,
		createInput({
			queuedInputId: "wrapper-uuid",
			queueOnly: true,
		}),
	);
	expect(session.prompt).toHaveBeenCalledWith("hello", {
		images: undefined,
		streamingBehavior: undefined,
		queuedInputId: "wrapper-uuid",
		queueOnly: true,
	});
});

it("main forwards queue-only skill recovery without painting a RAM-only optimistic row", async () => {
	const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-recovered-skill-"));
	cleanupDirs.push(skillDir);
	const filePath = path.join(skillDir, "recap.md");
	await Bun.write(filePath, "---\nname: recap\n---\nSummarize recent changes.\n");
	const skill: Skill = { name: "recap", description: "", filePath, baseDir: skillDir, source: "test" };
	const skillCommands = new Map<string, Skill>();
	skillCommands.set("skill:recap", skill);
	const mode = createMode({ skillCommands });
	const admitted = Promise.withResolvers<void>();
	const finishEnqueue = Promise.withResolvers<void>();
	const session = {
		...skillPromptBuilder,
		prompt: vi.fn(async () => true),
		promptCustomMessage: vi.fn(async (_message: unknown, _options?: unknown) => {
			admitted.resolve();
			await finishEnqueue.promise;
			return true;
		}),
		resume: vi.fn(async () => {}),
		isStreaming: false,
	};
	const input = createInput({
		text: "/skill:recap what changed",
		queuedInputId: "recovered-skill-id",
		queueOnly: true,
	});
	const submitted = submitInteractiveInput(mode, session, input);
	await admitted.promise;
	expect(session.promptCustomMessage).toHaveBeenCalledWith(
		expect.objectContaining({ customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user" }),
		expect.objectContaining({ queuedInputId: input.queuedInputId, queueOnly: true, streamingBehavior: undefined }),
	);
	expect(mode.renderOptimisticSkillMessage).not.toHaveBeenCalled();
	expect(mode.finishPendingSubmission).not.toHaveBeenCalled();
	finishEnqueue.resolve();
	await submitted;
	expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	expect(mode.showError).not.toHaveBeenCalled();
});
