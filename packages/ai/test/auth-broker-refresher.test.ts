import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, AuthBrokerRefresher, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const NOW = 1_700_000_000_000;
const SKEW = 5 * 60_000;
const ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const FRESH = { access: "fresh", refresh: "fresh-refresh", expires: NOW + 2 * 60 * 60_000, accountId: "a" };

describe("AuthBrokerRefresher", () => {
	let temp: TempDir;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage | undefined;
	let savedEnv: (string | undefined)[] = [];

	beforeEach(async () => {
		savedEnv = ENV_KEYS.map(key => Bun.env[key]);
		for (const key of ENV_KEYS) delete Bun.env[key];
		temp = await TempDir.create("auth-broker-refresher-");
		store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		storage?.close();
		storage = undefined;
		store.close();
		await temp.remove();
		for (const [index, key] of ENV_KEYS.entries()) {
			if (savedEnv[index] === undefined) delete Bun.env[key];
			else Bun.env[key] = savedEnv[index];
		}
	});

	/** Stores one anthropic OAuth row expiring at NOW + expiresIn and returns a sweep runner. */
	async function setup(expiresIn: number) {
		await store.saveOAuth("anthropic", { ...FRESH, access: "old", refresh: "old-refresh", expires: NOW + expiresIn });
		storage = new AuthStorage(store);
		const disabled: string[] = [];
		storage.credentials.onDisabled(event => {
			disabled.push(event.disabledCause);
		});
		await storage.credentials.reload();
		const refresher = new AuthBrokerRefresher({
			storage,
			refreshSkewMs: SKEW,
			refreshIntervalMs: 60_000,
			now: () => NOW,
		});
		return { storage, disabled, tick: () => refresher.tick() };
	}

	test.each([
		{ window: "inside", expiresIn: 60_000, refreshes: 1 },
		{ window: "safely outside", expiresIn: 60 * 60_000, refreshes: 0 },
	])("refreshes credentials $window the skew window $refreshes time(s)", async ({ expiresIn, refreshes }) => {
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(FRESH);
		const { tick } = await setup(expiresIn);
		await tick();
		expect(refreshSpy).toHaveBeenCalledTimes(refreshes);
		if (refreshes) expect(store.getOAuth("anthropic")).toMatchObject({ access: "fresh", refresh: "fresh-refresh" });
	});

	test.each([
		{ error: "invalid_grant", disables: true },
		{ error: "fetch failed: ECONNREFUSED", disables: false },
	])("refresh failure $error disables the credential: $disables", async ({ error, disables }) => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error(error));
		const { storage, disabled, tick } = await setup(60_000);
		await tick();
		expect(disabled).toEqual(disables ? [expect.stringMatching(/invalid_grant/)] : []);
		expect(storage.credentials.snapshot().credentials).toHaveLength(disables ? 0 : 1);
	});

	test.each([
		{
			scenario: "the token lapses before the next sweep",
			expiresIn: 30_000,
			peerExpiresIn: undefined,
			level: "warn",
		},
		{
			scenario: "the token outlives the next sweep",
			expiresIn: 2 * 60_000,
			peerExpiresIn: undefined,
			level: "debug",
		},
		{
			scenario: "a peer stored a fresh token during the refresh",
			expiresIn: 30_000,
			peerExpiresIn: 60 * 60_000,
			level: "debug",
		},
	])("logs a transient failure at $level when $scenario", async ({ expiresIn, peerExpiresIn, level }) => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			if (peerExpiresIn !== undefined) {
				await store.saveOAuth("anthropic", { ...FRESH, access: "peer", expires: NOW + peerExpiresIn });
			}
			throw new Error("fetch failed: ECONNREFUSED");
		});
		const { tick } = await setup(expiresIn);
		const failures: string[] = [];
		const dispose = logger.registerLogSink(event => {
			if (event.message.startsWith("auth-broker refresh failed")) failures.push(event.level);
		});
		try {
			await tick();
		} finally {
			dispose();
		}
		expect(failures).toEqual([level]);
	});

	test("does not disable a credential a peer rotated during the refresh (CAS)", async () => {
		const { disabled, tick } = await setup(60_000);
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		// Our refresh dies with invalid_grant, but a peer rotated the row first: the CAS
		// disable must see the row no longer holds the attempted token and keep it.
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			store.updateAuthCredential(id, { type: "oauth", ...FRESH, refresh: "peer-refresh" });
			throw new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}');
		});
		await tick();
		expect(disabled).toEqual([]);
		expect(store.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([
			expect.objectContaining({ type: "oauth", refresh: "peer-refresh" }),
		]);
	});

	test("a sweep whose credential reload fails resolves and the next sweep retries", async () => {
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(FRESH);
		const { tick } = await setup(60_000);
		// The sweep runs unawaited from a timer; a rejection here is process-fatal.
		vi.spyOn(store, "listAuthCredentials").mockImplementationOnce(() => {
			throw new Error("database disk image is malformed");
		});
		await expect(tick()).resolves.toBeUndefined();
		expect(refreshSpy).not.toHaveBeenCalled();
		await tick();
		expect(refreshSpy).toHaveBeenCalledTimes(1);
		expect(store.getOAuth("anthropic")?.access).toBe("fresh");
	});

	test("leaves expiring Antigravity accounts to on-use refresh and refreshes other providers", async () => {
		// Antigravity is paused in its auth rules, which hides its accounts from the sweep anyway;
		// lift the pause so the sweep sees them and must skip them itself.
		vi.spyOn(compatAuth, "providerDisabledReason").mockReturnValue(undefined);
		const now = Date.now();
		const expiring = now + 60_000;
		await store.saveOAuth("anthropic", { access: "a-old", refresh: "a-refresh", expires: expiring, accountId: "a" });
		storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await storage.credentials.set(
			"google-antigravity",
			[0, 1, 2].map(index => ({
				type: "oauth" as const,
				access: `ag-old-${index}`,
				refresh: `ag-refresh-${index}`,
				expires: expiring,
				accountId: `ag-${index}`,
				projectId: `project-${index}`,
				email: `ag-${index}@example.test`,
			})),
		);
		expect(storage.credentials.list("google-antigravity")).toHaveLength(3);
		const refreshed: string[] = [];
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (provider, credentials) => {
			refreshed.push(`${provider}:${credentials.refresh}`);
			return { ...credentials, access: `${credentials.access}-fresh`, expires: now + 2 * 60 * 60_000 };
		});
		const refresher = new AuthBrokerRefresher({ storage, refreshSkewMs: 5 * 60_000, now: () => now });

		await refresher.tick();
		expect(refreshed).toEqual(["anthropic:a-refresh"]);

		// Using one Antigravity account refreshes exactly that account.
		const [first] = storage.credentials.list("google-antigravity");
		const access = await storage.oauth.accessById("google-antigravity", first!.id);
		expect(access?.ok).toBe(true);
		expect(refreshed).toEqual(["anthropic:a-refresh", "google-antigravity:ag-refresh-0"]);
	});

	test("announces no sweep rotation for Antigravity rows, which only on-use refresh renews", async () => {
		vi.spyOn(compatAuth, "providerDisabledReason").mockReturnValue(undefined);
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(FRESH);
		// Both rows leave the skew window within the broker's next sweeps.
		const expires = Date.now() + 30 * 60_000;
		await store.saveOAuth("anthropic", { access: "a", refresh: "a-refresh", expires, accountId: "a" });
		storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await storage.credentials.set("google-antigravity", {
			type: "oauth",
			access: "ag",
			refresh: "ag-refresh",
			expires,
			accountId: "ag",
			projectId: "project-ag",
			email: "ag@example.test",
		});
		const handle = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: ["t"],
			refreshSkewMs: SKEW,
			refreshIntervalMs: 60_000,
		});
		try {
			const result = await new AuthBrokerClient({ url: handle.url, token: "t" }).fetchSnapshot();
			if (result.status !== 200) throw new Error(`expected a snapshot, got ${result.status}`);
			const rotatesInMs = Object.fromEntries(
				result.snapshot.credentials.map(entry => [entry.provider, entry.rotatesInMs]),
			);

			expect(rotatesInMs.anthropic).toBeGreaterThan(0);
			// A client told a rotation is due holds each request for it; the sweep never rotates this row.
			expect(rotatesInMs["google-antigravity"]).toBeNull();
			expect(refreshSpy).not.toHaveBeenCalled();
		} finally {
			await handle.close();
		}
	});
});
