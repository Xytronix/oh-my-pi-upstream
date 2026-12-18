import type { OAuthController, OAuthCredentials } from "./oauth/types";
import type { ProviderDefinition } from "./types";

export const qoderProvider = {
	id: "qoder",
	name: "Qoder",
	login: async (cb: OAuthController) => {
		// Lazy import: keep heavy OAuth flow modules out of the eager registry graph.
		const { loginQoder } = await import("./oauth/qoder");
		return loginQoder(cb);
	},
	refreshToken: async (credentials: OAuthCredentials) => {
		// Lazy import: keep heavy OAuth flow modules out of the eager registry graph.
		const { refreshQoderToken } = await import("./oauth/qoder");
		return refreshQoderToken(credentials.refresh);
	},
	getApiKey: credentials => credentials.access,
} as const satisfies ProviderDefinition;
