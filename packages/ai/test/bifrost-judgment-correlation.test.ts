import { describe, expect, it } from "bun:test";
import { buildModel } from "../../catalog/src/build";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { createNativeJudge, NativeJudge, type NativeJudgeConnection } from "../src/judgment/native";
import type { JudgeOptions } from "../src/judgment/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BASE_URL = "https://native.example.test/omp";
const MODEL = "jev-1.13.0";
const request = {
	state: "A harmless fixture",
	questions: { yes: { type: "noul", instructions: "Is this a fixture?" } },
} as const;
const payload = {
	model: MODEL,
	answers: { yes: { type: "noul", noul: 0.9 } },
	usage: { input_tokens: 5, output_tokens: 1 },
} as const;
const session = { id: "child-session", parentId: "parent-session", projectId: "project-1", agent: "Research" };

for (const route of [
	{ provider: "bifrost", gateway: undefined },
	{ provider: "configured-native", gateway: "bifrost" as const },
	{ provider: "typesafe", gateway: undefined },
]) {
	describe(`native judge correlation: ${route.provider}`, () => {
		it.each(["judge", "ttsr", "auto-graph", "find"])(
			"labels %s without changing native wire headers",
			async purpose => {
				const calls: { url: string; headers: Headers; body: unknown }[] = [];
				const connection: NativeJudgeConnection = {
					apiKey: "selected-key",
					sessionId: "transport-session",
					inferenceSession: session,
					requestPurpose: purpose,
					fetch: async (url, init) => {
						calls.push({
							url: String(url),
							headers: new Headers(init?.headers),
							body: JSON.parse(String(init?.body)),
						});
						return Response.json(payload, { headers: { "x-request-id": "upstream-response-id" } });
					},
				};
				const judge = new NativeJudge({
					...connection,
					...route,
					api: "typesafe",
					baseUrl: BASE_URL,
					model: MODEL,
				});
				const result = await judge.judge(request);
				expect(calls).toHaveLength(1);
				expect(calls[0].url).toBe(`${BASE_URL}/v1/systemone`);
				expect(calls[0].body).toEqual({ ...request, model: MODEL });
				const headers = calls[0].headers;
				expect(headers.get("authorization")).toBe("Bearer selected-key");
				expect(headers.get("accept")).toBe("application/json");
				expect(headers.get("content-type")).toBe("application/json");
				expect(headers.get("user-agent")).toBe(CLIENT_IDENTITY);
				for (const name of [
					"x-opencode-client",
					"x-opencode-session-id",
					"x-opencode-session",
					"x-session-affinity",
				]) {
					expect(headers.has(name)).toBe(false);
				}
				expect(result.answers).toEqual(payload.answers);
				expect(result.model).toBe(MODEL);
				expect(result.requestedModel).toBe(MODEL);
				if (route.provider === "typesafe") {
					expect([...headers.keys()].filter(name => name.startsWith("x-bf-"))).toEqual([]);
					expect(headers.has("x-request-id")).toBe(false);
					expect(result.gatewayRequestId).toBeUndefined();
					expect(result.gatewayRequestIds).toBeUndefined();
				} else {
					expect(headers.get("x-bf-session-id")).toBe("child-session");
					expect(headers.get("x-bf-lh-parent-session")).toBe("parent-session");
					expect(headers.get("x-bf-lh-project")).toBe("project-1");
					expect(headers.get("x-bf-lh-agent")).toBe("Research");
					expect(headers.get("x-bf-lh-purpose")).toBe(purpose);
					expect(headers.get("x-bf-lh-host")).toBeTruthy();
					expect(headers.get("x-bf-lh-omp-version")).toBeTruthy();
					expect(headers.get("x-request-id")).toMatch(UUID);
					expect(result.gatewayRequestId).toBe(headers.get("x-request-id")!);
					expect(result.gatewayRequestIds).toEqual([headers.get("x-request-id")!]);
					expect(result.gatewayRequestId).not.toBe("upstream-response-id");
				}
			},
		);
	});
}

describe("native judge gateway request lifecycle", () => {
	it("propagates a configured catalog alias through createNativeJudge", async () => {
		let headers = new Headers();
		const model = buildModel({
			id: "decision-alias",
			requestModelId: MODEL,
			name: "Configured native judge",
			api: "typesafe",
			provider: "office-native",
			providerType: "typesafe",
			gateway: "bifrost",
			baseUrl: BASE_URL,
			kind: "judge",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_384,
			maxTokens: 128,
		});
		const judge = createNativeJudge(model, {
			apiKey: "gateway-key",
			sessionId: "root-session",
			requestPurpose: "judge",
			fetch: async (_url, init) => {
				headers = new Headers(init?.headers);
				return Response.json(payload);
			},
		});
		const result = await judge.judge(request);
		expect(judge.label).toBe(`office-native/${MODEL}`);
		expect(result.provider).toBe("office-native");
		expect(result.requestedModel).toBe(MODEL);
		expect(headers.get("x-bf-session-id")).toBe("root-session");
		expect(headers.get("x-bf-lh-purpose")).toBe("judge");
		expect(result.gatewayRequestId).toBe(headers.get("x-request-id")!);
		expect(result.gatewayRequestIds).toEqual([headers.get("x-request-id")!]);
	});

	it("honors per-call lineage and purpose without changing constructor defaults", async () => {
		const calls: Headers[] = [];
		const judge = new NativeJudge({
			apiKey: "gateway-key",
			provider: "bifrost",
			baseUrl: BASE_URL,
			model: MODEL,
			sessionId: "constructor-session",
			fetch: async (_url, init) => {
				calls.push(new Headers(init?.headers));
				return Response.json(payload);
			},
		});
		const options: JudgeOptions = { sessionId: "call-transport", inferenceSession: session, requestPurpose: "ttsr" };
		await judge.judge(request, options);
		await judge.judge(request);
		expect(calls[0].get("x-bf-session-id")).toBe("child-session");
		expect(calls[0].get("x-bf-lh-parent-session")).toBe("parent-session");
		expect(calls[0].get("x-bf-lh-purpose")).toBe("ttsr");
		expect(calls[1].get("x-bf-session-id")).toBe("constructor-session");
		expect(calls[1].get("x-bf-lh-parent-session")).toBeNull();
		expect(calls[1].get("x-bf-lh-purpose")).toBe("judge");
	});

	it.each([503, 401])("mints fresh IDs across a %i retry and journals the producing attempt", async status => {
		const calls: Headers[] = [];
		const attemptedIds: string[] = [];
		const judge = new NativeJudge({
			apiKey: context => (context.error === undefined ? "initial-key" : "rotated-key"),
			provider: "bifrost",
			baseUrl: BASE_URL,
			model: MODEL,
			sessionId: "retry-session",
			requestPurpose: "judge",
			headers: { "X-Request-ID": "must-not-be-reused" },
			maxAttempts: 2,
			fetch: async (_url, init) => {
				calls.push(new Headers(init?.headers));
				expect(attemptedIds.at(-1)).toBe(calls.at(-1)!.get("x-request-id")!);
				return calls.length === 1
					? new Response(null, { status, headers: { "retry-after-ms": "0" } })
					: Response.json(payload, { headers: { "x-request-id": "provider-log-id" } });
			},
		});
		const result = await judge.judge(request, { onGatewayRequestId: id => attemptedIds.push(id) });
		expect(calls).toHaveLength(2);
		const ids = calls.map(headers => headers.get("x-request-id")!);
		expect(attemptedIds).toEqual(ids);
		for (const id of ids) expect(id).toMatch(UUID);
		expect(new Set(ids).size).toBe(2);
		expect(result.gatewayRequestId).toBe(ids[1]);
		expect(result.gatewayRequestIds).toEqual(ids);
		expect(result.model).toBe(MODEL);
		expect(calls.map(headers => headers.get("authorization"))).toEqual([
			"Bearer initial-key",
			status === 401 ? "Bearer rotated-key" : "Bearer initial-key",
		]);
		for (const headers of calls) {
			expect(headers.get("x-bf-session-id")).toBe("retry-session");
			expect(headers.get("x-bf-lh-purpose")).toBe("judge");
		}
	});

	it("labels listModels as discovery without inheriting session lineage", async () => {
		const calls: { method: string | undefined; headers: Headers }[] = [];
		const judge = new NativeJudge({
			apiKey: "gateway-key",
			provider: "bifrost",
			baseUrl: BASE_URL,
			model: MODEL,
			sessionId: "transport-session",
			inferenceSession: session,
			requestPurpose: "ttsr",
			fetch: async (url, init) => {
				calls.push({ method: init?.method, headers: new Headers(init?.headers) });
				if (init?.method === "GET") {
					expect(String(url)).toBe(`${BASE_URL}/v1/models`);
					return Response.json({ models: [{ name: MODEL, description: "Fixture" }] });
				}
				return Response.json(payload);
			},
		});
		expect(await judge.listModels()).toEqual([{ name: MODEL, description: "Fixture" }]);
		const result = await judge.judge(request);
		expect(calls.map(call => call.method)).toEqual(["GET", "POST"]);
		const discovery = calls[0].headers;
		expect(discovery.get("x-bf-lh-purpose")).toBe("discovery");
		for (const name of ["x-bf-session-id", "x-bf-lh-parent-session", "x-bf-lh-project", "x-bf-lh-agent"]) {
			expect(discovery.has(name)).toBe(false);
		}
		expect(discovery.get("x-request-id")).toMatch(UUID);
		expect(calls[1].headers.get("x-bf-session-id")).toBe("child-session");
		expect(calls[1].headers.get("x-bf-lh-purpose")).toBe("ttsr");
		expect(result.gatewayRequestId).toBe(calls[1].headers.get("x-request-id")!);
		expect(result.gatewayRequestIds).toEqual([result.gatewayRequestId!]);
		expect(result.gatewayRequestId).not.toBe(discovery.get("x-request-id")!);
	});

	it("reports the gateway attempt before a transport rejection", async () => {
		const attemptedIds: string[] = [];
		let sentId: string | null = null;
		const judge = new NativeJudge({
			apiKey: "gateway-key",
			provider: "bifrost",
			baseUrl: BASE_URL,
			model: MODEL,
			sessionId: "rejected-session",
			maxAttempts: 1,
			fetch: async (_url, init) => {
				sentId = new Headers(init?.headers).get("x-request-id");
				expect(attemptedIds).toEqual([sentId!]);
				throw new Error("fixture transport rejection");
			},
		});
		await expect(judge.judge(request, { onGatewayRequestId: id => attemptedIds.push(id) })).rejects.toThrow(
			"fixture transport rejection",
		);
		expect(attemptedIds).toHaveLength(1);
		expect(attemptedIds[0]).toMatch(UUID);
		expect(attemptedIds[0]).toBe(sentId!);
	});

	it("keeps the direct native default header contract unchanged", async () => {
		let headers = new Headers();
		const attemptedIds: string[] = [];
		const judge = new NativeJudge({
			apiKey: "direct-key",
			model: MODEL,
			fetch: async (_url, init) => {
				headers = new Headers(init?.headers);
				return Response.json(payload);
			},
		});
		const result = await judge.judge(request, { onGatewayRequestId: id => attemptedIds.push(id) });
		expect(Object.fromEntries(headers)).toEqual({
			accept: "application/json",
			authorization: "Bearer direct-key",
			"content-type": "application/json",
			"user-agent": CLIENT_IDENTITY,
		});
		expect(result.gatewayRequestId).toBeUndefined();
		expect(result.gatewayRequestIds).toBeUndefined();
		expect(attemptedIds).toEqual([]);
	});
});
