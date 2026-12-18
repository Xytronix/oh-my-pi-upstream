import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { completeSimple } from "../stream";
import type { Context } from "../types";
import { type TranscriptionOptions, TranscriptionApiError } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

/** System instruction that turns a chat model into a verbatim transcriber. */
export const CHAT_TRANSCRIBE_INSTRUCTION =
	"You are a speech-to-text engine. Transcribe the attached audio verbatim, in the language spoken. " +
	"Output only the transcript text: no quotes, labels, timestamps, translations, summaries, or commentary. " +
	"If the audio contains no speech, output nothing.";

/** How one chat wire carries the audio: the chat transport, the audio part, and where it goes in the payload. */
export interface ChatTranscribeWire<Part> {
	/** Chat API the stt row's `requestModelId` is called through. */
	api: Api;
	/** Build the wire's audio content part; throws a `ValidationError` for audio the wire cannot carry. */
	audioPart(bytes: Uint8Array, mimeType: string, label: string): Part;
	/** Put the part into the only user turn of the outgoing payload; false when the payload shape is unexpected. */
	attach(payload: unknown, part: Part): boolean;
}

/**
 * Transcribe with a chat model that takes audio input but has no transcription
 * endpoint: the audio rides in the user turn next to a verbatim-transcription
 * instruction over the wire's existing chat transport (auth, headers and
 * endpoint handling are that transport's). The stt row's `requestModelId` names
 * the chat model; quotes and fences the model adds around the transcript are stripped.
 */
export async function transcribeThroughChat<Part>(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
	wire: ChatTranscribeWire<Part>,
): Promise<TranscriptionResult> {
	const label = `${model.provider}/${model.id}`;
	if (request.timestampGranularities?.length) {
		throw new AIError.ValidationError(`${label} does not support timestamp granularities`);
	}
	if (!request.mimeType.startsWith("audio/")) {
		throw new AIError.ValidationError(`${label} needs an audio/* MIME type, got ${request.mimeType}`);
	}
	const bytes =
		request.audio instanceof Uint8Array ? request.audio : new Uint8Array(await request.audio.arrayBuffer());
	const audioPart = wire.audioPart(bytes, request.mimeType, label);

	// `reasoning: false` sends no thinking or effort parameters, so each model
	// thinks at its server default: Gemini tier SKUs (`gemini-3.8-flash-low`)
	// answer 400 to a MINIMAL suppression and `gemini-3-flash` to any explicit one (live, 2026-11-13).
	const chatModel = buildModel({
		id: model.requestModelId ?? model.id,
		name: model.name,
		api: wire.api,
		provider: model.provider,
		baseUrl: model.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: model.cost,
		contextWindow: null,
		maxTokens: null,
		...(model.headers && { headers: model.headers }),
	});
	const hints = [
		request.language && `The spoken language is most likely ${request.language}.`,
		request.prompt && `Context that may help with spelling: ${request.prompt}`,
	].filter(Boolean);
	const context: Context = {
		systemPrompt: [CHAT_TRANSCRIBE_INSTRUCTION],
		messages: [
			{
				role: "user",
				content: ["Transcribe this audio.", ...hints].join("\n"),
				timestamp: Date.now(),
			},
		],
	};

	const response = await completeSimple(chatModel, context, {
		apiKey: options.apiKey,
		signal: options.signal,
		sessionId: options.sessionId,
		inferenceSession: options.inferenceSession,
		temperature: request.temperature ?? 0,
		requestPurpose: options.requestPurpose ?? "transcription",
		...(options.fetch && { fetch: options.fetch }),
		// The chat context has no audio content block; the wire places the audio
		// in the only user turn of the built payload.
		onPayload: payload => {
			if (!wire.attach(payload, audioPart)) {
				throw new AIError.ProviderResponseError(`${label}: unexpected ${wire.api} request shape`, {
					provider: model.provider,
					kind: "envelope",
				});
			}
			return undefined;
		},
	});
	if (response.stopReason === "aborted") {
		throw options.signal?.reason instanceof Error
			? options.signal.reason
			: new AIError.AbortError(`${label} transcription aborted`);
	}
	if (response.stopReason === "error") {
		const message = `${label} transcription failed: ${response.errorMessage ?? "unknown error"}`;
		if (response.errorStatus !== undefined) throw new TranscriptionApiError(message, response.errorStatus);
		throw new AIError.ProviderResponseError(message, { provider: model.provider });
	}
	let text = "";
	for (const block of response.content) if (block.type === "text") text += block.text;
	return { text: unwrapTranscript(text), usage: response.usage };
}

const WRAPPERS: ReadonlyArray<readonly [string, string]> = [
	['"', '"'],
	["'", "'"],
	["\u201c", "\u201d"],
	["\u2018", "\u2019"],
	["\u00ab", "\u00bb"],
];

/** Strip a code fence and matching wrapper quotes a chat model may add around the transcript. */
export function unwrapTranscript(raw: string): string {
	let text = raw.trim();
	const fenced = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(text);
	if (fenced) text = fenced[1].trim();
	for (;;) {
		const pair = WRAPPERS.find(([open, close]) => text.length >= 2 && text.startsWith(open) && text.endsWith(close));
		if (!pair) return text;
		const inner = text.slice(pair[0].length, -pair[1].length);
		// `"a" and "b"` is quoted speech, not a wrapper.
		if (inner.includes(pair[0]) || inner.includes(pair[1])) return text;
		text = inner.trim();
	}
}
