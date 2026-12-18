import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { fetchOpenAICompatibleModels } from "../src/discovery/openai-compatible";
import type { FetchImpl } from "../src/types";
import { listFetch, restoreEnvAfterEach, withTempDir } from "./helpers/ucatalog2";

const discover = (fetch?: FetchImpl, timeoutMs?: number) =>
	fetchOpenAICompatibleModels({
		provider: "custom",
		api: "openai-completions",
		baseUrl: "https://gateway.example/v1",
		fetch,
		timeoutMs,
	});
const tlsOf = (init?: RequestInit) => (init as { tls?: { ca?: string | string[] } } | undefined)?.tls;

describe("OpenAI-compatible discovery", () => {
	it("emits null limits when unknown and arms an abort deadline without signal or timeoutMs", async () => {
		const { fetch, calls } = listFetch([{ id: "some-model", name: "Some Model" }]);
		expect(await discover(fetch)).toMatchObject([{ id: "some-model", contextWindow: null, maxTokens: null }]);
		expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
	});

	it("resolves to null instead of hanging when the endpoint never responds", async () => {
		const stallingFetch: FetchImpl = (_url, init) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
			return promise;
		};
		expect(await discover(stallingFetch, 50)).toBeNull();
	});
});

describe("gateway discovery correlation", () => {
	it.each([
		{ provider: "bifrost", expectedGateway: true },
		{ provider: "typed-alias", providerType: "bifrost", expectedGateway: true },
		{ provider: "flagged-alias", gateway: "bifrost" as const, expectedGateway: true },
		{ provider: "direct", expectedGateway: false },
	])("keeps $provider discovery route metadata scoped to the configured gateway", async route => {
		const calls: RequestInit[] = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			const models = await fetchOpenAICompatibleModels({
				...route,
				api: "openai-completions",
				baseUrl: "https://configured.test/team/bf/v1",
				fetch: async (_input, init) => {
					calls.push(init ?? {});
					return Response.json({ data: [{ id: "gateway-discovery-fixture" }] });
				},
			});
			expect(models?.[0]?.gateway).toBe(route.expectedGateway ? "bifrost" : undefined);
		}
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			const headers = new Headers(call.headers);
			expect(headers.get("x-bf-lh-purpose")).toBe(route.expectedGateway ? "discovery" : null);
			expect(headers.has("x-request-id")).toBe(route.expectedGateway);
			expect(headers.has("x-bf-session-id")).toBe(false);
			expect(headers.has("x-bf-lh-project")).toBe(false);
			expect(call.redirect).toBe(route.expectedGateway ? "error" : undefined);
		}
		if (route.expectedGateway) {
			expect(new Headers(calls[0].headers).get("x-request-id")).not.toBe(
				new Headers(calls[1].headers).get("x-request-id"),
			);
		}
	});
});

describe("discovery extra-CA fallback fetch", () => {
	const SAMPLE_PEM = "-----BEGIN CERTIFICATE-----\nMIIBkTCCATegAwIBAgIUF/sample=\n-----END CERTIFICATE-----\n";
	const originalFetch = globalThis.fetch;
	restoreEnvAfterEach("NODE_EXTRA_CA_CERTS");
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("carries the NODE_EXTRA_CA_CERTS bundle on the global fallback, never on an injected fetch", async () => {
		await withTempDir(async dir => {
			Bun.env.NODE_EXTRA_CA_CERTS = path.join(dir, "corp.pem");
			await Bun.write(Bun.env.NODE_EXTRA_CA_CERTS, SAMPLE_PEM);
			const global = listFetch([{ id: "some-model" }]);
			globalThis.fetch = global.fetch as typeof globalThis.fetch;
			expect(await discover()).toHaveLength(1);
			expect(tlsOf(global.calls[0]?.init)?.ca).toContain(SAMPLE_PEM);

			const injected = listFetch([{ id: "some-model" }]);
			expect(await discover(injected.fetch)).toHaveLength(1);
			expect(tlsOf(injected.calls[0]?.init)).toBeUndefined();
		});
	});
});
