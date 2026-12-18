import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { redactDecisionText } from "./redact";

export const SKILL_TASK_CONTEXT_LIMITS = {
	messages: 4,
	messageChars: 1500,
	scannedMessages: 64,
	requestChars: 512,
} as const;

export interface SkillTaskHistory {
	messages: readonly AgentMessage[];
	currentMessage?: AgentMessage;
}

export interface SkillTaskContext {
	purpose: "reference-resolution-only";
	messages: Array<{
		source: "historical-user" | "unverified-assistant";
		messageIndex: number;
		timestamp: number;
		text: string;
		truncated: boolean;
	}>;
}

export function isSkillFollowUp(request: string): boolean {
	if (request.length > SKILL_TASK_CONTEXT_LIMITS.requestChars) return false;
	const text = request.trim();
	return /^(?:(?:ok(?:ay)?|yes|sure|please|ja|bitte)[,!.?\s]+)*(?:(?:can you\s+)?(?:do|fix|implement|apply|test|review|check|deploy|run|finish|work on)\s+(?:it|that|this|them|these|those|all of (?:that|this|it|them|those))\b|(?:go ahead|continue|proceed|carry on)\b|(?:mach|mache|behebe|prüfe)\s+(?:das|dies|alles)\b|weiter\b|(?:yes|ja)(?:\s+(?:please|bitte))?[.!?\s]*$)/iu.test(
		text,
	);
}

export function buildSkillTaskContext(request: string, history?: SkillTaskHistory): SkillTaskContext | undefined {
	if (!history || !isSkillFollowUp(request)) return;
	const { messages, currentMessage } = history;
	const currentIndex = currentMessage ? messages.lastIndexOf(currentMessage) : -1;
	const end = currentIndex < 0 ? messages.length : currentIndex;
	const start = Math.max(0, end - SKILL_TASK_CONTEXT_LIMITS.scannedMessages);
	const selected: SkillTaskContext["messages"] = [];
	let assistantAdded = false;
	let hasUser = false;
	for (let index = end - 1; index >= start && selected.length < SKILL_TASK_CONTEXT_LIMITS.messages; index--) {
		const message = messages[index];
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (message.role === "user" && (message.synthetic || message.attribution === "agent")) continue;
		if (
			currentMessage &&
			message.role === currentMessage.role &&
			message.timestamp === currentMessage.timestamp &&
			message.content === currentMessage.content
		)
			continue;
		if (message.role === "assistant" && (assistantAdded || message.stopReason !== "stop")) continue;
		const raw =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		const clean = redactDecisionText(Bun.stripANSI(raw)).trim();
		if (!clean) continue;
		selected.push({
			source: message.role === "user" ? "historical-user" : "unverified-assistant",
			messageIndex: index,
			timestamp: message.timestamp,
			text:
				clean.length <= SKILL_TASK_CONTEXT_LIMITS.messageChars
					? clean
					: clean.slice(0, 740) + "\n[...omitted...]\n" + clean.slice(-740),
			truncated: clean.length > SKILL_TASK_CONTEXT_LIMITS.messageChars,
		});
		if (message.role === "assistant") assistantAdded = true;
		else {
			hasUser = true;
			if (!isSkillFollowUp(clean)) break;
		}
	}
	if (!hasUser) return;
	return { purpose: "reference-resolution-only", messages: selected.reverse() };
}
