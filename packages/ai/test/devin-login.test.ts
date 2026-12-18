import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthController } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { devinUsageProvider } from "@oh-my-pi/pi-ai/usage/devin";
import {
	DevinPlanInfoSchema,
	GetUserStatusRequestSchema,
	GetUserStatusResponseSchema,
	PlanInfoSchema,
	UserStatusSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

function tokenEndpoint(): { fetch: FetchImpl; requests: { url: string; init?: RequestInit }[] } {
	const requests: { url: string; init?: RequestInit }[] = [];
	return {
		requests,
		fetch: async (url, init) => {
			requests.push({ url: String(url), init });
			return new Response(JSON.stringify({ token: "devin-jwt" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		},
	};
}

describe("Devin CLI login", () => {
	test("exchanges callback code with CLI token JSON endpoint from an OS-picked loopback port", async () => {
		let authUrl = "";
		const endpoint = tokenEndpoint();
		const callbacks: OAuthController = {
			onAuth: info => {
				authUrl = info.url;
			},
			onManualCodeInput: async () => {
				const state = new URL(authUrl).searchParams.get("state");
				return `callback-code#${state}`;
			},
			fetch: endpoint.fetch,
		};

		const definition = getProviderDefinition("devin");
		const credentials = await definition?.login?.(callbacks);

		if (!credentials || typeof credentials === "string") throw new Error("expected structured credentials");
		expect(credentials.access).toBe("devin-jwt");
		// The identity read got no seat status back, so the login still completes, without identity.
		expect(credentials.orgId).toBeUndefined();
		const redirect = new URL(new URL(authUrl).searchParams.get("redirect_uri") ?? "");
		expect(redirect.hostname).toBe("127.0.0.1");
		expect(redirect.port).not.toBe("59653");
		// No fixed port exists for `auth-broker login --via` to forward.
		expect(definition?.callbackPort).toBeUndefined();
		// The token exchange is the first request; the identity read follows it.
		expect(endpoint.requests[0]?.url).toBe("https://api.devin.ai/auth/cli/token");
		const body = JSON.parse(String(endpoint.requests[0]?.init?.body)) as Record<string, unknown>;
		expect(body.code).toBe("callback-code");
		expect(typeof body.code_verifier).toBe("string");
	});

	test("manual login asks for a code without a redirect and exchanges it with the matching verifier", async () => {
		let authUrl: URL | undefined;
		const endpoint = tokenEndpoint();
		const definition = getProviderDefinition("devin-manual");
		const credentials = await definition?.login?.({
			onAuth: info => {
				authUrl = new URL(info.url);
			},
			onManualCodeInput: async () => "pasted-code",
			fetch: endpoint.fetch,
		});

		if (!credentials || typeof credentials === "string") throw new Error("expected structured credentials");
		expect(definition?.storeCredentialsAs).toBe("devin");
		expect(`${authUrl?.origin}${authUrl?.pathname}`).toBe("https://app.devin.ai/auth/cli/continue");
		expect(authUrl?.searchParams.has("redirect_uri")).toBe(false);
		expect(authUrl?.searchParams.get("prompt")).toBe("select_account");
		expect(authUrl?.searchParams.get("code_challenge_method")).toBe("S256");
		expect(authUrl?.searchParams.get("state")).toBeTruthy();
		const body = JSON.parse(String(endpoint.requests[0]?.init?.body)) as Record<string, string>;
		expect(body.code).toBe("pasted-code");
		expect(new Bun.CryptoHasher("sha256").update(body.code_verifier ?? "").digest("base64url")).toBe(
			authUrl?.searchParams.get("code_challenge") ?? "",
		);
		expect(credentials.access).toBe("devin-jwt");
	});

	test("two organizations of one user sign in as two accounts with their own usage", async () => {
		// One Devin user (same id and email) in two organizations; each token is scoped to one.
		const plans: Record<string, string> = { "org-team": "Pro", "org-personal": "Max" };
		let nextToken = "";
		const fetchImpl: FetchImpl = async (url, init) => {
			if (String(url) === "https://api.devin.ai/auth/cli/token") return Response.json({ token: nextToken });
			const apiKey = fromBinary(GetUserStatusRequestSchema, init?.body as Uint8Array).metadata?.apiKey ?? "";
			const orgId = apiKey.slice(apiKey.indexOf("$") + 1);
			const response = create(GetUserStatusResponseSchema, {
				userStatus: create(UserStatusSchema, { email: "will@example.com", userId: "user-1" }),
				planInfo: create(PlanInfoSchema, {
					planName: plans[orgId],
					devinInfo: create(DevinPlanInfoSchema, { orgId }),
				}),
			});
			return new Response(toBinary(GetUserStatusResponseSchema, response));
		};
		const db = new Database(":memory:");
		const storage = new AuthStorage(new SqliteAuthCredentialStore(db), {
			usageProviderResolver: provider => (provider === "devin" ? devinUsageProvider : undefined),
			usageFetch: fetchImpl as typeof fetch,
		});
		try {
			await storage.credentials.reload();
			for (const token of Object.keys(plans)) {
				nextToken = token;
				let authUrl = "";
				await storage.oauth.login("devin", {
					onAuth: info => {
						authUrl = info.url;
					},
					onPrompt: async () => "",
					onManualCodeInput: async () => `callback-code#${new URL(authUrl).searchParams.get("state")}`,
					fetch: fetchImpl,
				});
			}

			const keys = db.query("SELECT identity_key FROM auth_credentials WHERE provider = 'devin' ORDER BY id").all();
			expect(keys).toEqual([
				{ identity_key: "email:will@example.com|org:org-team" },
				{ identity_key: "email:will@example.com|org:org-personal" },
			]);
			const reports = ((await storage.usage.reports()) ?? []).filter(report => report.provider === "devin");
			expect(reports.map(report => [report.metadata?.orgId, report.metadata?.planType]).sort()).toEqual([
				["org-personal", "Max"],
				["org-team", "Pro"],
			]);
		} finally {
			storage.close();
		}
	});
});
