import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { transcribeThroughChat } from "./chat-transcribe";
import type { TranscriptionOptions } from "./openai-transcriptions";
import { inputAudioFormat } from "./openrouter-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

interface InputAudioPart {
	type: "input_audio";
	input_audio: { data: string; format: string };
}

/**
 * Transcribe through an OpenAI-compatible chat completions model that accepts
 * `input_audio` content parts (e.g. Kilo's free Nemotron Omni), for gateways
 * whose audio-capable chat models have no transcription endpoint. The stt row's
 * `requestModelId` names the chat model; the request goes out on `openai-completions`.
 */
export function transcribeOpenAIChat(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	return transcribeThroughChat<InputAudioPart>(model, request, options, {
		api: "openai-completions",
		audioPart: (bytes, mimeType, label) => {
			const format = inputAudioFormat(mimeType);
			if (!format) throw new AIError.ValidationError(`${label} does not accept ${mimeType} audio`);
			return { type: "input_audio", input_audio: { data: bytes.toBase64(), format } };
		},
		attach: (payload, part) => {
			const message = lastUserMessage(payload);
			if (!message) return false;
			const content = message.content;
			if (typeof content === "string") message.content = [part, { type: "text", text: content }];
			else if (Array.isArray(content)) content.unshift(part);
			else return false;
			return true;
		},
	});
}

function lastUserMessage(payload: unknown): { content: unknown } | undefined {
	if (!payload || typeof payload !== "object" || !("messages" in payload) || !Array.isArray(payload.messages)) {
		return undefined;
	}
	for (let index = payload.messages.length - 1; index >= 0; index--) {
		const message: unknown = payload.messages[index];
		if (
			message &&
			typeof message === "object" &&
			"role" in message &&
			message.role === "user" &&
			"content" in message
		) {
			return message;
		}
	}
	return undefined;
}
