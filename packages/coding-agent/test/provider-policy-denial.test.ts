import { describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	isProviderPolicyDenial,
	PROVIDER_POLICY_CATEGORY,
	PROVIDER_REFUSAL_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import {
	errorStream,
	lastAssistant,
	MINI,
	type Reply,
	SONNET,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const POLICY_TEXT =
	"Codex error event: Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.";
const CYBER_TEXT =
	"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";
const POLICY_STOP = { type: "refusal", category: PROVIDER_POLICY_CATEGORY } as const;

/** The failure the provider stream stamps on a prompt-policy denial Codex reported as a 502. */
function stampedDenial(model: Model<Api>, errorMessage = POLICY_TEXT): Reply {
	return errorStream(model, {
		errorMessage,
		errorStatus: 502,
		errorId: AIError.create(AIError.Flag.ContentBlocked),
		stopDetails: POLICY_STOP,
	});
}

describe("isProviderPolicyDenial", () => {
	const error = (fields: Partial<AssistantMessage>) =>
		({ stopReason: "error", ...fields }) as Pick<AssistantMessage, "stopReason" | "stopDetails" | "errorMessage">;

	it.each([
		{
			label: "the structured stamp",
			message: error({ stopDetails: POLICY_STOP, errorMessage: "redacted" }),
			denied: true,
		},
		{ label: "an unstamped Codex prompt flag", message: error({ errorMessage: POLICY_TEXT }), denied: true },
		{ label: "an unstamped Codex cyber content flag", message: error({ errorMessage: CYBER_TEXT }), denied: true },
		{
			label: "an unstamped Codex request block",
			message: error({ errorMessage: "Codex error event: Request blocked. (code=invalid_request_error)" }),
			denied: true,
		},
		{
			label: "a classifier refusal of another category",
			message: error({ stopDetails: { type: "refusal", category: "cyber" }, errorMessage: "Refusal (cyber): No." }),
			denied: false,
		},
		{ label: "a generic 502", message: error({ errorMessage: "502 Bad Gateway" }), denied: false },
		{
			label: "a bare 'blocked' word",
			message: error({ errorMessage: "upstream blocked the socket" }),
			denied: false,
		},
		{
			label: "model text quoting the envelope on a successful turn",
			message: { stopReason: "stop", errorMessage: POLICY_TEXT, stopDetails: POLICY_STOP } as const,
			denied: false,
		},
	])("$label → $denied", ({ message, denied }) => {
		expect(isProviderPolicyDenial(message)).toBe(denied);
	});
});

describe("provider prompt-policy denials in turn recovery", () => {
	const h = useRetryFallbackHarness();

	it.each([
		{ label: "a stamped denial", reply: (model: Model<Api>) => stampedDenial(model) },
		{ label: "a stamped cyber content denial", reply: (model: Model<Api>) => stampedDenial(model, CYBER_TEXT) },
		{
			label: "an unstamped Codex envelope at 502",
			reply: (model: Model<Api>) => errorStream(model, { errorMessage: POLICY_TEXT, errorStatus: 502 }),
		},
	])("ends on $label: no retry, credential rotation or model fallback", async ({ reply }) => {
		const run = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 3 },
			respond: (model, { attempt }) => (attempt === 0 ? reply(model) : { content: ["resent a denied prompt"] }),
		});
		await turn(run.session, "Do the flagged thing");

		expect(run.requested).toEqual([SONNET]);
		expect(run.events("auto_retry_start")).toEqual([]);
		expect(run.events("retry_fallback_applied")).toEqual([]);
		expect(run.session.isRetrying).toBe(false);
		const last = lastAssistant(run.session);
		expect(last?.stopReason).toBe("error");
		expect(last?.errorMessage).toContain("flagged");
		// Kept as the run's terminal error, not filed away as a classifier refusal record.
		const entries = run.sessionManager.getEntries();
		expect(entries.some(entry => entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE)).toBe(
			false,
		);
		expect(
			entries.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason === "error" &&
					entry.message.errorMessage?.includes("flagged") === true,
			),
		).toBe(true);
	});

	it("closes a retry saga a denial interrupts, with no quota reset to wait for", async () => {
		const run = h.fallback({
			settings: { "retry.maxRetries": 3, "retry.modelFallback": false },
			respond: (model, { attempt }) =>
				attempt === 0
					? { throw: "overloaded_error: provider returned error 503" }
					: attempt === 1
						? stampedDenial(model)
						: { content: ["resent a denied prompt"] },
		});
		await turn(run.session, "Do the flagged thing");

		expect(run.requested).toEqual([SONNET, SONNET]);
		const ends = run.events("auto_retry_end");
		expect(ends).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(ends[0]?.quotaResetAtMs).toBeUndefined();
		expect(lastAssistant(run.session)).toMatchObject({ stopReason: "error", stopDetails: POLICY_STOP });
	});

	it.each([
		{
			label: "a generic 502",
			reply: (model: Model<Api>) => errorStream(model, { errorMessage: "502 Bad Gateway", errorStatus: 502 }),
		},
		{
			label: "a classifier refusal of another category",
			reply: (): Reply => ({
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: "Refusal (cyber): Classifier declined this turn.",
			}),
		},
	])("still recovers from $label", async ({ reply }) => {
		const run = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 3 },
			respond: (model, { attempt }) =>
				attempt === 0 && model.provider === "anthropic" ? reply(model) : { content: ["recovered"] },
		});
		await turn(run.session, "Do the ordinary thing");

		expect(run.requested.length).toBeGreaterThan(1);
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});
});
