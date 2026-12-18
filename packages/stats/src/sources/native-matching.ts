import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment/native";
import { isTypeSafeCompatibleProvider } from "./records";

// OpenCode Zen is a concrete upstream, not a transport alias.
const NATIVE_PROXY_PROVIDERS: Readonly<Record<string, true>> = {
	bifrost: true,
	"team-gateway": true,
};

/**
 * Compare provider identities, never requested/answered model names. Native
 * model_usage records retain their transport provider while recording the
 * answered model, so known proxies also require the selected native protocol
 * to agree with the gateway's upstream provider family.
 */
export function nativeProvidersCompatible(
	answeredProvider: string,
	answeredApi: string,
	gatewayProvider: string | null,
): boolean {
	if (!isJudgmentApi(answeredApi) || !gatewayProvider) return false;
	const local = answeredProvider.trim().toLowerCase();
	const gateway = gatewayProvider.trim().toLowerCase();
	if (!local || !gateway) return false;
	if (local === gateway) return true;
	if (NATIVE_PROXY_PROVIDERS[local] === true) {
		switch (answeredApi) {
			case "typesafe":
				return (
					gateway === "opencode-zen" ||
					NATIVE_PROXY_PROVIDERS[gateway] === true ||
					isTypeSafeCompatibleProvider(gateway)
				);
			case "openrouter-decisions":
				return gateway === "openrouter";
			case "workers-ai-systemone":
				return gateway === "workers-ai" || gateway === "cloudflare";
			case "openai-decisions":
				return gateway === "openai";
		}
	}
	return (
		NATIVE_PROXY_PROVIDERS[gateway] === true &&
		answeredApi === "typesafe" &&
		(local === "opencode-zen" || isTypeSafeCompatibleProvider(local))
	);
}
