import { describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: message.content.filter(block => block.type === "text").map(block => block.text);
	});
}

describe("queued message durable delivery boundary", () => {
	it("awaits host durability before committing policy or exposing a queue batch", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, followUpMode: "all" });
		const first = createUserMessage("first");
		const second = createUserMessage("second");
		const context = createUserMessage("prepared context");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const order: string[] = [];
		agent.prepareQueuedMessages = () => {
			order.push("prepare");
			return {
				beforeDelivery: async () => {
					order.push("before delivery");
					reached.resolve();
					await release.promise;
					order.push("durable");
				},
				commit: () => {
					order.push("commit");
					agent.setSystemPrompt(["committed policy"]);
					return [context];
				},
			};
		};
		agent.followUp(first);
		agent.followUp(second);
		const running = agent.continue();
		await reached.promise;
		expect(order).toEqual(["prepare", "before delivery"]);
		expect(agent.peekFollowUpQueue()).toEqual([first, second]);
		expect(agent.state.messages).toEqual([]);
		expect(agent.state.systemPrompt).not.toEqual(["committed policy"]);
		expect(mock.calls).toEqual([]);
		release.resolve();
		await running;
		expect(order).toEqual(["prepare", "before delivery", "durable", "commit"]);
		expect(mock.calls).toHaveLength(1);
		expect(userTexts(mock.calls[0]!.context.messages)).toEqual(["first", "second", "prepared context"]);
		expect(mock.calls[0]!.context.systemPrompt).toEqual(["committed policy"]);
		expect(agent.state.messages.slice(0, 3)).toEqual([first, second, context]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("rejects a failed durable boundary without committing or losing original messages", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		const original = createUserMessage("retry original");
		let commits = 0;
		agent.prepareQueuedMessages = () => ({
			beforeDelivery: async () => {
				throw new Error("journal flush failed");
			},
			commit: () => {
				commits++;
				return [createUserMessage("uncommitted context")];
			},
		});
		agent.followUp(original);
		await expect(agent.continue()).rejects.toThrow("journal flush failed");
		expect(commits).toBe(0);
		expect(agent.peekFollowUpQueue()).toEqual([original]);
		expect(agent.state.messages).toEqual([]);
		expect(mock.calls).toEqual([]);
		agent.prepareQueuedMessages = undefined;
		await agent.continue();
		expect(userTexts(mock.calls[0]!.context.messages)).toEqual(["retry original"]);
		expect(agent.state.messages.filter(message => message === original)).toHaveLength(1);
	});

	it.each(["abort", "replace", "clear"] as const)(
		"rechecks ownership after the durable await when a claim is cancelled by %s",
		async cancellation => {
			const mock = createMockModel({ handler: { content: ["done"] } });
			const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, followUpMode: "all" });
			const original = createUserMessage("old owned input");
			const later = createUserMessage("new input");
			const reached = Promise.withResolvers<AbortSignal>();
			const release = Promise.withResolvers<void>();
			let commits = 0;
			agent.prepareQueuedMessages = (_messages, signal) => ({
				beforeDelivery: async () => {
					reached.resolve(signal);
					await release.promise;
				},
				commit: () => {
					commits++;
					return [createUserMessage("stale context")];
				},
			});
			agent.followUp(original);
			const running = agent.continue().catch((error: unknown) => error);
			const signal = await reached.promise;
			if (cancellation === "replace") agent.replaceQueues([], [later]);
			else if (cancellation === "clear") agent.clearFollowUpQueue();
			else agent.followUp(later);
			agent.abort();
			expect(signal.aborted).toBe(true);
			release.resolve();
			await running;
			expect(commits).toBe(0);
			expect(mock.calls).toEqual([]);
			expect(agent.state.messages).toEqual([]);
			expect(agent.peekFollowUpQueue()).toEqual(
				cancellation === "abort" ? [original, later] : cancellation === "replace" ? [later] : [],
			);
			if (cancellation !== "clear") {
				agent.prepareQueuedMessages = undefined;
				await agent.continue();
				expect(userTexts(mock.calls[0]!.context.messages)).toEqual(
					cancellation === "abort" ? ["old owned input", "new input"] : ["new input"],
				);
			}
		},
	);

	it("does not consume a prepared batch when final synchronous validation declines it", async () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		const original = createUserMessage("retained original");
		let durable = false;
		let commits = 0;
		agent.prepareQueuedMessages = () => ({
			beforeDelivery: async () => {
				durable = true;
			},
			commit: () => {
				expect(durable).toBe(true);
				commits++;
				return undefined;
			},
		});
		agent.followUp(original);
		await expect(agent.continue()).rejects.toThrow("Queued message preparation cancelled");
		expect(commits).toBe(1);
		expect(agent.peekFollowUpQueue()).toEqual([original]);
		expect(mock.calls).toEqual([]);
		expect(agent.state.messages).toEqual([]);
		agent.prepareQueuedMessages = undefined;
		await agent.continue();
		expect(userTexts(mock.calls[0]!.context.messages)).toEqual(["retained original"]);
	});
});
