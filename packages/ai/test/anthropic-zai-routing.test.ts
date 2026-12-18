import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function makeZaiModel(): Model<"anthropic-messages"> {
	return buildModel({
		id: "glm-5.3",
		name: "glm-5.3",
		api: "anthropic-messages",
		provider: "zai",
		baseUrl: "https://api.z.ai/api/anthropic",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 131_072,
	});
}

const CONTEXT: Context = {
	messages: [{ role: "user", content: "pong", timestamp: Date.now() }],
};

interface CapturedRequest {
	url?: string;
	authorization?: string | null;
	userAgent?: string | null;
	appVersion?: string | null;
}

async function captureRequest(apiKey: string): Promise<CapturedRequest> {
	const captured: CapturedRequest = {};
	const fetch: FetchImpl = async (input, init) => {
		captured.url = String(input);
		const headers = new Headers(init?.headers);
		captured.authorization = headers.get("authorization");
		captured.userAgent = headers.get("user-agent");
		captured.appVersion = headers.get("x-zcode-app-version");
		return new Response(JSON.stringify({ error: { message: "capture stop" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	};
	const stream = streamAnthropic(makeZaiModel(), CONTEXT, { apiKey, fetch });
	try {
		for await (const event of stream) void event;
	} catch {
		// capture stub always 400s; the request shape is what matters
	}
	return captured;
}

describe("zai anthropic routing", () => {
	it("routes JSON-wrapped ZCode credentials to the credential's apiEndpoint", async () => {
		const envelope = JSON.stringify({
			token: "zcode-jwt",
			apiEndpoint: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
		});
		const captured = await captureRequest(envelope);
		expect(captured.url).toBe("https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages");
		expect(captured.authorization).toBe("Bearer zcode-jwt");
		// The zcode-plan WAF captcha-walls requests without the ZCode client identity.
		expect(captured.userAgent).toBe("ZCode/3.7.7");
		expect(captured.appVersion).toBe("3.7.7");
	});

	it("keeps raw zai keys on the catalog baseUrl", async () => {
		const captured = await captureRequest("minted-id.minted-secret");
		expect(captured.url).toBe("https://api.z.ai/api/anthropic/v1/messages");
		expect(captured.authorization).toBe("Bearer minted-id.minted-secret");
		// No ZCode fingerprint on the public host.
		expect(captured.appVersion).toBeNull();
	});
});

describe("zai OpenAI-compatible auth", () => {
	const model = {
		provider: "zai",
		id: "glm-5.3-flash",
		api: "openai-completions" as const,
		reasoning: true,
		baseUrl: "https://api.z.ai/api/coding/paas/v4",
	};

	it("unwraps a public structured credential without changing the model endpoint", () => {
		const setup = resolveOpenAIRequestSetup(model, {
			apiKey: JSON.stringify({
				token: "minted-id.minted-secret",
				apiEndpoint: "https://api.z.ai/api/anthropic",
			}),
			messages: [],
		});

		expect(setup.baseUrl).toBe(model.baseUrl);
		expect(setup.headers.Authorization).toBe("Bearer minted-id.minted-secret");
	});

	it("rejects a ZCode JWT on the unsupported OpenAI-compatible route", () => {
		expect(() =>
			resolveOpenAIRequestSetup(model, {
				apiKey: JSON.stringify({
					token: "zcode-jwt",
					apiEndpoint: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
				}),
				messages: [],
			}),
		).toThrow("ZCode Coding Plan credentials require a Z.AI Anthropic-route model");
	});
});
