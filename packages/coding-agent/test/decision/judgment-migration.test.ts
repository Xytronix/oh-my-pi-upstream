import { afterEach, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { Settings } from "../../src/config/settings";
import { migrateTypeSafeAuth } from "../../src/judgment/migrate-auth";
import { cfgDecisionTypesafeApiKey } from "../../src/decision/settings";

const stores: AuthStorage[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) store.close();
});
async function fixture() {
	const settings = Settings.isolated({});
	cfgDecisionTypesafeApiKey.set(settings, "unit-test-only-not-a-real-credential");
	const storage = await AuthStorage.create(":memory:");
	stores.push(storage);
	return { settings, storage };
}
const models = () =>
	Response.json({ models: [{ name: "jev-latest", description: "Test fixture", release_date: "2026-09-17" }] });

it("uses the normal provider login operation before retiring legacy configuration", async () => {
	const { settings, storage } = await fixture();
	const login = vi.spyOn(storage.oauth, "login");
	const result = await migrateTypeSafeAuth(settings, storage, { fetch: async () => models() });
	expect(login).toHaveBeenCalledTimes(1);
	expect(login.mock.calls[0]?.[0]).toBe("typesafe");
	expect(result.migrated).toBe(true);
	expect(result.source).toBe("login");
	expect(cfgDecisionTypesafeApiKey.get(settings)).toBeUndefined();
	expect(JSON.stringify(result)).not.toContain("unit-test-only");
});
it("retains legacy configuration when provider validation fails", async () => {
	const { settings, storage } = await fixture();
	await expect(
		migrateTypeSafeAuth(settings, storage, { fetch: async () => new Response(null, { status: 401 }) }),
	).rejects.toThrow();
	expect(typeof cfgDecisionTypesafeApiKey.get(settings)).toBe("string");
});
it("retains legacy configuration when the login operation fails to persist", async () => {
	const { settings, storage } = await fixture();
	vi.spyOn(storage.oauth, "login").mockRejectedValue(new Error("storage unavailable"));
	await expect(migrateTypeSafeAuth(settings, storage)).rejects.toThrow();
	expect(typeof cfgDecisionTypesafeApiKey.get(settings)).toBe("string");
});
it("a dry run neither logs in nor changes configuration", async () => {
	const { settings, storage } = await fixture();
	const login = vi.spyOn(storage.oauth, "login");
	const result = await migrateTypeSafeAuth(settings, storage, { dryRun: true });
	expect(result.dryRun).toBe(true);
	expect(login).not.toHaveBeenCalled();
	expect(typeof cfgDecisionTypesafeApiKey.get(settings)).toBe("string");
});
it("is idempotent after successful migration", async () => {
	const { settings, storage } = await fixture();
	const fetcher = vi.fn(async () => models());
	await migrateTypeSafeAuth(settings, storage, { fetch: fetcher });
	expect((await migrateTypeSafeAuth(settings, storage, { fetch: fetcher })).migrated).toBe(false);
	expect(fetcher).toHaveBeenCalledTimes(1);
});

it("restores every prior configuration value if cleanup persistence fails", async () => {
	const { settings, storage } = await fixture();
	const before = settings.getGlobalSettings();
	vi.spyOn(settings, "flush").mockRejectedValueOnce(new Error("disk unavailable"));
	await expect(migrateTypeSafeAuth(settings, storage, { fetch: async () => models() })).rejects.toThrow(
		/cleanup failed/,
	);
	expect(settings.getGlobalSettings()).toEqual(before);
	expect(storage.credentials.has("typesafe")).toBe(true);
});
