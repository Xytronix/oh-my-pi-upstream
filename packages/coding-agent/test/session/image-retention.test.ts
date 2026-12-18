import { describe, expect, it } from "bun:test";
import type {
	Context,
	ImageContent,
	Judge,
	JudgmentRequest,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import type { CompactionJudgeSource } from "@oh-my-pi/pi-coding-agent/session/compaction-judge";
import { ImageRetention } from "@oh-my-pi/pi-coding-agent/session/image-retention";
import { clampProviderContextImages } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";

// A DeepSeek proxy allows 5 images per request.
const MODEL = buildModel({
	...toModelSpec(getBundledModel("deepseek", "deepseek-flash")),
	baseUrl: "https://deepseek-proxy.example/v1",
});

const image = (name: string): ImageContent => ({
	type: "image",
	data: Buffer.from(name).toString("base64"),
	mimeType: "image/png",
});
const nameOf = (image: ImageContent) => Buffer.from(image.data, "base64").toString();
const text = (value: string): TextContent => ({ type: "text", text: value });
const user = (content: UserMessage["content"], extra: Partial<UserMessage> = {}): UserMessage => ({
	role: "user",
	content,
	timestamp: 0,
	...extra,
});
const shot = (name: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: `call-${name}`,
	toolName: "screenshot",
	content: [text(`captured ${name}`), image(name)],
	isError: false,
	timestamp: 0,
});
const kept = (context: Context) =>
	context.messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content.flatMap(part => (part.type === "image" ? [nameOf(part)] : []))
			: [],
	);

/** History of six screenshots under one request, then a current turn with its own screenshot `r6`. */
function session(
	first: Message[] = [user("find the logo"), ...["r0", "r1", "r2", "r3", "r4", "r5"].map(shot)],
): Context {
	return { systemPrompt: [], messages: [...first, user("now fix the header"), shot("r6")] };
}

interface FakeJudge extends Judge {
	requests: JudgmentRequest[];
}

/** A judge answering each image's noul from `scores` by image name; `answer` overrides the reply. */
function fakeJudge(
	scores: Record<string, number>,
	answer?: (request: JudgmentRequest, signal: AbortSignal | undefined) => Promise<unknown>,
): FakeJudge {
	const requests: JudgmentRequest[] = [];
	return {
		label: "fake",
		requests,
		judge: (async (request: JudgmentRequest, options?: { signal?: AbortSignal }) => {
			requests.push(request);
			if (answer) return answer(request, options?.signal);
			const name = nameOf(request.images![0]!);
			return { answers: { needed: { type: "noul", noul: scores[name] } } };
		}) as Judge["judge"],
	};
}

function retention(judge: Judge, options: { enabled?: boolean; deadlineMs?: number } = {}) {
	const source: CompactionJudgeSource = {
		enabled: () => options.enabled ?? true,
		deadlineMs: () => options.deadlineMs ?? 3_500,
		judge: () => judge,
	};
	return new ImageRetention(source);
}

describe("judge-guided image retention", () => {
	it("keeps the older images the task needs most and never judges the current turn's", async () => {
		const judge = fakeJudge({ r0: 0.9, r1: 0.1, r2: 0.8, r3: 0.2, r4: 0.7, r5: 0.6 });
		const context = session();
		const result = await retention(judge).clamp(context, MODEL);

		expect(kept(result)).toEqual(["r0", "r2", "r4", "r5", "r6"]);
		// Oldest-first would have kept r2..r6.
		expect(kept(clampProviderContextImages(context, MODEL))).toEqual(["r2", "r3", "r4", "r5", "r6"]);
		expect(judge.requests.map(request => nameOf(request.images![0]!))).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
		expect(judge.requests[0]!.state).toMatchObject({
			task: ["find the logo", "now fix the header"],
			image: { source: "tool result", tool: "screenshot", text: "captured r0" },
		});
		expect(judge.requests[0]!.questions.needed).toMatchObject({ type: "noul" });
		// Dropped images leave the clamp's omission note.
		expect(JSON.stringify(result.messages[2])).toContain("omitted: provider image limit");
		expect(kept(context)).toEqual(["r0", "r1", "r2", "r3", "r4", "r5", "r6"]);
	});

	it("drops the older of equally needed images", async () => {
		const context = session();
		const result = await retention(fakeJudge({ r0: 0.5, r1: 0.5, r2: 0.5, r3: 0.5, r4: 0.5, r5: 0.5 })).clamp(
			context,
			MODEL,
		);
		expect(kept(result)).toEqual(["r2", "r3", "r4", "r5", "r6"]);
	});

	it("biases toward an image the user pasted", async () => {
		const context = session([
			user([text("compare to this mock"), image("pasted")]),
			...["t0", "t1", "t2", "t3", "t4"].map(shot),
		]);
		const judge = fakeJudge({ pasted: 0.5, t0: 0.7, t1: 0.7, t2: 0.6, t3: 0.9, t4: 0.9 });
		const result = await retention(judge).clamp(context, MODEL);
		expect(kept(result)).toEqual(["pasted", "t1", "t3", "t4", "r6"]);
		expect(judge.requests[0]!.state).toMatchObject({ image: { source: "pasted by the user" } });
	});

	it("judges each image once per user request", async () => {
		const judge = fakeJudge({ r0: 0.9, r1: 0.1, r2: 0.8, r3: 0.2, r4: 0.7, r5: 0.6 });
		const retained = retention(judge);
		const context = session();
		await retained.clamp(context, MODEL);
		expect(kept(await retained.clamp(context, MODEL))).toEqual(["r0", "r2", "r4", "r5", "r6"]);
		expect(judge.requests).toHaveLength(6);
	});

	it("drops oldest-first without judging while disabled", async () => {
		const judge = fakeJudge({});
		const context = session();
		expect(await retention(judge, { enabled: false }).clamp(context, MODEL)).toEqual(
			clampProviderContextImages(context, MODEL),
		);
		expect(judge.requests).toHaveLength(0);
	});

	it.each([
		["a failed judgment", () => Promise.reject(new Error("judge down"))],
		["an out-of-range probability", async () => ({ answers: { needed: { type: "noul", noul: 1.5 } } })],
		["a missing answer", async () => ({ answers: {} })],
	])(
		"falls back to oldest-first on %s, and does not wait on the judge again for that request",
		async (_label, answer) => {
			const judge = fakeJudge({}, answer);
			const retained = retention(judge);
			const context = session();
			const oldestFirst = clampProviderContextImages(context, MODEL);
			expect(await retained.clamp(context, MODEL)).toEqual(oldestFirst);
			const calls = judge.requests.length;
			expect(await retained.clamp(context, MODEL)).toEqual(oldestFirst);
			expect(judge.requests).toHaveLength(calls);
		},
	);

	it("falls back to oldest-first at the deadline, even when the judge never settles", async () => {
		const judge = fakeJudge({}, () => new Promise(() => {}));
		const context = session();
		const started = performance.now();
		expect(await retention(judge, { deadlineMs: 50 }).clamp(context, MODEL)).toEqual(
			clampProviderContextImages(context, MODEL),
		);
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	it("propagates the caller's abort instead of answering", async () => {
		const controller = new AbortController();
		const judge = fakeJudge({}, () => {
			controller.abort(new Error("cancelled"));
			return new Promise(() => {});
		});
		await expect(retention(judge).clamp(session(), MODEL, controller.signal)).rejects.toThrow("cancelled");
	});
});
