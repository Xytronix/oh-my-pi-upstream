/**
 * Judge-guided image retention under the provider image-count cap (`compaction.imageJudge`, off by default).
 *
 * Where {@link clampProviderContextImages} drops the oldest images, this asks the judge, once per image and user
 * request, whether the current task still needs each older image, and drops the least needed. Images of the current
 * turn (the newest user request onward) are never judged away, and images the user pasted get a protection bias.
 * Any failure or timeout drops oldest-first exactly as the clamp does.
 */
import type { Context, ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import questionTemplate from "../prompts/system/compaction-image-question.md" with { type: "text" };
import {
	type CompactionJudgeItem,
	type CompactionJudgeSource,
	isUserRequest,
	judgeItemNouls,
	messageText,
	recentTaskRequests,
} from "./compaction-judge";
import {
	clampProviderContextImages,
	dropEvictedProviderImages,
	dropProviderContextImages,
	type ImageBudgetSlot,
	providerImageOverflow,
} from "./provider-image-budget";

/** Experimental policy constants, not empirical calibration. */
export const IMAGE_RETENTION_POLICY = Object.freeze({
	/** Candidates judged, newest first; older ones are dropped first, as oldest-first would. */
	maxJudged: 32,
	/** Added to the probability of an image the user pasted. */
	userBias: 0.25,
	/** Probability of an image the judge cannot see: a provider file, blob or `file_id` reference. */
	unjudgeable: 0.5,
	/** Head of the text beside an image that the judge sees as its origin. */
	originChars: 600,
});

/** Where an image came from, as the judge sees it. */
function imageOrigin(message: Message): { source: string; tool?: string; text?: string } {
	const source =
		message.role === "toolResult"
			? "tool result"
			: message.role === "developer"
				? "harness"
				: isUserRequest(message)
					? "pasted by the user"
					: message.role === "user" && message.historyRewriteAt !== undefined
						? "compacted history"
						: "injected message";
	const text = messageText(message).trim().slice(0, IMAGE_RETENTION_POLICY.originChars);
	return {
		source,
		...(message.role === "toolResult" ? { tool: message.toolName } : {}),
		...(text ? { text } : {}),
	};
}

/** Applies the provider image-count cap, judge-guided while `source` is enabled. One per session. */
export class ImageRetention {
	readonly #source: CompactionJudgeSource;
	/** Probabilities keyed by task, origin and image: a tool loop judges each image once per user request. */
	readonly #scores = new LRUCache<string, number>({ max: 1024 });
	/** Task whose run failed: its later requests drop oldest-first without waiting on the judge again. */
	#failedTask: string | undefined;

	constructor(source: CompactionJudgeSource) {
		this.#source = source;
	}

	/**
	 * `evictionStepPercent` is `images.evictionStep`: drops come in steps so the cached prefix moves less often.
	 * Images `evicted` holds ({@link ImageEvictionMemory.for}) stay dropped and every new drop joins them.
	 */
	async clamp(
		context: Context,
		model: Model,
		signal?: AbortSignal,
		evictionStepPercent?: number,
		evicted?: Set<string>,
	): Promise<Context> {
		const oldestFirst = (): Context => clampProviderContextImages(context, model, evictionStepPercent, evicted);
		if (!this.#source.enabled()) return oldestFirst();
		// The judge ranks only what remembered evictions leave. The clamps map messages 1:1, so slot indices still
		// address `context.messages`, whose unclamped text keeps the judge's cache keys stable.
		const base = dropEvictedProviderImages(context, model, evicted);
		const overflow = providerImageOverflow(base, model, evictionStepPercent);
		if (!overflow) return base;
		const turnStart = context.messages.findLastIndex(isUserRequest);
		const candidates = overflow.slots.filter(slot => slot.messageIndex < turnStart);
		const keep = candidates.length - overflow.drops;
		const judged = candidates.slice(-IMAGE_RETENTION_POLICY.maxJudged);
		// Nothing to choose: oldest-first drops every candidate before any current-turn image, or keeps every judged one.
		if (keep <= 0 || keep >= judged.length) return oldestFirst();

		const task = recentTaskRequests(context.messages, context.messages.length);
		const taskKey = Bun.hash(JSON.stringify(task)).toString(36);
		if (taskKey === this.#failedTask) return oldestFirst();

		const scores = new Map<ImageBudgetSlot, number>();
		const pending = new Map<string, CompactionJudgeItem>();
		const slotKeys = new Map<ImageBudgetSlot, string>();
		for (const slot of judged) {
			if (!slot.image) {
				scores.set(slot, IMAGE_RETENTION_POLICY.unjudgeable);
				continue;
			}
			const origin = imageOrigin(context.messages[slot.messageIndex]);
			const key = `${taskKey}:${Bun.hash(JSON.stringify(origin)).toString(36)}:${Bun.hash(slot.image.data).toString(36)}`;
			const known = this.#scores.get(key);
			if (known !== undefined) {
				scores.set(slot, known);
				continue;
			}
			slotKeys.set(slot, key);
			if (!pending.has(key)) pending.set(key, { key, state: { task, image: origin }, image: slot.image });
		}
		if (pending.size > 0) {
			try {
				const answered = await judgeItemNouls([...pending.values()], {
					judge: this.#source.judge(),
					instructions: prompt.render(questionTemplate, {}).trim(),
					deadlineMs: this.#source.deadlineMs(),
					signal,
				});
				for (const [key, score] of answered) this.#scores.set(key, score);
				for (const [slot, key] of slotKeys) scores.set(slot, answered.get(key)!);
			} catch (error) {
				signal?.throwIfAborted();
				this.#failedTask = taskKey;
				logger.debug("Image retention judge unavailable; dropping the oldest images", {
					reason: error instanceof Error ? error.name : "unknown",
				});
				return oldestFirst();
			}
		}

		// Most needed first, the newer of equals first. `keep` < judged, so unjudged older candidates all go.
		const ranked = judged
			.map((slot, order) => {
				const pasted = isUserRequest(context.messages[slot.messageIndex]);
				return { slot, order, score: scores.get(slot)! + (pasted ? IMAGE_RETENTION_POLICY.userBias : 0) };
			})
			.sort((a, b) => b.score - a.score || b.order - a.order);
		const kept = new Set(ranked.slice(0, keep).map(entry => entry.slot));
		const drop = new Set<ImageContent | Message>();
		for (const slot of candidates) {
			if (!kept.has(slot)) drop.add(slot.target);
		}
		return dropProviderContextImages(base, model, drop, evicted);
	}
}
