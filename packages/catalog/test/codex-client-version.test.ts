import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchCodexModels } from "@oh-my-pi/pi-catalog/discovery/codex";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { openaiCodexModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { setClientVersionChannel } from "@oh-my-pi/pi-catalog/wire/client-version-lookup";
import {
	CODEX_CLIENT_VERSION,
	ensureCodexClientVersion,
	getCodexBuildVersion,
	getCodexClientVersion,
	resetCodexClientVersionForTest,
} from "@oh-my-pi/pi-catalog/wire/codex";

const DIST_TAGS_URL = "https://registry.npmjs.org/-/package/@openai/codex/dist-tags";
const savedVersion = process.env.PI_AI_CODEX_VERSION;

interface CapturedRequest {
	url: string;
	/** Build named by the codex-rs `User-Agent` (`codex_cli_rs/<build> …`); the fork sends no `version` header. */
	userAgentBuild: string | null;
}

function userAgentBuild(init: Parameters<typeof fetch>[1]): string | null {
	return /^codex_cli_rs\/(\S+)/.exec(new Headers(init?.headers).get("User-Agent") ?? "")?.[1] ?? null;
}

/** Serves npm dist-tags and a one-model Codex roster, recording every request. */
function codexFetch(latest: () => Response): { fetcher: FetchImpl; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetcher = Object.assign(
		async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = String(input);
			requests.push({ url, userAgentBuild: userAgentBuild(init) });
			if (url === DIST_TAGS_URL) return latest();
			return new Response(JSON.stringify({ models: [{ slug: "gpt-6.1-terra", visibility: "list" }] }));
		},
		{ preconnect: fetch.preconnect },
	);
	return { fetcher, requests };
}

/** A backend-only discovery transport: it serves the Codex roster and rejects any other host. */
function backendOnlyFetch(): { fetcher: FetchImpl; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetcher = Object.assign(
		async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = String(input);
			if (!url.startsWith("https://chatgpt.com/backend-api/")) throw new Error(`blocked: ${url}`);
			requests.push({ url, userAgentBuild: userAgentBuild(init) });
			return new Response(JSON.stringify({ models: [{ slug: "gpt-6.1-terra", visibility: "list" }] }));
		},
		{ preconnect: fetch.preconnect },
	);
	return { fetcher, requests };
}

/** Routes the global fetch (the registry lookup's transport) to `latest`, recording the URLs. */
function stubRegistry(latest: () => Response) {
	return spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(async () => latest(), { preconnect: fetch.preconnect }),
	);
}

const distTags = (latest: string) => () => new Response(JSON.stringify({ latest, alpha: `${latest}-alpha.1` }));

describe("Codex client version lookup", () => {
	beforeEach(() => {
		setClientVersionChannel("newest");
		delete process.env.PI_AI_CODEX_VERSION;
		resetCodexClientVersionForTest();
	});

	afterEach(() => {
		resetCodexClientVersionForTest();
		setClientVersionChannel("pinned");
		if (savedVersion === undefined) delete process.env.PI_AI_CODEX_VERSION;
		else process.env.PI_AI_CODEX_VERSION = savedVersion;
	});

	it("adopts the newest @openai/codex build, reporting its whole version as the client version", async () => {
		const { fetcher, requests } = codexFetch(distTags("0.999.1"));

		await ensureCodexClientVersion(fetcher);

		expect(requests.map(request => request.url)).toEqual([DIST_TAGS_URL]);
		expect(getCodexClientVersion()).toBe("0.999.1");
	});

	it("falls back to the pinned version when the registry fails", async () => {
		const { fetcher } = codexFetch(() => new Response("unavailable", { status: 503 }));

		await ensureCodexClientVersion(fetcher);

		expect(getCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
	});

	it("skips the lookup when PI_AI_CODEX_VERSION is set", async () => {
		process.env.PI_AI_CODEX_VERSION = "0.1.2";
		const { fetcher, requests } = codexFetch(distTags("0.999.1"));

		await ensureCodexClientVersion(fetcher);

		expect(requests).toHaveLength(0);
		expect(getCodexClientVersion()).toBe("0.1.2");
	});

	it("asks /models with the npm version, looked up through the global fetch, not the discovery transport", async () => {
		const registry = stubRegistry(distTags("0.999.1"));
		const { fetcher, requests } = backendOnlyFetch();

		try {
			const result = await fetchCodexModels({ accessToken: "test-token", fetchFn: fetcher });

			expect(registry.mock.calls.map(([input]) => String(input))).toEqual([DIST_TAGS_URL]);
			expect(result?.models.map(model => model.id)).toEqual(["gpt-6.1-terra"]);
			// The query carries the whole version and the User-Agent the build; the
			// release outranks the same version's alpha on the newest channel.
			expect(requests).toEqual([
				{
					url: "https://chatgpt.com/backend-api/codex/models?client_version=0.999.1",
					userAgentBuild: "0.999.1",
				},
			]);
		} finally {
			registry.mockRestore();
		}
	});

	it("follows only the `latest` tag on the stable channel", async () => {
		setClientVersionChannel("stable");
		const { fetcher } = codexFetch(distTags("0.999.1"));

		await ensureCodexClientVersion(fetcher);

		expect(getCodexClientVersion()).toBe("0.999.1");
		expect(getCodexBuildVersion()).toBe("0.999.1");
	});

	it("keeps an explicit discovery client version without consulting npm", async () => {
		const registry = stubRegistry(distTags("0.999.1"));
		const { fetcher, requests } = backendOnlyFetch();

		try {
			await fetchCodexModels({ accessToken: "test-token", clientVersion: "0.150.0", fetchFn: fetcher });

			expect(registry).not.toHaveBeenCalled();
			expect(requests.map(request => request.url)).toEqual([
				"https://chatgpt.com/backend-api/codex/models?client_version=0.150.0",
			]);
		} finally {
			registry.mockRestore();
		}
	});

	it("moves the model cache namespace with the resolved client version", async () => {
		// Official backend rows live under upstream's models-v2 namespace (no `/models` Web-roster fallback).
		expect(resolveModelCacheProviderId("openai-codex")).toBe(`openai-codex:models-v2:${CODEX_CLIENT_VERSION}`);
		const registry = stubRegistry(distTags("0.999.1"));
		const { fetcher } = backendOnlyFetch();

		try {
			await fetchCodexModels({ accessToken: "test-token", fetchFn: fetcher });
		} finally {
			registry.mockRestore();
		}

		// Fork behaviour: a release that moves the version gets its own roster cache.
		expect(resolveModelCacheProviderId("openai-codex")).toBe("openai-codex:models-v2:0.999.1");
		expect(openaiCodexModelManagerOptions().cacheProviderId).toBe("openai-codex:models-v2:0.999.1");
	});
});
