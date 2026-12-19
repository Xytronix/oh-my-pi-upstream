import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { transcribeAnthropicVoiceStream } from "./anthropic-voice-stream";
import { transcribeOpenAIChat } from "./openai-chat-transcribe";
import { transcribeOpenAI, type TranscriptionOptions } from "./openai-transcriptions";
import { transcribeOpenRouter } from "./openrouter-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";
import { transcribeXai } from "./xai-stt";

export * from "./anthropic-voice-stream";
export * from "./chat-transcribe";
export * from "./openai-chat-transcribe";
export * from "./openai-transcriptions";
export * from "./openrouter-transcriptions";
export * from "./types";
export * from "./xai-stt";

/** Catalog APIs {@link transcribeAudio} serves; dictation and the gateway gate on these. */
export const TRANSCRIPTION_APIS = [
	"openai-transcriptions",
	"xai-stt",
	"anthropic-voice-stream",
	"openrouter-transcriptions",
	"openai-chat-transcribe",
] as const;
export type TranscriptionApi = (typeof TRANSCRIPTION_APIS)[number];

/** Whether a catalog API transcribes audio through a cloud transport (local inference streams on-device). */
export function isTranscriptionApi(api: Api): api is TranscriptionApi {
	return TRANSCRIPTION_APIS.some(id => id === api);
}

/** Transcribes audio in place of the transport a transcription model's api selects (an extension provider's own). */
export type TranscriptionHandler = (
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
) => Promise<TranscriptionResult>;

/**
 * Dispatch an audio transcription through `handler`, else the transport selected by the catalog model.
 * A model without a transcription api is rejected either way.
 */
export function transcribeAudio(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
	handler?: TranscriptionHandler,
): Promise<TranscriptionResult> {
	switch (model.api) {
		case "openai-transcriptions":
			return (handler ?? transcribeOpenAI)(model, request, options);
		case "xai-stt":
			return (handler ?? transcribeXai)(model, request, options);
		case "anthropic-voice-stream":
			return (handler ?? transcribeAnthropicVoiceStream)(model, request, options);
		case "openrouter-transcriptions":
			return (handler ?? transcribeOpenRouter)(model, request, options);
		case "openai-chat-transcribe":
			return (handler ?? transcribeOpenAIChat)(model, request, options);
		default:
			throw new AIError.ConfigurationError(`Unsupported transcription API: ${model.api}`);
	}
}
