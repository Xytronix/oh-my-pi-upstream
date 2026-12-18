import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolvedApiKeyBearer } from "@oh-my-pi/pi-ai";
import { buildGatewayApiKeyResolver } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import {
	type AuthCredentialStore,
	AuthStorage,
	isOAuthCredentialResolver,
	SqliteAuthCredentialStore,
	seedOAuthCredentialResolver,
} from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { removeWithRetries } from "../../utils/src/temp";

const PROVIDER = "xai-grok-build";

describe("AuthStorage OAuth-only providers", () => {
	let tempDir = "";
	let store: AuthCredentialStore | undefined;
	let authStorage: AuthStorage | undefined;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-oauth-only-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		authStorage = new AuthStorage(store);
	});

	afterEach(async () => {
		store?.close();
		store = undefined;
		authStorage = undefined;
		if (tempDir) await removeWithRetries(tempDir);
	});

	test("ignores every key source and exposes only stored OAuth identity", async () => {
		if (!authStorage) throw new Error("test setup failed");
		authStorage.keys.setRuntime(PROVIDER, "runtime");
		authStorage.keys.setConfig(PROVIDER, "config");
		await authStorage.credentials.set(PROVIDER, [
			{ type: "api_key", key: "login", source: "login" },
			{ type: "api_key", key: "stored" },
		]);

		expect(authStorage.keys.source(PROVIDER)).toBeUndefined();
		expect(authStorage.keys.source(PROVIDER, { env: "none" })).toBeUndefined();
		expect(await authStorage.keys.peek(PROVIDER)).toBeUndefined();
		expect(await authStorage.keys.get(PROVIDER)).toBeUndefined();
		expect(authStorage.keys.describe(PROVIDER)).toBeUndefined();

		await authStorage.credentials.set(PROVIDER, [
			{ type: "api_key", key: "forbidden" },
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
				accountId: "account-1",
				email: "build@example.test",
			},
		]);

		expect(authStorage.keys.source(PROVIDER)).toMatchObject({ kind: "oauth" });
		expect(await authStorage.keys.get(PROVIDER)).toBe("oauth-access");
		expect(await authStorage.oauth.access(PROVIDER)).toMatchObject({
			accessToken: "oauth-access",
			accountId: "account-1",
			email: "build@example.test",
		});
		expect(authStorage.keys.describe(PROVIDER)).toContain("build@example.test");
	});

	test("account APIs retain Build OAuth despite mixed API-key overrides", async () => {
		if (!authStorage) throw new Error("test setup failed");
		authStorage.keys.setRuntime(PROVIDER, "runtime");
		authStorage.keys.setConfig(PROVIDER, "config");
		await authStorage.credentials.set(PROVIDER, [
			{ type: "api_key", key: "stored" },
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
				accountId: "account-1",
				email: "build@example.test",
			},
		]);

		const accounts = authStorage.oauth.accounts(PROVIDER);
		expect(accounts).toEqual([
			expect.objectContaining({ position: 0, accountId: "account-1", email: "build@example.test" }),
		]);
		expect(await authStorage.oauth.accessAll(PROVIDER)).toEqual([
			expect.objectContaining({ ok: true, accessToken: "oauth-access", accountId: "account-1" }),
		]);
		expect(await authStorage.oauth.accessById(PROVIDER, accounts[0].credentialId)).toEqual(
			expect.objectContaining({ ok: true, accessToken: "oauth-access", accountId: "account-1" }),
		);
	});

	test("keeps OAuth-only session pools closed and binds request identity to the selected account", async () => {
		if (!authStorage) throw new Error("test setup failed");
		authStorage.keys.setRuntime(PROVIDER, "runtime");
		await authStorage.credentials.set(PROVIDER, [
			{ type: "api_key", key: "stored" },
			{
				type: "oauth",
				access: "account-a",
				refresh: "refresh-a",
				expires: Date.now() + 60 * 60_000,
				accountId: "account-a",
			},
			{
				type: "oauth",
				access: "account-b",
				refresh: "refresh-b",
				expires: Date.now() + 60 * 60_000,
				accountId: "account-b",
				orgId: "org-b",
				region: "eu",
				inferenceRegion: "us",
			},
		]);
		const [accountA, accountB] = authStorage.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		expect(authStorage.sessions.pin(PROVIDER, "parent", accountA.credentialId)).toBe(true);
		expect(authStorage.sessions.inherit("parent", "pooled")).toBe(1);
		const lease = authStorage.sessions.restrict(PROVIDER, "pooled", ["account:account-b"]);
		expect(authStorage.sessions.pin(PROVIDER, "pooled", accountA.credentialId)).toBe(false);
		expect(await authStorage.keys.getWithCredential(PROVIDER, "pooled")).toEqual({
			apiKey: "account-b",
			credentialId: accountB.credentialId,
			credentialType: "oauth",
			oauthAccess: "account-b",
			oauthIdentity: { orgId: "org-b", region: "eu", inferenceRegion: "us" },
		});
		expect(authStorage.oauth.identity(PROVIDER, "pooled")?.accountId).toBe("account-b");

		// Even OAuth-only pools must not send an account token past an endpoint
		// whose explicit configuration authenticates with a different key.
		authStorage.keys.setConfig(PROVIDER, "endpoint-key");
		await expect(authStorage.keys.get(PROVIDER, "pooled")).rejects.toThrow(
			"pooled OAuth tokens are never sent past it",
		);
		expect(await authStorage.oauth.access(PROVIDER, "pooled")).toBeUndefined();
		expect(authStorage.oauth.identity(PROVIDER, "pooled")).toBeUndefined();
		expect(authStorage.oauth.accounts(PROVIDER, "pooled")).toEqual([]);
		authStorage.sessions.unrestrict(PROVIDER, "pooled", lease);
		expect(await authStorage.keys.get(PROVIDER, "pooled")).toBe("account-b");
	});

	test("account APIs still let API-key overrides replace OAuth for non-OAuth-only providers", async () => {
		if (!authStorage) throw new Error("test setup failed");
		const provider = "xai-oauth";
		authStorage.keys.setRuntime(provider, "runtime");
		authStorage.keys.setConfig(provider, "config");
		await authStorage.credentials.set(provider, [
			{ type: "api_key", key: "stored" },
			{
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);

		expect(authStorage.oauth.accounts(provider)).toEqual([]);
		expect(await authStorage.oauth.accessAll(provider)).toEqual([]);
		expect(await authStorage.oauth.accessById(provider, 1)).toBeUndefined();
	});

	test("mints provider-bound provenance that generic seeding cannot forge", async () => {
		if (!authStorage) throw new Error("test setup failed");
		await authStorage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "oauth-access", refresh: "oauth-refresh", expires: Date.now() + 60 * 60_000 },
		]);
		const [account] = authStorage.oauth.accounts(PROVIDER);
		const resolver = authStorage.createOAuthApiKeyResolver(PROVIDER, "session");
		expect(isOAuthCredentialResolver(resolver, PROVIDER)).toBe(true);
		expect(isOAuthCredentialResolver(resolver, "xai-oauth")).toBe(false);

		const brandedOnly = async () => "forged";
		const brand = Symbol.for("oh-my-pi.oauthCredentialResolver");
		(brandedOnly as typeof brandedOnly & { [brand]?: string })[brand] = PROVIDER;
		expect(isOAuthCredentialResolver(brandedOnly, PROVIDER)).toBe(true);

		const seeded = await seedOAuthCredentialResolver(resolver, PROVIDER);
		expect(isOAuthCredentialResolver(seeded, PROVIDER)).toBe(true);
		expect(await seeded({ lastChance: false, error: undefined })).toMatchObject({
			apiKey: "oauth-access",
			credentialId: account.credentialId,
		});
		expect(() => authStorage?.createOAuthApiKeyResolver("xai-oauth")).toThrow("Provider is not OAuth-only");
	});

	test("auth gateway keeps OAuth-only resolver branding and the selected credential snapshot", async () => {
		if (!authStorage) throw new Error("test setup failed");
		await authStorage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "oauth-access", refresh: "oauth-refresh", expires: Date.now() + 60 * 60_000 },
		]);
		const initialKey = await authStorage.keys.getWithCredential(PROVIDER, "gateway");
		if (!initialKey) throw new Error("expected initial OAuth credential");
		const resolver = buildGatewayApiKeyResolver(
			{ storage: authStorage },
			createMockModel({ provider: PROVIDER }),
			"gateway",
			initialKey,
			new AbortController().signal,
			"openai",
			"peer",
		);

		expect(isOAuthCredentialResolver(resolver, PROVIDER)).toBe(true);
		expect(isOAuthCredentialResolver(resolver, "xai-oauth")).toBe(false);
		expect(await resolver({ lastChance: false, error: undefined })).toBe(initialKey);
		expect(initialKey).toMatchObject({
			apiKey: "oauth-access",
			credentialType: "oauth",
			oauthAccess: "oauth-access",
		});
	});

	test("disables a permanently failed expired OAuth credential without key fallback", async () => {
		if (!store) throw new Error("test setup failed");
		authStorage = new AuthStorage(store, {
			refreshOAuthCredential: async () => {
				throw new Error("invalid_grant: refresh token revoked");
			},
		});
		authStorage.keys.setRuntime(PROVIDER, "runtime");
		authStorage.keys.setConfig(PROVIDER, "config");
		await authStorage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "expired", refresh: "revoked", expires: Date.now() - 1_000 },
			{ type: "api_key", key: "stored" },
		]);

		expect(await authStorage.keys.get(PROVIDER)).toBeUndefined();
		expect(authStorage.keys.source(PROVIDER)).toBeUndefined();
		expect(authStorage.credentials.list(PROVIDER).every(row => row.credential.type !== "oauth")).toBe(true);
	});

	test("trusted resolver force-refreshes the sticky account then rotates to its sibling", async () => {
		if (!store) throw new Error("test setup failed");
		let refreshes = 0;
		authStorage = new AuthStorage(store, {
			refreshOAuthCredential: async (_provider, _credentialId, credential) => {
				refreshes += 1;
				return { ...credential, access: `${credential.access}-refreshed`, expires: Date.now() + 60 * 60_000 };
			},
		});
		await authStorage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "account-a", refresh: "refresh-a", expires: Date.now() + 60 * 60_000 },
			{ type: "oauth", access: "account-b", refresh: "refresh-b", expires: Date.now() + 60 * 60_000 },
		]);
		const [accountA, accountB] = authStorage.oauth.accounts(PROVIDER);
		const resolver = authStorage.createOAuthApiKeyResolver(PROVIDER, "sticky");
		const initial = await resolver({ lastChance: false, error: undefined });
		const initialBearer = resolvedApiKeyBearer(initial);
		const refreshed = await resolver({ lastChance: false, error: new Error("401") });
		const rotated = await resolver({ lastChance: true, error: Object.assign(new Error("401"), { status: 401 }) });

		expect(initialBearer === "account-a" || initialBearer === "account-b").toBe(true);
		const initialAccount = initialBearer === "account-a" ? accountA : accountB;
		const siblingAccount = initialBearer === "account-a" ? accountB : accountA;
		expect(initial).toMatchObject({ apiKey: initialBearer, credentialId: initialAccount.credentialId });
		expect(refreshes).toBe(1);
		expect(refreshed).toMatchObject({
			apiKey: `${initialBearer}-refreshed`,
			credentialId: initialAccount.credentialId,
		});
		expect(rotated).toMatchObject({
			apiKey: initialBearer === "account-a" ? "account-b" : "account-a",
			credentialId: siblingAccount.credentialId,
		});
	});
});
