import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { transcribeThroughChat } from "./chat-transcribe";
import type { TranscriptionOptions } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

interface InlineDataPart {
	inlineData: { mimeType: string; data: string };
}

/**
 * Transcribe through a Gemini chat model on Cloud Code Assist
 * (`google-antigravity`/`google-gemini-cli` OAuth), which serves no transcribe
 * SKU: the audio rides as an inline-data part on the existing
 * `google-gemini-cli` transport, so auth, headers, project and endpoint
 * handling are that provider's. The stt row's `requestModelId` names the chat SKU.
 */
export function transcribeGeminiCli(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	return transcribeThroughChat<InlineDataPart>(model, request, options, {
		api: "google-gemini-cli",
		audioPart: (bytes, mimeType) => ({ inlineData: { mimeType, data: bytes.toBase64() } }),
		attach: (payload, part) => {
			const contents = cloudCodeAssistContents(payload);
			if (!contents?.[0]) return false;
			contents[0].parts.unshift(part);
			return true;
		},
	});
}

/** The `request.contents` of a built Cloud Code Assist envelope, or undefined for any other shape. */
export function cloudCodeAssistContents(payload: unknown): { parts: unknown[] }[] | undefined {
	if (!payload || typeof payload !== "object" || !("request" in payload)) return undefined;
	const inner = payload.request;
	if (!inner || typeof inner !== "object" || !("contents" in inner) || !Array.isArray(inner.contents)) {
		return undefined;
	}
	return inner.contents.every(
		(content: unknown) =>
			!!content && typeof content === "object" && "parts" in content && Array.isArray(content.parts),
	)
		? inner.contents
		: undefined;
}
