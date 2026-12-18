import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

describe("ModelRegistry.hasConfiguredAuthForProvider", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = path.join(os.tmpdir(), `pi-test-configured-auth-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers: {} }));
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	test("returns false for a provider with no configured credentials", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.hasConfiguredAuthForProvider("anthropic")).toBe(false);
	});

	test("returns true once the provider has stored credentials", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		await authStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-ant-api-test" }]);
		expect(registry.hasConfiguredAuthForProvider("anthropic")).toBe(true);
	});

	test("hasConfiguredAuth(model) delegates to the provider-level check", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.getAll().find(m => m.provider === "anthropic");
		if (!model) throw new Error("expected a bundled anthropic model");

		expect(registry.hasConfiguredAuth(model)).toBe(false);

		await authStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-ant-api-test" }]);
		expect(registry.hasConfiguredAuth(model)).toBe(registry.hasConfiguredAuthForProvider("anthropic"));
		expect(registry.hasConfiguredAuth(model)).toBe(true);
	});
});
