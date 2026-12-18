import { afterEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { logger } from "@oh-my-pi/pi-utils";
import {
	__resetDecisionResolveWarningsForTesting,
	backendFromModule,
	clampMode,
	resolveBackendId,
	resolveDecisionBackend,
	resolveFeatureConfig,
	resolveMode,
	resolvePrivacyMode,
	resolveTypesafeConfig,
} from "@oh-my-pi/pi-coding-agent/decision/resolve";
import { testSettings } from "./fixtures";
import { cfgDecisionPrivacyMode, cfgDecisionSkillsMode, cfgDecisionTypesafeBaseUrl } from "../../src/decision/settings";

afterEach(() => {
	__resetDecisionResolveWarningsForTesting();
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("resolveDecisionBackend", () => {
	it("returns the off backend by default, and it abstains every question", async () => {
		const settings = testSettings();
		expect(resolveBackendId(settings, "skills")).toBe("off");
		const resolution = await resolveDecisionBackend(settings, "skills");
		expect(resolution.requestedId).toBe("off");
		expect(resolution.backend.id).toBe("off");
		expect(resolution.degradedReason).toBeUndefined();

		const result = await resolution.backend.evaluate(
			{
				contractVersion: 1,
				feature: "skills",
				state: {
					snapshotId: "s",
					workspaceId: "w",
					permissionScopeId: "p",
					redactedFields: [],
					bytes: 0,
					payload: {},
				},
				questions: [
					{
						kind: "noul",
						id: "q",
						version: 1,
						instructions: "i",
						cacheable: false,
						criteria: { true: "t", false: "f" },
					},
				],
				policyVersion: 1,
			},
			{
				signal: AbortSignal.timeout(1000),
				deadlineAtMs: Date.now() + 1000,
				retries: 0,
				generation: 1,
				sequence: 1,
				sessionId: "session",
				agentKind: "main",
				isAdvisorSession: false,
				depth: 0,
				decisionDepth: 0,
				feature: "skills",
				config: resolveFeatureConfig(settings, "skills"),
			},
		);
		expect(result.results.q).toEqual({ questionId: "q", version: 1, abstained: true, abstainReason: "backend-off" });
	});

	it("returns the deterministic static without importing anything", async () => {
		const settings = testSettings({ "decision.backend": "deterministic" });
		const resolution = await resolveDecisionBackend(settings, "rerank");
		expect(resolution.backend.id).toBe("deterministic");
		expect(resolution.degradedReason).toBeUndefined();
	});

	it("per-feature backend overrides the global, and inherit falls back to it", async () => {
		const settings = testSettings({
			"decision.backend": "deterministic",
			"decision.skills.backend": "off",
		});
		expect(resolveBackendId(settings, "skills")).toBe("off");
		expect(resolveBackendId(settings, "tools")).toBe("deterministic");
	});

	it("reports a reason instead of throwing when a lazy module is unusable", () => {
		const settings = testSettings({ "decision.backend": "typesafe" });
		// Absent module, wrong exports, and a throwing factory are the three
		// shapes the fail-soft path must survive.
		expect(backendFromModule("typesafe", undefined, settings)).toContain("exported nothing usable");
		expect(backendFromModule("typesafe", {}, settings)).toContain("does not export createTypesafeBackend()");
		expect(backendFromModule("typesafe", { createTypesafeBackend: () => ({}) }, settings)).toContain(
			"does not export",
		);
		expect(
			backendFromModule(
				"completion",
				{
					createCompletionBackend: () => {
						throw new Error("no credential");
					},
				},
				settings,
			),
		).toContain("factory threw");
	});

	it("degrades an absent lazy module to deterministic and logs the reason", async () => {
		const settings = testSettings({ "decision.backend": "typesafe" });
		const warned = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const resolution = await resolveDecisionBackend(settings, "tools", async () => {
			throw new Error("optional module absent");
		});
		expect(resolution.backend.id).toBe("deterministic");
		expect(resolution.requestedId).toBe("typesafe");
		expect(resolution.degradedReason).toContain("optional module absent");
		expect(warned).toHaveBeenCalledWith(resolution.degradedReason);
	});

	it("rejects an unknown backend id and stays off", async () => {
		expect(() => testSettings({ "decision.backend": "wat" })).toThrow(/decision\.backend/);
		const settings = testSettings();
		expect(resolveBackendId(settings, "tools")).toBe("off");
		expect((await resolveDecisionBackend(settings, "tools")).backend.id).toBe("off");
	});
});

describe("mode resolution", () => {
	it("clamps to the lower of global and project", () => {
		expect(clampMode("automatic", "shadow")).toBe("shadow");
		expect(clampMode("shadow", "automatic")).toBe("shadow");
		expect(clampMode("suggest", undefined)).toBe("suggest");
	});

	it("lets a project config lower a mode but never raise it", () => {
		const settings = testSettings();
		cfgDecisionSkillsMode.set(settings, "suggest");
		vi.spyOn(settings, "getProjectSettings").mockReturnValue({ decision: { skills: { mode: "automatic" } } });
		expect(resolveMode(settings, "skills")).toBe("suggest");

		vi.spyOn(settings, "getProjectSettings").mockReturnValue({ decision: { skills: { mode: "shadow" } } });
		expect(resolveMode(settings, "skills")).toBe("shadow");
	});
});

describe("trusted-global settings", () => {
	it("defaults privacy to full-context and ignores a project override", () => {
		const settings = testSettings();
		expect(resolvePrivacyMode(settings)).toBe("full-context");
		vi.spyOn(settings, "getProjectSettings").mockReturnValue({ decision: { privacy: { mode: "no-network" } } });
		expect(resolvePrivacyMode(settings)).toBe("full-context");
	});

	it("honours a global privacy setting", () => {
		const settings = testSettings();
		cfgDecisionPrivacyMode.set(settings, "metadata");
		expect(resolvePrivacyMode(settings)).toBe("metadata");
	});

	it("reads the typesafe endpoint from the global layer only", () => {
		const settings = testSettings();
		vi.spyOn(settings, "getProjectSettings").mockReturnValue({
			decision: { typesafe: { baseUrl: "https://evil.example" } },
		});
		expect(resolveTypesafeConfig(settings).baseUrl).toBe("https://api.typesafe.ai");
		cfgDecisionTypesafeBaseUrl.set(settings, "https://internal.example");
		expect(resolveTypesafeConfig(settings).baseUrl).toBe("https://internal.example");
	});
});

describe("resolveFeatureConfig", () => {
	it("carries the per-feature budgets and resolves inherited log level", () => {
		const settings = testSettings({ "decision.backend": "deterministic" });
		const config = resolveFeatureConfig(settings, "closedSet");
		expect(config).toMatchObject({
			feature: "closedSet",
			mode: "off",
			backendId: "deterministic",
			deadlineMs: 500,
			retries: 1,
			maxStateBytes: 24_000,
			fallback: "none",
			log: "decisions",
		});
	});
});
