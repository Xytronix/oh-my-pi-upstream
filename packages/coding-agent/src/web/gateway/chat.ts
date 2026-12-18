/**
 * Gateway chat transport: one OpenAI-shaped chat completion against the
 * user's configured gateway provider (`bifrost` unless
 * `BIFROST_RESEARCH_PROVIDER` names another).
 *
 * Opera and Raycast expose their offers as ordinary chat models behind the
 * gateway rather than MCP tools, so the `deep_research` chat engines and the
 * `opera` web_search provider share this path instead of the Starlark
 * transport in `./bifrost-mcp`.
 */

import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { $env } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import { withHardTimeout } from "../search/providers/utils";
import { GatewayError, nonEmpty } from "./bifrost-mcp";

const MAX_ERROR_CHARS = 2_000;

/** The gateway provider that carries the chat models in the user's config. */
export function gatewayChatProviderId(): string {
	return nonEmpty($env.BIFROST_RESEARCH_PROVIDER) ?? "bifrost";
}

/** Where and how to reach the configured gateway provider. */
export interface GatewayChatRoute {
	provider: string;
	baseUrl: string;
	apiKey: string;
	headers?: Record<string, string>;
}

/** Resolve the gateway provider from the model registry; `null` when it is not configured. */
export async function resolveGatewayChatRoute(registry: ModelRegistry | undefined): Promise<GatewayChatRoute | null> {
	if (!registry) return null;
	const provider = gatewayChatProviderId();
	const baseUrl = registry.getProviderBaseUrl(provider)?.replace(/\/+$/, "");
	const apiKey = await registry.getApiKeyForProvider(provider);
	if (!baseUrl || !apiKey) return null;
	return { provider, baseUrl, apiKey, headers: await registry.getProviderHeaders(provider) };
}

export interface GatewayChatMessage {
	role: "system" | "user";
	content: string;
}

export interface GatewayChatRequest {
	model: string;
	messages: readonly GatewayChatMessage[];
	extraBody?: Record<string, unknown>;
	signal?: AbortSignal;
	timeoutMs: number;
	fetch?: FetchImpl;
}

/** POST one chat completion; a non-2xx answer becomes a {@link GatewayError} carrying status and body. */
export async function postGatewayChat(route: GatewayChatRoute, request: GatewayChatRequest): Promise<unknown> {
	const doFetch = request.fetch ?? fetch;
	const response = await doFetch(`${route.baseUrl}/chat/completions`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${route.apiKey}`,
			...route.headers,
		},
		body: JSON.stringify({ model: request.model, messages: request.messages, ...request.extraBody }),
		signal: withHardTimeout(request.signal, request.timeoutMs),
	});
	if (!response.ok) {
		const body = (await response.text()).slice(0, MAX_ERROR_CHARS);
		throw new GatewayError(`${request.model} failed (${response.status}) ${body}`, response.status, body);
	}
	return response.json();
}
