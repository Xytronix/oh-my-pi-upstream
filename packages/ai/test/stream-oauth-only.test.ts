import { afterEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, seedApiKeyResolver } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";

const PROVIDER = "xai-grok-build";
const API = "oauth-only-admission-test" as Api;
const SOURCE = "stream-oauth-only-test";
const model = {
	id: "grok-4.5",
	name: "Grok 4.5",
	api: API,
	provider: PROVIDER,
	baseUrl: "https://cli-chat-proxy.grok.com/v1",
	contextWindow: 500_000,
	maxTokens: 500_000,
	// The stream loop guard reads the model's structured identity (c718766939).
	identity: classifyModel(PROVIDER, "grok-4.5"),
} as Model<Api>;
const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 1 }] };

function usage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assertMissingOAuthError(error: unknown): void {
	expect(error).toBeInstanceOf(AIError.MissingApiKeyError);
	expect((error as Error).message).toBe("No OAuth credential for provider: xai-grok-build. Run /login.");
	expect(AIError.is(AIError.classify(error), AIError.Flag.AuthFailed)).toBe(true);
}

function assertMissingOAuth(run: () => AssistantMessageEventStream): void {
	try {
		run();
		throw new Error("expected OAuth admission failure");
	} catch (error) {
		assertMissingOAuthError(error);
	}
}

async function assertMissingOAuthStreamResult(run: () => AssistantMessageEventStream): Promise<void> {
	const events = run();
	try {
		for await (const _event of events) {
			// drain
		}
		throw new Error("expected OAuth admission failure");
	} catch (error) {
		assertMissingOAuthError(error);
	}
	try {
		await events.result();
		throw new Error("expected OAuth admission failure");
	} catch (error) {
		assertMissingOAuthError(error);
	}
}

describe("OAuth-only stream admission", () => {
	afterEach(() => {
		unregisterCustomApis(SOURCE);
		vi.restoreAllMocks();
	});

	test("rejects static, arbitrary, cross-provider, and generic-seeded credentials before dispatch", async () => {
		let dispatches = 0;
		registerCustomApi(
			API,
			() => {
				dispatches += 1;
				return new AssistantMessageEventStream();
			},
			SOURCE,
		);
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		const buildResolver = storage.createOAuthApiKeyResolver(PROVIDER);

		assertMissingOAuth(() => stream(model, context, { apiKey: "static" }));
		assertMissingOAuth(() => streamSimple(model, context, { apiKey: "static" }));
		assertMissingOAuth(() => streamSimple(model, context, { apiKey: () => "arbitrary" }));
		assertMissingOAuth(() => streamSimple(model, context, { apiKey: seedApiKeyResolver("sentinel", buildResolver) }));
		const otherModel = { ...model, provider: "xai-oauth" };
		assertMissingOAuth(() => streamSimple(model, context, { apiKey: storage.keys.resolver(otherModel.provider) }));
		expect(dispatches).toBe(0);
		store.close();
	});

	test("fails a trusted empty resolver before dispatch", async () => {
		let dispatches = 0;
		registerCustomApi(
			API,
			() => {
				dispatches += 1;
				throw new Error("unexpected custom API dispatch");
			},
			SOURCE,
		);
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		const buildResolver = storage.createOAuthApiKeyResolver(PROVIDER);
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		await assertMissingOAuthStreamResult(() => streamSimple(model, context, { apiKey: buildResolver }));
		expect(dispatches).toBe(0);
		expect(fetchSpy).not.toHaveBeenCalled();
		store.close();
	});

	test("dispatches only with a provider-bound resolver", async () => {
		let dispatches = 0;
		registerCustomApi(
			API,
			(_model, _context, options) => {
				dispatches += 1;
				expect(options?.apiKey).toBe("oauth-access");
				const events = new AssistantMessageEventStream();
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: API,
					provider: PROVIDER,
					model: model.id,
					timestamp: 1,
					stopReason: "stop",
					usage: usage(),
				};
				queueMicrotask(() => {
					events.push({ type: "start", partial: message });
					events.push({ type: "done", reason: "stop", message });
				});
				return events;
			},
			SOURCE,
		);
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		await storage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "oauth-access", refresh: "oauth-refresh", expires: Date.now() + 60 * 60_000 },
		]);
		const events = streamSimple(model, context, { apiKey: storage.createOAuthApiKeyResolver(PROVIDER) });
		for await (const _event of events) {
			// drain
		}
		expect((await events.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(dispatches).toBe(1);
		store.close();
	});

	test("does not re-admit a resolved static key on the inner stream() dispatch", async () => {
		const responsesModel = {
			...model,
			api: "openai-responses" as Api,
		};
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		await storage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "oauth-access", refresh: "oauth-refresh", expires: Date.now() + 60 * 60_000 },
		]);
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () =>
					new Response("data: [DONE]\n\n", {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
				{ preconnect() {} },
			),
		);
		const events = streamSimple(responsesModel, context, {
			apiKey: storage.createOAuthApiKeyResolver(PROVIDER),
		});
		for await (const _event of events) {
			// drain
		}
		const result = await events.result();
		expect(result.errorMessage ?? "").not.toContain("No OAuth credential");
		expect(
			AIError.is(AIError.classify(result), AIError.Flag.AuthFailed) && result.errorMessage?.includes("Run /login"),
		).toBe(false);
		store.close();
	});
});
