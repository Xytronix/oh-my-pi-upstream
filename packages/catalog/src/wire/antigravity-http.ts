import type { FetchImpl } from "@oh-my-pi/pi-utils";

export type AntigravityRequestInit = RequestInit & { client?: "api" | "updater" };

let testFetch: FetchImpl | undefined;

export function setAntigravityFetchForTesting(fetch: FetchImpl | undefined): FetchImpl | undefined {
	const previous = testFetch;
	testFetch = fetch;
	return previous;
}

export function antigravityFetch(input: string | Request | URL, init?: AntigravityRequestInit): Promise<Response> {
	return (testFetch ?? globalThis.fetch)(input, init);
}
