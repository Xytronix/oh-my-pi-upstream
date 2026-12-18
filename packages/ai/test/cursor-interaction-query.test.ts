import { describe, expect, it } from "bun:test";
import { type BlockState, handleServerMessage } from "@oh-my-pi/pi-ai/providers/cursor";
import type { CursorExecHandlers } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	type AgentClientMessage,
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	AskQuestionInteractionQuerySchema,
	CreatePlanArgsSchema,
	CreatePlanRequestQuerySchema,
	ExaFetchRequestQuerySchema,
	ExaSearchRequestQuerySchema,
	type InteractionQuery,
	InteractionQuerySchema,
	SetupVmEnvironmentArgsSchema,
	SwitchModeArgsSchema,
	SwitchModeRequestQuerySchema,
	WebSearchRequestQuerySchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

import { assistantMessage } from "./helpers/tai8";

type ProtoUnknownField = { no: number; wireType: number; data: Uint8Array };
type ProtoUnknownBag = { $unknown?: ProtoUnknownField[] };

function emptyBlockState(): BlockState {
	return {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: () => {},
		setThinkingBlock: () => {},
		setToolCall: () => {},
		setFirstTokenTime: () => {},
	};
}

function decodeConnectFrame(frame: Buffer): AgentClientMessage {
	return fromBinary(AgentClientMessageSchema, frame.subarray(5));
}

async function dispatchQuery(query: InteractionQuery, execHandlers?: CursorExecHandlers): Promise<Buffer[]> {
	const frames: Buffer[] = [];
	const h2Request = {
		write(chunk: Buffer) {
			frames.push(chunk);
			return true;
		},
	} as unknown as Parameters<typeof handleServerMessage>[5];
	const serverMsg = create(AgentServerMessageSchema, {
		message: { case: "interactionQuery", value: query },
	});
	await handleServerMessage(
		serverMsg,
		assistantMessage([], { api: "cursor-agent", provider: "cursor", model: "cursor-composer-2.5", timestamp: 1 }),
		new AssistantMessageEventStream(),
		emptyBlockState(),
		new Map(),
		h2Request,
		execHandlers,
		undefined,
		{ sawTokenDelta: false },
		[],
	);
	return frames;
}

const webFetchQuery = create(InteractionQuerySchema, { id: 18 });
const unknown: ProtoUnknownBag = webFetchQuery; // The server sends WebFetch as unnamed field 9.
unknown.$unknown = [{ no: 9, wireType: 2, data: new Uint8Array([0x02, 0x0a, 0x00]) }];

async function expectReply(query: InteractionQuery, reply: string, result: unknown) {
	const frames = await dispatchQuery(query);
	expect(frames).toHaveLength(1);
	expect(decodeConnectFrame(frames[0]!).message).toMatchObject({
		case: "interactionResponse",
		value: { id: query.id, result: { case: reply, value: { result } } },
	});
}

const cases: Array<[InteractionQuery["query"], string, unknown]> = [
	[
		{ case: "webSearchRequestQuery", value: create(WebSearchRequestQuerySchema) },
		"webSearchRequestResponse",
		{ case: "approved" },
	],
	[
		{ case: "exaSearchRequestQuery", value: create(ExaSearchRequestQuerySchema) },
		"exaSearchRequestResponse",
		{ case: "approved" },
	],
	[
		{ case: "exaFetchRequestQuery", value: create(ExaFetchRequestQuerySchema) },
		"exaFetchRequestResponse",
		{ case: "approved" },
	],
	[
		{ case: "askQuestionInteractionQuery", value: create(AskQuestionInteractionQuerySchema) },
		"askQuestionInteractionResponse",
		{ result: { case: "rejected" } },
	],
	[
		{ case: "switchModeRequestQuery", value: create(SwitchModeRequestQuerySchema) },
		"switchModeRequestResponse",
		{ case: "rejected" },
	],
	[
		{ case: "createPlanRequestQuery", value: create(CreatePlanRequestQuerySchema) },
		"createPlanRequestResponse",
		{ result: { case: "error" } },
	],
];

describe("cursor interaction query handshake", () => {
	for (const [index, [query, reply, result]] of cases.entries()) {
		it(`answers ${query.case} with ${reply}`, async () => {
			await expectReply(create(InteractionQuerySchema, { id: 11 + index, query }), reply, result);
		});
	}

	it("approves unnamed field-9 permissions with length-prefixed WebFetch framing", async () => {
		await expectReply(webFetchQuery, "webFetchRequestResponse", { case: "approved" });
	});

	it("answers ask, plan, and agent/plan switches when a host is installed", async () => {
		const handlers: CursorExecHandlers = {
			askQuestion: async () => ({ answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] }),
			switchMode: async () => ({ approved: true }),
			createPlan: async () => ({ planUri: "local://demo-plan.md" }),
		};
		const ask = decodeConnectFrame(
			(
				await dispatchQuery(
					create(InteractionQuerySchema, {
						id: 21,
						query: { case: "askQuestionInteractionQuery", value: create(AskQuestionInteractionQuerySchema, {}) },
					}),
					handlers,
				)
			)[0]!,
		);
		const planMode = decodeConnectFrame(
			(
				await dispatchQuery(
					create(InteractionQuerySchema, {
						id: 22,
						query: {
							case: "switchModeRequestQuery",
							value: create(SwitchModeRequestQuerySchema, {
								args: create(SwitchModeArgsSchema, { targetModeId: "plan" }),
							}),
						},
					}),
					handlers,
				)
			)[0]!,
		);
		const plan = decodeConnectFrame(
			(
				await dispatchQuery(
					create(InteractionQuerySchema, {
						id: 23,
						query: {
							case: "createPlanRequestQuery",
							value: create(CreatePlanRequestQuerySchema, {
								args: create(CreatePlanArgsSchema, { name: "demo", plan: "ship it" }),
							}),
						},
					}),
					handlers,
				)
			)[0]!,
		);
		expect(ask.message.value).toMatchObject({
			id: 21,
			result: {
				case: "askQuestionInteractionResponse",
				value: {
					result: {
						result: { case: "success", value: { answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] } },
					},
				},
			},
		});
		expect(planMode.message.value).toMatchObject({
			id: 22,
			result: { case: "switchModeRequestResponse", value: { result: { case: "approved" } } },
		});
		expect(plan.message.value).toMatchObject({
			id: 23,
			result: {
				case: "createPlanRequestResponse",
				value: { result: { planUri: "local://demo-plan.md", result: { case: "success" } } },
			},
		});
	});

	it("rejects debug, ask, and triage even when a mode host is installed", async () => {
		let called = false;
		const handlers: CursorExecHandlers = {
			switchMode: async () => {
				called = true;
				return { approved: true };
			},
		};
		for (const targetModeId of ["debug", "ask", "triage"]) {
			const frame = decodeConnectFrame(
				(
					await dispatchQuery(
						create(InteractionQuerySchema, {
							id: 30,
							query: {
								case: "switchModeRequestQuery",
								value: create(SwitchModeRequestQuerySchema, {
									args: create(SwitchModeArgsSchema, { targetModeId }),
								}),
							},
						}),
						handlers,
					)
				)[0]!,
			);
			expect(frame.message.value).toMatchObject({
				result: { case: "switchModeRequestResponse", value: { result: { case: "rejected" } } },
			});
			if (frame.message.case !== "interactionResponse") throw new Error("expected interactionResponse");
			const response = frame.message.value.result;
			if (response.case !== "switchModeRequestResponse") throw new Error("expected switch response");
			if (response.value.result.case !== "rejected") throw new Error("expected rejected");
			expect(response.value.result.value.reason).toContain(targetModeId);
		}
		expect(called).toBe(false);
	});

	it.each<[string, InteractionQuery["query"]]>([
		["VM setup", { case: "setupVmEnvironmentArgs", value: create(SetupVmEnvironmentArgsSchema) }],
		["an empty query", { case: undefined }],
	])("does not invent a response for %s", async (_name, query) => {
		expect(await dispatchQuery(create(InteractionQuerySchema, { id: 19, query }))).toEqual([]);
	});
});
