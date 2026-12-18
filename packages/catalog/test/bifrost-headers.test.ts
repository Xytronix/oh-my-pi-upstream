import { describe, expect, it } from "bun:test";
import { hostname } from "node:os";
import {
	applyGatewayHeaders,
	type GatewayHeaderOptions,
	isBifrostGateway,
	withGatewayRequestHeaders,
} from "../src/wire/bifrost";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BASE_URL = "https://gateway.example.test/omp/v1";
const TARGET = `${BASE_URL}/chat/completions`;
const options: GatewayHeaderOptions = {
	provider: "configured-office",
	gateway: "bifrost",
	baseUrl: BASE_URL,
	sessionId: "transport-session",
	inferenceSession: {
		id: "child-session",
		parentId: "parent-session",
		projectId: "project-1",
		agent: "Research",
	},
};

function gatewayHeaders(input: string | URL | Request, init?: RequestInit): Headers {
	return new Headers(withGatewayRequestHeaders(input, init, options)?.headers);
}

describe("Bifrost gateway header boundary", () => {
	it.each([
		{ provider: "bifrost" },
		{ provider: "office", providerType: "bifrost" },
		{ provider: "office", providerType: "openai", gateway: "bifrost" as const },
	])("recognizes configured gateway identity %#", route => {
		expect(isBifrostGateway(route)).toBe(true);
	});

	it.each([
		{ provider: "openai", baseUrl: "https://bifrost.example.test/v1" },
		{ provider: "bifrost-lookalike", providerType: "openai" },
	])("does not infer gateway identity from names or hostnames %#", route => {
		const init: RequestInit = { headers: { "x-provider-header": "unchanged" } };
		expect(isBifrostGateway(route)).toBe(false);
		expect(withGatewayRequestHeaders(TARGET, init, route)).toBe(init);
		const headers = { "x-provider-header": "unchanged" };
		applyGatewayHeaders(headers, route);
		expect(headers).toEqual({ "x-provider-header": "unchanged" });
	});

	it("separates child provenance from existing OpenCode affinity and fingerprints", () => {
		const initial = {
			"User-Agent": "configured-client/1.2",
			"x-opencode-client": "configured-client",
			"x-opencode-session-id": "child-session",
			"x-opencode-session": "parent-session",
			"x-session-affinity": "parent-session",
			"X-Request-ID": "pinned-id",
			"X-BF-SESSION-ID": "wrong-session",
			"X-BF-LH-PURPOSE": "wrong-purpose",
		};
		const init = { method: "POST", headers: initial, body: "{}" };
		const first = withGatewayRequestHeaders(TARGET, init, options);
		const second = withGatewayRequestHeaders(TARGET, init, options);
		const headers = new Headers(first?.headers);
		expect(headers.get("x-bf-session-id")).toBe("child-session");
		expect(headers.get("x-bf-lh-parent-session")).toBe("parent-session");
		expect(headers.get("x-bf-lh-project")).toBe("project-1");
		expect(headers.get("x-bf-lh-purpose")).toBe("subagent");
		expect(headers.get("x-bf-lh-agent")).toBe("Research");
		expect(headers.get("x-bf-lh-host")).toBe(hostname());
		expect(headers.get("x-bf-lh-omp-version")).toBeTruthy();
		for (const [name, value] of Object.entries(initial)) {
			if (name.toLowerCase().startsWith("x-bf-") || name.toLowerCase() === "x-request-id") continue;
			expect(headers.get(name)).toBe(value);
		}
		expect(headers.get("x-request-id")).toMatch(UUID);
		expect(new Headers(second?.headers).get("x-request-id")).toMatch(UUID);
		expect(new Headers(second?.headers).get("x-request-id")).not.toBe(headers.get("x-request-id"));
		expect(Object.keys(first?.headers ?? {}).filter(name => name.toLowerCase() === "x-request-id")).toEqual([
			"x-request-id",
		]);
		expect(first?.redirect).toBe("error");
		expect(first?.body).toBe("{}");
		expect(initial["X-Request-ID"]).toBe("pinned-id");
		expect(initial["X-BF-SESSION-ID"]).toBe("wrong-session");
	});

	it("uses explicit purpose before session purpose and defaults root calls to main", () => {
		const headers: Record<string, string> = {};
		applyGatewayHeaders(headers, { provider: "bifrost", sessionId: "root-session" });
		expect(headers["x-bf-session-id"]).toBe("root-session");
		expect(headers["x-bf-lh-purpose"]).toBe("main");
		applyGatewayHeaders(headers, {
			...options,
			inferenceSession: { ...options.inferenceSession!, purpose: "title" },
		});
		expect(headers["x-bf-lh-purpose"]).toBe("title");
		applyGatewayHeaders(headers, { ...options, requestPurpose: "compaction" });
		expect(headers["x-bf-lh-purpose"]).toBe("compaction");
	});

	it.each(["discovery", "usage"])("removes stale requester labels for sessionless %s calls", requestPurpose => {
		const headers: Record<string, string> = {};
		applyGatewayHeaders(headers, options);
		applyGatewayHeaders(headers, { provider: "bifrost", requestPurpose });
		expect(headers["x-bf-lh-purpose"]).toBe(requestPurpose);
		for (const name of ["x-bf-session-id", "x-bf-lh-parent-session", "x-bf-lh-project", "x-bf-lh-agent"]) {
			expect(headers[name]).toBeUndefined();
		}
	});

	it.each(["🛰️\u0000\r\n\t東京", "a".repeat(255) + "🛰️", "\ud800" + "🛰️\u0001".repeat(300)])(
		"bounds and ASCII-encodes untrusted correlation values %#",
		value => {
			const headers: Record<string, string> = {};
			applyGatewayHeaders(headers, {
				provider: "bifrost",
				requestPurpose: value,
				inferenceSession: { id: value, parentId: value, projectId: value, agent: value },
			});
			for (const name of [
				"x-bf-session-id",
				"x-bf-lh-parent-session",
				"x-bf-lh-project",
				"x-bf-lh-agent",
				"x-bf-lh-purpose",
				"x-bf-lh-host",
				"x-bf-lh-omp-version",
			]) {
				expect(headers[name]).toMatch(/^[\x20-\x7e]+$/);
				expect(headers[name].length).toBeLessThanOrEqual(256);
			}
			expect(() => new Headers(headers)).not.toThrow();
		},
	);

	it.each([
		TARGET,
		new URL(TARGET),
		new Request(TARGET, { method: "POST", headers: { "x-source": "request" }, body: "{}" }),
	])("handles every fetch input form without mutating its source headers %#", input => {
		const headers = gatewayHeaders(input);
		expect(headers.get("x-bf-session-id")).toBe("child-session");
		expect(headers.get("x-request-id")).toMatch(UUID);
		if (input instanceof Request) {
			expect(headers.get("x-source")).toBe("request");
			expect(input.headers.has("x-request-id")).toBe(false);
		}
	});

	it.each([
		{ source: { "x-source": "record" } },
		{ source: new Headers({ "x-source": "headers" }) },
		{ source: [["x-source", "tuples"]] as [string, string][] },
	])("retains supported caller header representations %#", ({ source }) => {
		const headers = gatewayHeaders(TARGET, { headers: source });
		expect(headers.get("x-source")).toBe(new Headers(source).get("x-source"));
		expect(headers.get("x-request-id")).toMatch(UUID);
		expect(new Headers(source).has("x-request-id")).toBe(false);
	});

	it.each([
		"https://direct.example.test/omp/v1/chat/completions",
		"http://gateway.example.test/omp/v1/chat/completions",
		"https://gateway.example.test:8443/omp/v1/chat/completions",
		"https://gateway.example.test/omp-other/v1/chat/completions",
		"https://gateway.example.test/direct/v1/chat/completions",
		"not an absolute URL",
	])("excludes a final target outside the configured gateway: %s", target => {
		const init: RequestInit = { method: "POST", headers: { "x-provider-header": "unchanged" } };
		expect(withGatewayRequestHeaders(target, init, options)).toBe(init);
		expect(new Headers(init.headers).has("x-request-id")).toBe(false);
		expect(new Headers(init.headers).has("x-bf-session-id")).toBe(false);
	});

	it.each([`${BASE_URL}/models`, "https://gateway.example.test/omp/api/providers/typesafe/v1/systemone"])(
		"accepts protocol endpoints inside the configured gateway root: %s",
		target => {
			expect(gatewayHeaders(target).get("x-request-id")).toMatch(UUID);
		},
	);
});
