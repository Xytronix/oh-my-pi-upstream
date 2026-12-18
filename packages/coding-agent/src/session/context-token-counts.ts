import type { AgentMessage, MessageCountOptions, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { computeNonMessageTokens, type NonMessageTokenSource } from "./context-usage";

export { computeNonMessageTokens, type NonMessageTokenSource };

export function countMessagesTokens(
	messages: readonly AgentMessage[],
	tokenizer: Tokenizer,
	options?: MessageCountOptions,
	startIndex = 0,
): number {
	let tokens = 0;
	for (let index = startIndex; index < messages.length; index++)
		tokens += tokenizer.countMessage(messages[index], options);
	return tokens;
}

export function countContextTokens(
	source: NonMessageTokenSource,
	messages: AgentMessage[],
	pending: AgentMessage[],
	tokenizer: Tokenizer,
	sourceRevision = 0,
	options?: MessageCountOptions,
): number {
	return (
		computeNonMessageTokens(source, tokenizer, sourceRevision) +
		countMessagesTokens(messages, tokenizer, options) +
		countMessagesTokens(pending, tokenizer, options)
	);
}
