import { afterEach, describe, expect, it } from "bun:test";
import { antigravityRefreshMode, providerRefreshesOnUseOnly } from "@oh-my-pi/pi-catalog/compat/auth";

const saved = process.env.PI_AI_ANTIGRAVITY_REFRESH;

afterEach(() => {
	if (saved === undefined) delete process.env.PI_AI_ANTIGRAVITY_REFRESH;
	else process.env.PI_AI_ANTIGRAVITY_REFRESH = saved;
});

// Discovery, usage probes, the request preflight and the auth broker's sweep all
// consult `providerRefreshesOnUseOnly`; only an omp session's keep-alive acts on `session`.
describe("PI_AI_ANTIGRAVITY_REFRESH", () => {
	it("defaults to `session`, which leaves google-antigravity on-use-only for every process without a session", () => {
		for (const value of [undefined, "session", "bogus"]) {
			if (value === undefined) delete process.env.PI_AI_ANTIGRAVITY_REFRESH;
			else process.env.PI_AI_ANTIGRAVITY_REFRESH = value;
			expect(antigravityRefreshMode()).toBe("session");
			expect(providerRefreshesOnUseOnly("google-antigravity")).toBe(true);
		}
	});

	it("keeps google-antigravity on-use-only with `on-use`", () => {
		process.env.PI_AI_ANTIGRAVITY_REFRESH = "on-use";
		expect(antigravityRefreshMode()).toBe("on-use");
		expect(providerRefreshesOnUseOnly("google-antigravity")).toBe(true);
	});

	it("refreshes google-antigravity like any other OAuth provider when `always`", () => {
		process.env.PI_AI_ANTIGRAVITY_REFRESH = "always";
		expect(antigravityRefreshMode()).toBe("always");
		expect(providerRefreshesOnUseOnly("google-antigravity")).toBe(false);
		expect(providerRefreshesOnUseOnly("openai-codex")).toBe(false);
	});
});
