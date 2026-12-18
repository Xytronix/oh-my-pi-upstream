import type { FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { withGatewayRequestHeaders } from "../providers/inference-headers";
import type { StreamOptions } from "../types";

export type MediaGatewayContext = Pick<StreamOptions, "sessionId" | "inferenceSession" | "requestPurpose">;

export interface MediaGatewayResult {
	/** Bifrost log identity of the final gateway attempt, independent of provider result IDs. */
	gatewayRequestId?: string;
	/** Gateway attempts for this operation, including authentication and endpoint retries. */
	gatewayRequestIds?: string[];
}

export interface MediaGatewayRequest {
	fetch: FetchImpl;
	result<T extends object>(value: T): T & MediaGatewayResult;
}

/** Keep correlation local to one media operation, including concurrent calls using the same model. */
export function createMediaGatewayRequest(
	model: Model,
	options: MediaGatewayContext & { fetch?: FetchImpl },
	requestPurpose: string,
): MediaGatewayRequest {
	const fetchImpl = options.fetch ?? fetch;
	const gatewayRequestIds: string[] = [];
	return {
		fetch: (input, init) => {
			const attempt = withGatewayRequestHeaders(input, init, {
				provider: model.provider,
				gateway: model.gateway,
				baseUrl: model.baseUrl,
				sessionId: options.sessionId,
				inferenceSession: options.inferenceSession,
				requestPurpose: options.requestPurpose ?? requestPurpose,
			});
			if (attempt !== init) {
				const requestId = new Headers(attempt?.headers).get("x-request-id");
				if (requestId) gatewayRequestIds.push(requestId);
			}
			return fetchImpl(input, attempt);
		},
		result: value => {
			const metadata: MediaGatewayResult =
				gatewayRequestIds.length > 0
					? {
							gatewayRequestId: gatewayRequestIds[gatewayRequestIds.length - 1],
							gatewayRequestIds: [...gatewayRequestIds],
						}
					: {};
			return Object.assign(value, metadata);
		},
	};
}
