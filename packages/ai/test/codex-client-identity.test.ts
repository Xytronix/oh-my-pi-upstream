/**
 * The Codex backend identifies its client by the `originator`/`User-Agent`
 * pair, and codex-rs sends a specific auth wire. These assertions pin the
 * shape captured from the shipped `codex` 0.153.2 binary:
 *
 * - `originator: codex_cli_rs` (`login/src/auth/default_client.rs`
 *   `DEFAULT_ORIGINATOR`)
 * - `User-Agent: codex_cli_rs/0.153.2 (Ubuntu 24.4.0; aarch64) ghostty/1.3.0`
 *   (`get_codex_user_agent`, terminal token from `terminal-detection`)
 * - token refresh: JSON body plus those two headers (`auth/manager.rs`
 *   `request_chatgpt_token_refresh` through `create_default_auth_client`)
 * - code exchange: form body, no client headers (`create_raw_auth_client`)
 */
import { describe, expect, it } from "bun:test";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	CODEX_CLIENT_BUILD_VERSION,
	CODEX_CLIENT_VERSION,
	codexUserAgent,
	OPENAI_HEADER_VALUES,
} from "@oh-my-pi/pi-catalog/wire/codex";
import { HOOKS } from "../src/registry/hooks";
import type { FetchImpl } from "../src/types";
import { listCodexResetCredits } from "../src/usage/openai-codex-reset";

function codexProvider(id: string) {
	const provider = authProviders().find(entry => entry.id === id);
	if (!provider) throw new Error(`missing auth provider ${id}`);
	return provider;
}

describe("Codex client identity", () => {
	it("names codex-rs as the originator", () => {
		expect(OPENAI_HEADER_VALUES.ORIGINATOR_CODEX).toBe("codex_cli_rs");
	});

	it("builds the codex-rs User-Agent from the full build version", () => {
		const userAgent = codexUserAgent();
		expect(userAgent).toMatch(
			new RegExp(
				`^codex_cli_rs/${CODEX_CLIENT_BUILD_VERSION.replaceAll(".", "\\.")} \\(.+ \\d+\\.\\d+\\.\\d+; \\S+\\) .+$`,
			),
		);
		// The arch token follows `uname -m`, not Node's `process.arch` spelling.
		if (process.platform === "linux" && process.arch === "arm64") {
			expect(userAgent).toContain("; aarch64)");
		}
	});

	it("keeps the query client version whole while the agent string carries the prerelease", () => {
		// codex-rs `client_version_to_whole()` drops the prerelease suffix for
		// `?client_version=`; `CARGO_PKG_VERSION` keeps it for the User-Agent.
		expect(CODEX_CLIENT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(CODEX_CLIENT_BUILD_VERSION.startsWith(CODEX_CLIENT_VERSION)).toBe(true);
	});

	it("sends the client identity on refresh, the codex-rs default-client path", async () => {
		const hook = await HOOKS.headers["openai-codex-client"]?.();
		expect(hook).toBeDefined();
		const headers = hook?.() ?? {};
		expect(headers.originator).toBe("codex_cli_rs");
		expect(headers["User-Agent"]).toBe(codexUserAgent());
	});

	for (const id of ["openai-codex", "openai-codex-device"]) {
		it(`refreshes ${id} with codex-rs' JSON body and client headers`, () => {
			const refresh = codexProvider(id).refresh;
			if (refresh?.kind !== "request") throw new Error(`${id} refresh is not a request rule`);
			expect(refresh.headersHook).toBe("openai-codex-client");
			expect(refresh.token.body).toBe("json");
			expect(refresh.token.standard).toBe(false);
			expect(refresh.token.params).toEqual({
				client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
				grant_type: "refresh_token",
				refresh_token: "{refresh_token}",
				refresh_reason: "{refresh_reason}",
			});
		});
	}

	it("exchanges the browser code with a raw form request that carries no client headers", () => {
		const login = codexProvider("openai-codex").login;
		if (login?.kind !== "oauth-code") throw new Error("openai-codex login is not an oauth-code rule");
		expect(login.token.body).toBe("form");
		expect(login.token.headers).toEqual({});
		expect(Object.keys(login.token.params)).toEqual([
			"grant_type",
			"code",
			"redirect_uri",
			"client_id",
			"code_verifier",
		]);
		expect(login.authorizeParams.originator).toBe("codex_cli_rs");
	});

	it("sends the client identity on the /wham reset-credits call", async () => {
		let captured: Headers | undefined;
		const fetchImpl = (async (_input: string | URL, init?: RequestInit) => {
			captured = new Headers(init?.headers);
			return new Response(JSON.stringify({ credits: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as FetchImpl;

		await listCodexResetCredits({ accessToken: "token", accountId: "acct", fetch: fetchImpl });
		expect(captured?.get("originator")).toBe("codex_cli_rs");
		expect(captured?.get("User-Agent")).toBe(codexUserAgent());
	});
});
