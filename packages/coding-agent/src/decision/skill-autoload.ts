import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { buildSkillPromptMessage, type Skill, type SkillRediscoverySource } from "../extensibility/skills";
import { skillDependencyClosure } from "./skill-projection";

import { OPTIONAL_PREFLIGHT_BYTES } from "./preflight-context";
const MAX_AUTOLOAD_SKILLS = 32;
const AUTOLOAD_DEADLINE_MS = 1000;

export async function prepareSelectedSkillMessages(
	skills: readonly Skill[],
	names: readonly string[],
	messages: readonly AgentMessage[],
	isCurrent: () => boolean,
	signal?: AbortSignal,
	source?: SkillRediscoverySource,
): Promise<AgentMessage[]> {
	if (!names.length || signal?.aborted || !isCurrent()) return [];
	const closure = skillDependencyClosure(skills, names);
	if (closure.diagnostics.length || closure.skills.length > MAX_AUTOLOAD_SKILLS) return [];
	const loaded = new Set(
		messages.flatMap(message =>
			message.role === "custom" && message.customType === "skill-prompt" && isRecord(message.details)
				? [message.details.name]
				: [],
		),
	);
	const pending = closure.skills.filter(skill => !loaded.has(skill.name));
	if (!pending.length) return [];
	const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(AUTOLOAD_DEADLINE_MS)]);
	const cancelled = Promise.withResolvers<AgentMessage[]>();
	const onAbort = () => cancelled.resolve([]);
	deadline.addEventListener("abort", onAbort, { once: true });
	const current = () => !deadline.aborted && isCurrent();
	const skillRediscoveryHost = source?.skillRediscoveryHost?.bind(source);
	const load = async (): Promise<AgentMessage[]> => {
		const prepared: AgentMessage[] = [];
		let remaining = OPTIONAL_PREFLIGHT_BYTES;
		for (const skill of pending) {
			if (!current()) return [];
			const built = await buildSkillPromptMessage(skill, { args: "" }, "autoload", {
				maxBytes: remaining,
				skillRediscoveryHost,
			});
			if (!current()) return [];
			remaining -= Buffer.byteLength(built.message);
			if (remaining < 0) return [];
			prepared.push({
				role: "custom",
				customType: "skill-prompt",
				content: built.message,
				details: built.details,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
		}
		return prepared;
	};
	try {
		return await Promise.race([
			load().catch(error => {
				logger.warn("Automatic skill loading fell back to discovery", { error: String(error) });
				return [];
			}),
			cancelled.promise,
		]);
	} finally {
		deadline.removeEventListener("abort", onAbort);
	}
}
