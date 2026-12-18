import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectAgentDir, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { __resetDecisionResolveWarningsForTesting, resolveFeatureConfig } from "../../src/decision/resolve";
import { DECISION_FEATURES } from "../../src/decision/types";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { testSettings } from "./fixtures";
import {
	cfgDecisionBackend,
	cfgDecisionLog,
	cfgDecisionManualBackend,
	cfgDecisionManualConcurrency,
	cfgDecisionManualDeadlineMs,
	cfgDecisionManualFallback,
	cfgDecisionManualLog,
	cfgDecisionManualMaxStateBytes,
	cfgDecisionManualMode,
	cfgDecisionManualModel,
	cfgDecisionManualRetries,
	cfgDecisionManualSpendCapUsd,
	cfgDecisionSkillsMode,
} from "../../src/decision/settings";

let settingsState: SettingsTestState | undefined;

beforeEach(() => {
	settingsState = beginSettingsTest();
});

afterEach(() => {
	__resetDecisionResolveWarningsForTesting();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

describe("decision settings", () => {
	it("does not activate any feature when only the backend is enabled", () => {
		const settings = testSettings({ "decision.backend": "deterministic" });
		for (const feature of DECISION_FEATURES) {
			expect(resolveFeatureConfig(settings, feature)).toMatchObject({ mode: "off", backendId: "deterministic" });
		}
	});

	it("keeps the global off switch authoritative over an enabled feature backend", () => {
		const settings = testSettings();
		cfgDecisionManualMode.set(settings, "automatic");
		cfgDecisionManualBackend.set(settings, "deterministic");
		expect(resolveFeatureConfig(settings, "manual").backendId).toBe("off");

		cfgDecisionBackend.set(settings, "completion");
		expect(resolveFeatureConfig(settings, "manual").backendId).toBe("deterministic");
		cfgDecisionBackend.set(settings, "off");
		expect(resolveFeatureConfig(settings, "manual").backendId).toBe("off");
	});

	it("applies a feature override without changing inherited siblings", () => {
		const settings = testSettings();
		cfgDecisionBackend.set(settings, "deterministic");
		cfgDecisionLog.set(settings, "verbose");
		const inheritedSkills = resolveFeatureConfig(settings, "skills");
		cfgDecisionManualMode.set(settings, "suggest");
		cfgDecisionManualBackend.set(settings, "completion");
		cfgDecisionManualModel.set(settings, "@smol");
		cfgDecisionManualDeadlineMs.set(settings, 2500);
		cfgDecisionManualRetries.set(settings, 2);
		cfgDecisionManualMaxStateBytes.set(settings, 16_000);
		cfgDecisionManualConcurrency.set(settings, 3);
		cfgDecisionManualSpendCapUsd.set(settings, 0.75);
		cfgDecisionManualFallback.set(settings, "existing");
		cfgDecisionManualLog.set(settings, "off");
		expect(resolveFeatureConfig(settings, "manual")).toEqual({
			feature: "manual",
			mode: "suggest",
			backendId: "completion",
			model: "@smol",
			deadlineMs: 2500,
			retries: 2,
			maxStateBytes: 16_000,
			concurrency: 3,
			spendCapUsd: 0.75,
			fallback: "existing",
			log: "off",
		});
		expect(resolveFeatureConfig(settings, "skills")).toEqual(inheritedSkills);
	});

	it("does not let a real project layer raise the absent global mode above off", async () => {
		delete process.env.PI_CONFIG_FILES;
		delete Bun.env.PI_CONFIG_FILES;
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "decision-settings-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		try {
			fs.mkdirSync(getProjectAgentDir(project), { recursive: true });
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(
				path.join(getProjectAgentDir(project), "config.yml"),
				"decision:\n  manual:\n    mode: automatic\n  skills:\n    mode: shadow\n",
			);
			const settings = await Settings.loadIsolated({ cwd: project, agentDir, inMemory: true, readOnly: true });
			expect(cfgDecisionManualMode.get(settings)).toBe("automatic");
			expect(resolveFeatureConfig(settings, "manual").mode).toBe("off");
			expect(resolveFeatureConfig(settings, "skills").mode).toBe("off");

			cfgDecisionManualMode.set(settings, "suggest");
			cfgDecisionSkillsMode.set(settings, "automatic");
			expect(resolveFeatureConfig(settings, "manual").mode).toBe("suggest");
			expect(resolveFeatureConfig(settings, "skills").mode).toBe("shadow");
		} finally {
			removeSyncWithRetries(root);
		}
	});
});
