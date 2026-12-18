import type { OAuthController, OAuthCredentials } from "./oauth/types";
import type { ProviderDefinition } from "./types";

export { XAI_GROK_BUILD_CALLBACK_PORT } from "./oauth/xai-grok-build";

/**
 * Fork-only provider definition kept for direct imports/tests. The live
 * registry entry is projected from `auth/xai-grok-build.kdl` via custom hooks.
 */
export const xaiGrokBuildProvider = {
	id: "xai-grok-build",
	name: "xAI Grok Build",
	oauthOnly: true,
	// Headless-friendly: race the loopback callback against a pasted redirect
	// URL / code (the omp host often has no browser that can reach 127.0.0.1).
	pasteCodeFlow: true,
	login: async (callbacks: OAuthController) => {
		// Lazy import: keep heavy OAuth flow modules out of the eager registry graph.
		const { loginXAIGrokBuild, XAI_GROK_BUILD_CALLBACK_PORT } = await import("./oauth/xai-grok-build");
		return loginXAIGrokBuild(callbacks, XAI_GROK_BUILD_CALLBACK_PORT);
	},
	refreshToken: async (credentials: OAuthCredentials, signal?: AbortSignal) => {
		// Lazy import: keep heavy OAuth flow modules out of the eager registry graph.
		const { refreshXAIGrokBuildToken } = await import("./oauth/xai-grok-build");
		return refreshXAIGrokBuildToken(credentials.refresh, undefined, signal);
	},
	callbackPort: 8086,
} as const satisfies ProviderDefinition;
