import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { resolveSessionModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

// Saved while the gateway loop selector was active. Bifrost blocks that loop, so it
// is never registered; restore must use the upstream identity's gateway envelope.
const LOOP_SELECTOR = "bifrost/team-gateway/bifrost/anthropic/claude-opus-5-5";
const ENVELOPE_ID = "team-gateway/anthropic/claude-opus-5-5";
const DIRECT_ID = "anthropic/claude-opus-5-5";

function fakeModel(provider: string, id: string): Model<Api> {
	return { provider, id, api: "openai-completions", kind: "chat", input: ["text"] } as unknown as Model<Api>;
}

function fakeRegistry(models: Model<Api>[], authenticated = true) {
	return {
		find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
		hasConfiguredAuth: () => authenticated,
		getAll: () => models,
	} as unknown as Parameters<typeof resolveSessionModelSelector>[0];
}

const settings = Settings.isolated({});

describe("resolveSessionModelSelector with gateway loop selectors", () => {
	it("restores the upstream gateway envelope when the loop route is not registered", () => {
		const envelope = fakeModel("bifrost", ENVELOPE_ID);

		const restored = resolveSessionModelSelector(fakeRegistry([envelope]), LOOP_SELECTOR, settings);

		expect(restored?.model).toBe(envelope);
	});

	it("prefers the direct bifrost counterpart over the envelope when both are authenticated", () => {
		const envelope = fakeModel("bifrost", ENVELOPE_ID);
		const direct = fakeModel("bifrost", DIRECT_ID);

		const restored = resolveSessionModelSelector(fakeRegistry([envelope, direct]), LOOP_SELECTOR, settings);

		expect(restored?.model).toBe(direct);
	});

	it("returns undefined when neither the counterpart nor the envelope is registered", () => {
		const other = fakeModel("bifrost", "Opera/claude-opus-5-5");

		expect(resolveSessionModelSelector(fakeRegistry([other]), LOOP_SELECTOR, settings)).toBeUndefined();
	});

	it("does not restore an unauthenticated counterpart", () => {
		const envelope = fakeModel("bifrost", ENVELOPE_ID);

		expect(resolveSessionModelSelector(fakeRegistry([envelope], false), LOOP_SELECTOR, settings)).toBeUndefined();
	});

	it("keeps exact restore of ordinary gateway selectors unchanged", () => {
		const envelope = fakeModel("bifrost", ENVELOPE_ID);

		const restored = resolveSessionModelSelector(fakeRegistry([envelope]), `bifrost/${ENVELOPE_ID}`, settings);

		expect(restored?.model).toBe(envelope);
	});
});
