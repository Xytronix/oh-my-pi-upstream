import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthPaidOverage, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";

// `auth.paidOverage`: Codex keeps serving an account past its plan allowance on
// paid credits. Its usage report then shows the plan windows fully used while
// the request is still allowed (status "warning", not "exhausted").

const PROVIDER = "openai-codex";
const HOUR = 60 * 60_000;

function window(key: "primary" | "secondary", used: number): UsageLimit {
	return {
		id: `${PROVIDER}:${key}`,
		label: key,
		scope: { provider: PROVIDER, windowId: key === "primary" ? "5h" : "7d", shared: true },
		window: {
			id: key,
			label: key,
			durationMs: key === "primary" ? 5 * HOUR : 7 * 24 * HOUR,
			resetsAt: Date.now() + 3 * HOUR,
		},
		amount: { unit: "percent", used: used * 100, limit: 100, usedFraction: used },
		// Credits fund the overage, so a spent plan window is not a hard block.
		status: used >= 1 ? "warning" : "ok",
	};
}

/** `null` = the usage fetch failed (unknown usage). */
const usage = new Map<string, UsageReport | null>();

function setUsage(accountId: string, weekUsed: number | null): void {
	usage.set(
		accountId,
		weekUsed === null
			? null
			: {
					provider: PROVIDER,
					fetchedAt: Date.now(),
					limits: [window("primary", Math.min(weekUsed, 0.4)), window("secondary", weekUsed)],
					metadata: { accountId, allowed: true, limitReached: weekUsed >= 1 },
				},
	);
}

let tempDir = "";
let store: SqliteAuthCredentialStore | null = null;

async function setup(paidOverage: AuthPaidOverage, accounts: string[]): Promise<AuthStorage> {
	if (!store) throw new Error("test setup failed");
	const usageProvider: UsageProvider = {
		id: PROVIDER,
		async fetchUsage(params) {
			const id = params.credential.accountId;
			return id ? (usage.get(id) ?? null) : null;
		},
	};
	const auth = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
		paidOverage,
	});
	await auth.credentials.set(
		PROVIDER,
		accounts.map(accountId => {
			const credential: OAuthCredentials = {
				access: `access-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires: Date.now() + 24 * HOUR,
				accountId,
				email: `${accountId}@example.com`,
			};
			return { type: "oauth" as const, ...credential };
		}),
	);
	return auth;
}

async function serving(auth: AuthStorage, session: string): Promise<string | undefined> {
	return (await auth.keys.getWithCredential(PROVIDER, session))?.apiKey.replace(/^api-/, "");
}

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paid-overage-"));
	store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	usage.clear();
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
		const credential = all[provider] as OAuthCredentials | undefined;
		return credential?.accountId ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	store?.close();
	store = null;
	await fs.rm(tempDir, { recursive: true, force: true });
});

describe("auth.paidOverage", () => {
	test("never: a sibling with allowance left serves instead of the account on paid overage", async () => {
		setUsage("a", 1);
		setUsage("b", 0.5);
		const auth = await setup("never", ["a", "b"]);
		for (let index = 0; index < 6; index += 1) {
			expect(await serving(auth, `fresh-${index}`)).toBe("b");
		}
	});

	test("never: refuses the only account on paid overage with a usage-limit error", async () => {
		setUsage("a", 1);
		const auth = await setup("never", ["a"]);

		const error = await auth.keys.getWithCredential(PROVIDER, "only-spent").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.PaidOverageDisabledError);
		expect(AIError.isUsageLimit(error)).toBe(true);
		expect((error as Error).message).toContain("auth.paidOverage=never");
		// Availability probes see no key, and usage-aware fallback sees a depleted pool.
		expect(await auth.keys.get(PROVIDER, "only-spent")).toBeUndefined();
		expect((await auth.health.model(PROVIDER, { sessionId: "only-spent", reserveFraction: 0 })).state).toBe(
			"depleted",
		);
	});

	test("never: unknown usage never blocks the account", async () => {
		setUsage("a", null);
		const auth = await setup("never", ["a"]);
		expect(await serving(auth, "unknown-usage")).toBe("a");
	});

	test("last-resort: the only account keeps serving on paid overage", async () => {
		setUsage("a", 1);
		const auth = await setup("last-resort", ["a"]);
		expect(await serving(auth, "last-resort")).toBe("a");
	});

	// A warm automatic pin only yields to a sibling whose usage proves allowance
	// left; `never` must still move it when the sibling's usage is unknown.
	test.each([
		["never", "b"],
		["last-resort", "a"],
	] as const)("%s: a warm pin whose allowance runs out mid-session serves from %s", async (policy, expected) => {
		setUsage("a", 0.3);
		setUsage("b", null);
		const auth = await setup(policy, ["a", "b"]);
		const session = "warm-pin";
		expect(await serving(auth, session)).toBe("a");

		setUsage("a", 1);
		await auth.usage.invalidate(PROVIDER);
		expect(await serving(auth, session)).toBe(expected);
	});
});
