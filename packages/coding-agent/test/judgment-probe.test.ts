import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { formatNativeJudgeProbe, probeNativeJudgeRoute } from "@oh-my-pi/pi-coding-agent/judgment/probe";

const model = buildModel({
	id: "jev-test",
	name: "jev-test",
	api: "typesafe",
	provider: "fixture",
	baseUrl: "https://judge.example",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 1024,
});

function respond(response: () => Response): { fetch: FetchImpl; calls: string[] } {
	const calls: string[] = [];
	const fetch = (async (input: string | URL | Request) => {
		calls.push(String(input));
		return response();
	}) as FetchImpl;
	return { fetch, calls };
}

const answered = (served: string) =>
	Response.json({
		model: served,
		answers: { route_test: { type: "noul", noul: 0.97 } },
		usage: { input_tokens: 12, output_tokens: 1 },
	});

describe("probeNativeJudgeRoute", () => {
	test("a judgment from the requested model passes", async () => {
		const { fetch, calls } = respond(() => answered("jev-test"));
		const result = await probeNativeJudgeRoute(model, { apiKey: "key", fetch });
		expect(calls).toEqual(["https://judge.example/v1/systemone"]);
		expect(result).toMatchObject({ ok: true, expectedModel: "jev-test", servedModel: "jev-test" });
		expect(result.ok && result.usage.input).toBe(12);
		expect(formatNativeJudgeProbe("fixture/jev-test", result)).toMatch(
			/^Test of fixture\/jev-test passed in \d+ ms$/,
		);
	});

	test("an answer from a model the route's response check rejects fails as a model mismatch", async () => {
		const { fetch } = respond(() => answered("other-model"));
		const result = await probeNativeJudgeRoute(model, { apiKey: "key", fetch });
		expect(result).toMatchObject({ ok: false, failure: "model-mismatch", expectedModel: "jev-test" });
		expect(formatNativeJudgeProbe("fixture/jev-test", result)).toContain("did not answer as jev-test");
	});

	test("a different served model is reported, not failed", () => {
		const line = formatNativeJudgeProbe("fixture/jev-test", {
			ok: true,
			expectedModel: "jev-test",
			servedModel: "jev-2026-11",
			latencyMs: 42,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		expect(line).toBe("Test of fixture/jev-test passed in 42 ms · served by jev-2026-11 (requested jev-test)");
	});

	// Bifrost's governance refusals: the decision as the top-level `type`, its reason as `error.message`.
	const bifrost = (status: number, type: string, message: string) => () =>
		Response.json({ type, status_code: status, error: { message } }, { status });

	test.each([
		["a refused key", () => new Response("unauthorized", { status: 401 }), "credential", "API key was refused"],
		[
			"a model the key may not use (Bifrost's 403 body)",
			() =>
				Response.json(
					{
						type: "model_blocked",
						status_code: 403,
						error: { message: "Model 'perplexity/does-not-exist' is not allowed for virtual key 'OMP'" },
					},
					{ status: 403 },
				),
			"model-refused",
			"HTTP 403: the endpoint refused model jev-test: Model 'perplexity/does-not-exist' is not allowed",
		],
		[
			"a key the body names as refused",
			() =>
				Response.json(
					{ type: "virtual_key_required", error: { message: "virtual key is required." } },
					{ status: 401 },
				),
			"credential",
			"HTTP 401: the API key was refused: virtual key is required.",
		],
		[
			"a model refusal only the top-level type names",
			bifrost(
				403,
				"model_blocked",
				"Passthrough on provider 'fixture' requires a model: this access restricts models, and the request names none that can be checked",
			),
			"model-refused",
			"HTTP 403: the endpoint refused model jev-test: Passthrough on provider",
		],
		[
			"a 403 refusing the key itself",
			bifrost(403, "access_blocked", "virtual key has expired"),
			"credential",
			"HTTP 403: the API key was refused: virtual key has expired",
		],
		[
			"a 403 naming what the key may not reach, not the model",
			bifrost(403, "provider_blocked", "Provider 'fixture' is not allowed for virtual key 'vk-test'"),
			"forbidden",
			"the key may not use jev-test: Provider 'fixture' is not allowed for virtual key 'vk-test'",
		],
		[
			"a 403 refusing the provider for a key whose name says model",
			bifrost(403, "provider_blocked", "Provider 'openai' is not allowed for virtual key 'judge-models'"),
			"forbidden",
			"the key may not use jev-test: Provider 'openai' is not allowed for virtual key 'judge-models'",
		],
		[
			"a 403 refusing a project whose name says model",
			bifrost(
				403,
				"access_blocked",
				'project "ml-models" not found. It does not exist or does not admit this request.',
			),
			"forbidden",
			'the key may not use jev-test: project "ml-models" not found',
		],
		[
			"a 403 whose body names neither",
			() => new Response("forbidden", { status: 403 }),
			"forbidden",
			"HTTP 403: the API key was refused, or the key may not use jev-test",
		],
		[
			"an unknown root or model",
			() => new Response("not found", { status: 404 }),
			"not-found",
			"does not serve jev-test",
		],
		["a foreign envelope", () => Response.json({ choices: [] }), "protocol", "not a typesafe judgment response"],
	])("%s fails with its class", async (_name, response, failure, message) => {
		const { fetch, calls } = respond(response);
		const result = await probeNativeJudgeRoute(model, { apiKey: "key", fetch });
		expect(calls).toHaveLength(1);
		expect(result).toMatchObject({ ok: false, failure });
		expect(formatNativeJudgeProbe("fixture/jev-test", result)).toContain(message);
	});
});
