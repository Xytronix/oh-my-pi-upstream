import * as AIError from "../error";
import { getEnvApiKey } from "../env-api-key";
import type { Context, Model, StreamFunction } from "../types";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { resolveCacheAffinitySessionId } from "../utils";
import { applyInferenceHeaders, setHeader, setHeaderIfAbsent } from "./inference-headers";
import {
	buildGoogleGenerateContentParams,
	type GoogleGenAIRequestPlan,
	type GoogleSharedStreamOptions,
	streamGoogleGenAI,
} from "./google-shared";

export type GoogleOptions = GoogleSharedStreamOptions;

const DEFAULT_GENERATIVE_LANGUAGE_BASE = "https://generativelanguage.googleapis.com/v1beta";

export const streamGoogle: StreamFunction<"google-generative-ai"> = (
	model: Model<"google-generative-ai">,
	context: Context,
	options?: GoogleOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider);
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(
			undefined,
			"Google Generative AI requires an API key (GEMINI_API_KEY or options.apiKey).",
		);
	}

	return streamGoogleGenAI({
		model,
		context,
		options,
		api: "google-generative-ai",
		prepare: (): GoogleGenAIRequestPlan => {
			const params = buildGoogleGenerateContentParams(model, context, options ?? {});
			// `model.baseUrl` already includes the API version segment when set (mirrors the
			// `apiVersion: ""` reset that the SDK relied on for custom base URLs).
			const base = model.baseUrl?.trim() || DEFAULT_GENERATIVE_LANGUAGE_BASE;
			const url = `${base}/models/${model.id}:streamGenerateContent?alt=sse`;
			const headers: Record<string, string> = { ...model.headers };
			setHeaderIfAbsent(headers, "x-goog-api-key", apiKey);
			if (options?.headers) {
				for (const name in options.headers) setHeader(headers, name, options.headers[name]);
			}
			applyInferenceHeaders(headers, {
				provider: model.provider,
				baseUrl: base,
				providerType: model.providerType,
				protocol: "google",
				sessionId: options?.sessionId,
				inferenceSession: options?.inferenceSession,
				affinitySessionId: resolveCacheAffinitySessionId(options),
			});
			return { params, url, headers, fetch: options?.fetch };
		},
	});
};
