import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import {
	type AuthCredentialStore,
	AuthStorage,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";

import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const PROVIDER = "unit-oauth-restrict";

function account(suffix: string) {
	return oauthCredential(suffix, { accountId: `acc-${suffix}`, email: `${suffix}@example.com` });
}

describe("AuthStorage session account restrictions", () => {
	const fixture = diskAuthFixture();
	const exchanged: string[] = [];
	beforeEach(() => {
		exchanged.length = 0;
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (credential) exchanged.push(credential.access);
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});
	});
	afterEach(() => vi.restoreAllMocks());

	test("serves only allowed accounts, over inherited and explicit pins", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b"), account("c")]);
		const [accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		expect(fixture.auth.sessions.pin(PROVIDER, "parent", accountB.credentialId)).toBe(true);
		expect(fixture.auth.sessions.inherit("parent", "child")).toBe(1);

		fixture.auth.sessions.restrict(PROVIDER, "child", ["account:acc-c"]);

		expect(fixture.auth.oauth.identity(PROVIDER, "child")?.accountId).toBe("acc-c");
		expect(await fixture.auth.keys.get(PROVIDER, "child")).toBe("access-c");
		expect(fixture.auth.sessions.pin(PROVIDER, "child", accountA.credentialId)).toBe(false);
		expect(await fixture.auth.keys.get(PROVIDER, "child")).toBe("access-c");
		// Excluded accounts are never ranked, refreshed, or exchanged for the child.
		expect(exchanged).toEqual(["access-c", "access-c"]);
		// The parent keeps its own pin; restrictions are per session.
		expect(await fixture.auth.keys.get(PROVIDER, "parent")).toBe("access-b");
	});

	test("skips a runtime key and stored API keys, and fails closed past a config key", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), { type: "api_key", key: "stored-key" }]);
		fixture.auth.keys.setRuntime(PROVIDER, "runtime-key");

		fixture.auth.sessions.restrict(PROVIDER, "allowed", ["account:acc-a"]);
		const missing = fixture.auth.sessions.restrict(PROVIDER, "missing", ["account:acc-z"]);
		fixture.auth.sessions.restrict(PROVIDER, "empty", []);

		expect(await fixture.auth.keys.get(PROVIDER, "allowed")).toBe("access-a");
		// Metadata, usage attribution, and OAuth-access callers (web search) follow
		// the account the request uses, not the runtime key.
		expect(fixture.auth.oauth.identity(PROVIDER, "allowed")?.accountId).toBe("acc-a");
		expect((await fixture.auth.oauth.access(PROVIDER, "allowed"))?.accessToken).toBe("access-a");
		for (const sessionId of ["missing", "empty"]) {
			await expect(fixture.auth.keys.get(PROVIDER, sessionId)).rejects.toThrow(
				`No API key for provider: ${PROVIDER} (session ${sessionId} is restricted to its OAuth account pool`,
			);
		}
		expect(await fixture.auth.keys.get(PROVIDER, "unrestricted")).toBe("runtime-key");

		// The owner lifts a restriction when its session ends.
		fixture.auth.sessions.unrestrict(PROVIDER, "missing", missing);
		expect(await fixture.auth.keys.get(PROVIDER, "missing")).toBe("runtime-key");

		// A config key marks the provider's endpoint (often a proxy) as taking that
		// key: the pooled session fails rather than sending it an OAuth token.
		fixture.auth.keys.setConfig(PROVIDER, "config-key");
		await expect(fixture.auth.keys.get(PROVIDER, "allowed")).rejects.toThrow(
			"pooled OAuth tokens are never sent past it",
		);
		expect(await fixture.auth.oauth.access(PROVIDER, "allowed")).toBeUndefined();
		expect(fixture.auth.oauth.identity(PROVIDER, "allowed")).toBeUndefined();
		expect(await fixture.auth.keys.get(PROVIDER, "unrestricted")).toBe("runtime-key");
	});

	test("lifts a restriction only with the lease that installed it", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		fixture.auth.keys.setRuntime(PROVIDER, "runtime-key");
		const stale = fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-b"]);
		// A revived owner restricts the same session id again.
		const current = fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-b"]);

		fixture.auth.sessions.unrestrict(PROVIDER, "session", stale);
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-b");

		fixture.auth.sessions.unrestrict(PROVIDER, "session", current);
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("runtime-key");
	});

	test.each(["usage limit", "model capacity"] as const)(
		"rotates only among allowed accounts after %s",
		async reason => {
			await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b"), account("c")]);
			fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-a", "account:acc-b"]);

			const allowedKeys = ["access-a", "access-b"];
			const first = await fixture.auth.keys.get(PROVIDER, "session");
			expect(allowedKeys).toContain(first ?? "");
			const capacityOptions = {
				error: new Error("Connect error resource_exhausted: Error"),
				modelId: "pooled-model",
			};
			const firstRotation =
				reason === "usage limit"
					? await fixture.auth.limits.markReached(PROVIDER, "session", { retryAfterMs: 60_000 })
					: await fixture.auth.limits.rotate(PROVIDER, "session", capacityOptions);
			expect(firstRotation.switched).toBe(true);
			const second = await fixture.auth.keys.get(PROVIDER, "session");
			expect(allowedKeys).toContain(second ?? "");
			expect(second).not.toBe(first);

			// Account c is free, but outside the pool: no sibling is left to switch to,
			// and the last-resort pass retries a blocked allowed account instead.
			const secondRotation =
				reason === "usage limit"
					? await fixture.auth.limits.markReached(PROVIDER, "session", { retryAfterMs: 60_000 })
					: await fixture.auth.limits.rotate(PROVIDER, "session", capacityOptions);
			expect(secondRotation.switched).toBe(false);
			expect(allowedKeys).toContain((await fixture.auth.keys.get(PROVIDER, "session")) ?? "");
		},
	);

	test("permits only allowed accounts for a restricted session", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		const [accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		const lease = fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-a"]);

		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountA.credentialId)).toBe(true);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountB.credentialId)).toBe(false);
		expect(fixture.auth.sessions.permits(PROVIDER, "unrestricted", accountB.credentialId)).toBe(true);

		fixture.auth.sessions.unrestrict(PROVIDER, "session", lease);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountB.credentialId)).toBe(true);
	});

	test("keeps restrictions across a credential store replacement", async () => {
		fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-b"]);
		const replacement = await SqliteAuthCredentialStore.open(
			path.join(path.dirname(fixture.dbPath), "replacement.db"),
		);
		await fixture.auth.replaceStore(replacement);
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		const [accountA] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA) throw new Error("expected stored accounts");

		expect(fixture.auth.sessions.pin(PROVIDER, "session", accountA.credentialId)).toBe(false);
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-b");
	});
});

describe("OAuth session pool identity after refresh and resynchronization", () => {
	test.each([
		{ mode: "refresh", orgId: "org-a", sibling: false },
		{ mode: "refresh", orgId: "org-b", sibling: false },
		{ mode: "resync", orgId: "org-a", sibling: false },
		{ mode: "resync", orgId: "org-b", sibling: false },
		{ mode: "refresh", orgId: "org-b", sibling: true },
		{ mode: "resync", orgId: "org-b", sibling: true },
		{ mode: "request-refresh", orgId: "org-a", sibling: false },
		{ mode: "request-refresh", orgId: "org-b", sibling: false },
		{ mode: "request-refresh", orgId: "org-b", sibling: true },
	] as const)(
		"keeps $mode to $orgId within the pool (allowed sibling: $sibling)",
		async ({ mode, orgId, sibling }) => {
			const provider = "factory-droid";
			const store: AuthCredentialStore = await SqliteAuthCredentialStore.open(":memory:");
			const original: OAuthCredential = {
				type: "oauth",
				access: "original-token",
				refresh: "refresh-token",
				expires: mode === "refresh" ? Date.now() - 1_000 : Date.now() + 3_600_000,
				email: "user@example.test",
				orgId: "org-a",
				activeOrganizationId: "workos-a",
				region: "global",
				inferenceRegion: "us",
			};
			const refreshed: OAuthCredential = {
				...original,
				access: "refreshed-token",
				expires: Date.now() + 3_600_000,
				orgId,
				activeOrganizationId: orgId === "org-a" ? "workos-a" : "workos-b",
				region: "eu",
			};
			const siblingCredential: OAuthCredential = {
				...original,
				access: "sibling-token",
				refresh: "sibling-refresh",
				expires: Date.now() + 3_600_000,
				email: "sibling@example.test",
			};
			// The storage takes a store's request hook only when the store has one as it is built; the
			// hook that swaps the credential is put in its place below, once the account id is known.
			if (mode !== "refresh") store.prepareForRequest = async () => undefined;
			const auth = new AuthStorage(store, {
				usageProviderResolver: () => undefined,
				rankingStrategyResolver: () => undefined,
				refreshOAuthCredential: async (_provider, _credentialId, credential) =>
					credential.email === original.email ? refreshed : credential,
			});
			try {
				await auth.credentials.set(provider, sibling ? [original, siblingCredential] : original);
				const [originalAccount, siblingAccount] = auth.oauth.accounts(provider);
				if (!originalAccount) throw new Error("expected original account");
				auth.sessions.restrict(provider, "pooled", [
					"email:user@example.test|org:org-a",
					...(sibling ? ["email:sibling@example.test|org:org-a"] : []),
				]);
				expect(auth.sessions.pin(provider, "pooled", originalAccount.credentialId)).toBe(true);
				if (mode !== "refresh") {
					let prepared = false;
					store.prepareForRequest = async credentialId => {
						if (credentialId !== originalAccount.credentialId || prepared) return;
						prepared = true;
						store.updateAuthCredential(
							credentialId,
							mode === "resync" ? refreshed : { ...original, expires: Date.now() - 1_000 },
						);
					};
				}

				if (orgId === "org-b" && !sibling) {
					await expect(auth.keys.getWithCredential(provider, "pooled")).rejects.toThrow(
						"session pooled is restricted to its OAuth account pool",
					);
					expect(await auth.oauth.access(provider, "pooled")).toBeUndefined();
					// The changed account remains valid globally; only this pool denies it.
					expect(await auth.keys.get(provider, "unrestricted")).toBe("refreshed-token");
				} else {
					const expected = orgId === "org-a" ? refreshed : siblingCredential;
					const account = orgId === "org-a" ? originalAccount : siblingAccount;
					if (!account) throw new Error("expected eligible account");
					expect(await auth.keys.getWithCredential(provider, "pooled")).toEqual({
						apiKey: expected.access,
						credentialId: account.credentialId,
						credentialType: "oauth",
						oauthAccess: expected.access,
						oauthIdentity: {
							orgId: expected.orgId,
							region: expected.region,
							inferenceRegion: expected.inferenceRegion,
						},
					});
				}
			} finally {
				auth.close();
			}
		},
	);
});
