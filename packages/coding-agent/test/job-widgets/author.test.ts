import { describe, expect, it, spyOn } from "bun:test";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildPromptSources,
	createModelJobCaptionWriter,
	createModelJobWidgetAuthor,
	type ModelJobWidgetAuthorOptions,
	redactWidgetSample,
	renderJobWidgetPrompt,
} from "../../src/job-widgets";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const TOKEN = "ghp_Abcdefghijklmnopqrstuvwxyz0123456789AB";

const identity = (line: string) => line;
const source = (id: string, lines: number, head: string[], tail: string[] = []) => ({
	id,
	label: id,
	size: 1,
	lines,
	head,
	tail,
});

describe("job widget author prompt", () => {
	it("never sends a credential in the brief or the samples to the author model", () => {
		const text = renderJobWidgetPrompt(
			{
				jobId: "bg_1",
				brief: { kind: "bash", command: `GH_TOKEN=${TOKEN} ./bench.sh | tail -5` },
				sources: [source("pipe:1", 2, [`auth ${TOKEN}`, "req 1 rps=40"])],
			},
			line => redactWidgetSample(line),
		);
		expect(text).not.toContain(TOKEN);
		expect(text).toContain("req 1 rps=40");
	});

	it("keeps three lines of each shape in the head and the tail, so repeated progress lines do not crowd out the rest", () => {
		const progress = (from: number, count: number) =>
			Array.from(
				{ length: count },
				(_, index) => `step ${from + index}/1000 | loss ${(2 / (from + index)).toFixed(4)}`,
			);
		const [sample] = buildPromptSources(
			[
				source(
					"out",
					400,
					["loading model", ...progress(1, 29)],
					[...progress(300, 30), "[eval] step 330 val_loss 0.2100", ...progress(331, 29)],
				),
			],
			identity,
		);
		expect(sample.head).toEqual(["loading model", ...progress(1, 3)]);
		// The tail keeps the newest of each shape, oldest first, and the one-off eval line.
		expect(sample.tail).toEqual(["[eval] step 330 val_loss 0.2100", ...progress(357, 3)]);
		expect(sample.omitted).toBe(400 - 4 - 4);
	});

	it("caps samples at 12 KB, sharing the budget across sources and keeping each source's newest lines", () => {
		const long = (prefix: string, count: number) =>
			Array.from({ length: count }, (_, index) => `${prefix} ${index} ${"x".repeat(400)}`);
		const sources = buildPromptSources(
			[source("out", 500, long("head", 30), long("tail", 60)), source("pipe:1", 3, ["a", "b", "c"])],
			identity,
		);
		const bytes = sources
			.flatMap(source => [...source.head, ...source.tail])
			.reduce((sum, line) => sum + line.length + 1, 0);
		expect(bytes).toBeLessThanOrEqual(12 * 1024);
		// Lines are cut at 300 chars.
		expect(Math.max(...sources[0].head.map(line => line.length))).toBe(300);
		// The busy source's share ends on its newest line; the quiet source still gets all of its lines.
		expect(sources[0].tail.at(-1)?.startsWith("tail 59 ")).toBe(true);
		expect(sources[1].head).toEqual(["a", "b", "c"]);
	});

	it("threads requester context and preserves gateway ids in its usage callback", async () => {
		const model = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!model) throw new Error("Expected bundled widget model");
		const response = {
			...createAssistantMessage('{"version":1}'),
			gatewayRequestId: "widget-final",
			gatewayRequestIds: ["widget-first", "widget-final"],
		};
		const complete = spyOn(agentCore, "instrumentedCompleteSimple").mockResolvedValue(response);
		const inferenceSession = { id: "requester", parentId: "parent", projectId: "project", agent: "main" };
		const usage: unknown[] = [];
		try {
			const author = createModelJobWidgetAuthor({
				settings: Settings.isolated({ modelRoles: { widget: `${model.provider}/${model.id}` } }),
				modelRegistry: {
					getAvailable: () => [model],
					getApiKey: async () => "test-key",
					resolver: () => async () => "test-key",
				} as never,
				sessionId: () => inferenceSession.id,
				inferenceSession: async () => inferenceSession,
				onUsage: message => usage.push(message),
			});
			await author(
				{ jobId: "bg_1", brief: { kind: "bash", command: "bench" }, sources: [] },
				new AbortController().signal,
			);
			expect(complete.mock.calls[0]?.[2]).toMatchObject({
				sessionId: inferenceSession.id,
				inferenceSession,
				requestPurpose: "job-widget",
			});
			expect(usage).toEqual([response]);
		} finally {
			complete.mockRestore();
		}
	});

	it("falls through to the next widget model when a route replies with an error", async () => {
		const primary = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallback = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!primary || !fallback) throw new Error("Expected bundled widget models");
		const failure = (id: string) => ({
			...createAssistantMessage(""),
			content: [],
			stopReason: "error" as const,
			errorMessage: `${id} overloaded`,
		});
		const complete = spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async model =>
			model.id === primary.id ? failure(model.id) : createAssistantMessage('{"version":1}'),
		);
		const usage: unknown[] = [];
		const options: ModelJobWidgetAuthorOptions = {
			// The role picks the primary; `retry.fallbackChains.widget` names the fallback.
			settings: Settings.isolated({
				modelRoles: { widget: `${primary.provider}/${primary.id}` },
				"retry.fallbackChains": { widget: [`${fallback.provider}/${fallback.id}`] },
			}),
			modelRegistry: {
				getAvailable: () => [primary, fallback],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as never,
			sessionId: () => "sess",
			onUsage: message => usage.push(message),
		};
		const request = { jobId: "bg_1", brief: { kind: "bash" as const, command: "bench" }, sources: [] };
		try {
			const author = createModelJobWidgetAuthor(options);
			expect(await author(request, new AbortController().signal)).toEqual({ version: 1 });
			expect(complete.mock.calls.map(call => call[0].id)).toEqual([primary.id, fallback.id]);
			expect(usage).toHaveLength(2);

			complete.mockImplementation(async model =>
				model.id === primary.id ? failure(model.id) : createAssistantMessage("Runs the benchmark"),
			);
			const caption = createModelJobCaptionWriter(options);
			expect(await caption(request.brief, new AbortController().signal)).toBe("Runs the benchmark");

			complete.mockImplementation(async model => failure(model.id));
			await expect(author(request, new AbortController().signal)).rejects.toThrow(`${fallback.id} overloaded`);
		} finally {
			complete.mockRestore();
		}
	});
});
