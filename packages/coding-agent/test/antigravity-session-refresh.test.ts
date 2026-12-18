// Integration test of the keep-alive's timers against the real clock and a real
// AuthStorage, whose refresh path reads Date.now() through SQLite and awaited
// promises that fake timers would stall; lifetimes are kept to a quarter second.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { AntigravitySessionRefresh } from "@oh-my-pi/pi-coding-agent/session/antigravity-session-refresh";

const PROVIDER = "google-antigravity";
/** Stored lifetime of every token here; the stored expiry is the refresh point (Google's expiry minus 5 minutes). */
const LIFETIME_MS = 250;
const SESSION = "session-1";

const savedMode = process.env.PI_AI_ANTIGRAVITY_REFRESH;
let auth: AuthStorage;
let refreshes: number[];
let modelFetches: number;
let refresh: AntigravitySessionRefresh | undefined;

beforeEach(async () => {
	delete process.env.PI_AI_ANTIGRAVITY_REFRESH;
	refreshes = [];
	modelFetches = 0;
	auth = await AuthStorage.create(":memory:", {
		refreshOAuthCredential: async (_provider, credentialId, credential): Promise<OAuthCredentials> => {
			refreshes.push(credentialId!);
			return {
				...credential,
				access: `fresh-${credentialId}-${refreshes.length}`,
				expires: Date.now() + LIFETIME_MS,
			};
		},
	});
});

afterEach(() => {
	refresh?.stop();
	refresh = undefined;
	auth.close();
	if (savedMode === undefined) delete process.env.PI_AI_ANTIGRAVITY_REFRESH;
	else process.env.PI_AI_ANTIGRAVITY_REFRESH = savedMode;
});

async function storeAccounts(...names: string[]): Promise<number[]> {
	await auth.credentials.set(
		PROVIDER,
		names.map(name => ({
			type: "oauth" as const,
			access: `access-${name}`,
			refresh: `refresh-${name}`,
			expires: Date.now() + LIFETIME_MS,
			email: `${name}@example.com`,
			projectId: `project-${name}`,
		})),
	);
	return auth.credentials.list(PROVIDER).map(row => row.id);
}

function startRefresh(modelListIntervalMs = 60_000): AntigravitySessionRefresh {
	refresh = new AntigravitySessionRefresh({
		registry: {
			authStorage: auth,
			refreshProvider: async () => {
				modelFetches++;
			},
		},
		sessionId: () => SESSION,
		modelListIntervalMs,
	});
	return refresh;
}

describe("google-antigravity session refresh (PI_AI_ANTIGRAVITY_REFRESH=session, the default)", () => {
	it("refreshes the session's account at each stored expiry while the session has it selected", async () => {
		const [id] = await storeAccounts("a");
		startRefresh().selected(PROVIDER);
		await Bun.sleep(LIFETIME_MS * 2 + 150);
		expect(refreshes.length).toBeGreaterThanOrEqual(2);
		expect(new Set(refreshes)).toEqual(new Set([id]));
		const stored = auth.credentials.list(PROVIDER)[0]!.credential;
		expect(stored.type === "oauth" && stored.expires > Date.now() - 50).toBe(true);
	});

	it("keeps only the account a chat request used fresh, never its pooled siblings", async () => {
		const [, b] = await storeAccounts("a", "b");
		// The chat request's resolve pins the session to one account.
		const pinned = await auth.oauth.access(PROVIDER, SESSION);
		const used = auth.credentials
			.list(PROVIDER)
			.find(row => row.credential.type === "oauth" && row.credential.access === pinned?.accessToken)!.id;
		refreshes = [];
		startRefresh().used();
		await Bun.sleep(LIFETIME_MS * 2 + 150);
		expect(refreshes.length).toBeGreaterThanOrEqual(1);
		expect(new Set(refreshes)).toEqual(new Set([used]));
		expect(used === b || refreshes.every(id => id !== b)).toBe(true);
	});

	it("fetches the model list on a fixed interval and stops with the session", async () => {
		await storeAccounts("a");
		const session = startRefresh(120);
		session.selected(PROVIDER);
		await Bun.sleep(400);
		expect(modelFetches).toBeGreaterThanOrEqual(2);
		session.stop();
		const fetched = modelFetches;
		const refreshed = refreshes.length;
		await Bun.sleep(LIFETIME_MS + 300);
		expect(modelFetches).toBe(fetched);
		expect(refreshes.length).toBe(refreshed);
	});

	it("sends nothing while the session neither selects nor uses the provider", async () => {
		await storeAccounts("a");
		startRefresh(50).selected("anthropic");
		await Bun.sleep(LIFETIME_MS + 150);
		expect(refreshes).toEqual([]);
		expect(modelFetches).toBe(0);
	});

	it("sends nothing with PI_AI_ANTIGRAVITY_REFRESH=on-use or always", async () => {
		await storeAccounts("a");
		for (const mode of ["on-use", "always"]) {
			process.env.PI_AI_ANTIGRAVITY_REFRESH = mode;
			const session = startRefresh(50);
			session.selected(PROVIDER);
			await Bun.sleep(LIFETIME_MS + 150);
			session.stop();
		}
		expect(refreshes).toEqual([]);
		expect(modelFetches).toBe(0);
	});

	it("stops while the provider's cooldown latch holds", async () => {
		await storeAccounts("a");
		await auth.limits.rotate(PROVIDER, SESSION, {
			error: new Error(`${AIError.UNATTRIBUTED_REJECTION_PREFIX} (test)`),
		});
		startRefresh(50).selected(PROVIDER);
		await Bun.sleep(LIFETIME_MS + 200);
		expect(refreshes).toEqual([]);
		expect(modelFetches).toBe(0);
	});
});
