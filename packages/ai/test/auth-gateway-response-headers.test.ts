import { describe, expect, it } from "bun:test";
import { resolveGatewayInferenceContext } from "@oh-my-pi/pi-ai/auth-gateway/http";
import { startMockGateway } from "./helpers/tai7";

const chat = (extra: object = {}) => ({
	model: "mock/header-model",
	messages: [{ role: "user", content: "hi" }],
	...extra,
});
const boot = () => startMockGateway({ provider: "openrouter", id: "mock/header-model" });

describe("auth-gateway diagnostic response headers", () => {
	it("non-streaming responses carry cost, model id, request id, and duration", async () => {
		await using gw = await boot();
		gw.mock.push({
			content: ["hello"],
			usage: { input: 10, output: 5, totalTokens: 15, cost: { input: 0.001, output: 0.0002, total: 0.0012 } },
		});
		const res = await gw.post("/v1/chat/completions", chat({ stream: false }));
		expect(res.status).toBe(200);
		expect(res.headers.get("x-litellm-response-cost")).toBe("0.0012");
		expect(res.headers.get("x-litellm-model-id")).toBe("mock/header-model");
		const duration = res.headers.get("x-litellm-response-duration-ms");
		expect(Number(duration)).toBeGreaterThanOrEqual(0);
		expect(res.headers.get("openai-processing-ms")).toBe(duration);
		const requestId = res.headers.get("x-request-id");
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
		expect(res.headers.get("request-id")).toBe(requestId);
		expect(res.headers.get("x-omp-gateway-request-id")).toBe(requestId);
	});

	it("streaming responses carry the model and request ids but no cost (unknown at header time)", async () => {
		await using gw = await boot();
		gw.mock.push({ content: ["hello"] });
		const res = await gw.post("/v1/chat/completions", chat({ stream: true }));
		expect(res.status).toBe(200);
		expect(res.headers.get("x-litellm-model-id")).toBe("mock/header-model");
		const requestId = res.headers.get("x-omp-gateway-request-id");
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
		expect(res.headers.get("x-request-id")).toBe(requestId);
		expect(res.headers.get("x-litellm-response-cost")).toBeNull();
		await res.text();
	});

	it("marks client-declared tools for execution outside the gateway", async () => {
		await using gw = await boot();
		gw.mock.push({ content: ["ok"] });
		const tools = [{ type: "function", function: { name: "send_message", parameters: { type: "object" } } }];
		expect((await gw.post("/v1/chat/completions", chat({ tools, stream: false }))).status).toBe(200);
		expect(gw.mock.calls[0]?.options?.clientExecutesTools).toBe(true);
	});
});

describe("auth-gateway requester provenance", () => {
	it("prefers explicit Bifrost requester metadata over OpenCode metadata", () => {
		const headers = new Headers({
			"x-bf-session-id": "child",
			"x-bf-lh-parent-session": "parent",
			"x-bf-lh-project": "project",
			"x-bf-lh-agent": "ImageWorker",
			"x-bf-lh-purpose": "embedding",
			"x-opencode-session-id": "other-child",
			"x-opencode-parent-session-id": "other-parent",
			"x-opencode-project": "other-project",
			"x-session-affinity": "shared-cache",
			"X-Session-Id": "shared-cache",
		});

		expect(resolveGatewayInferenceContext(headers)).toEqual({
			sessionId: "child",
			inferenceSession: { id: "child", parentId: "parent", projectId: "project", agent: "ImageWorker" },
			requestPurpose: "embedding",
		});
		expect(headers.get("x-session-affinity")).toBe("shared-cache");
		expect(headers.get("X-Session-Id")).toBe("shared-cache");
	});

	it("forwards the actual OpenCode child and project with an explicit parent fallback", () => {
		expect(
			resolveGatewayInferenceContext(
				new Headers({
					"x-bf-session-id": " ",
					"x-opencode-session-id": "child",
					"x-parent-session-id": "parent",
					"x-opencode-project": "project",
				}),
			),
		).toEqual({
			sessionId: "child",
			inferenceSession: { id: "child", parentId: "parent", projectId: "project", agent: undefined },
			requestPurpose: "main",
		});
	});

	it.each(["x-session-affinity", "X-Session-Id", "x-opencode-session", "x-prompt-cache-key", "session_id"])(
		"never fabricates a requester from affinity header %s",
		name => {
			const context = resolveGatewayInferenceContext(new Headers({ [name]: "parent-cache-key" }));
			expect(context.sessionId).toBeUndefined();
			expect(context.inferenceSession).toBeUndefined();
			expect(context.requestPurpose).toBe("main");
		},
	);
});
