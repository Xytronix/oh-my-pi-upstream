import { expect, test } from "bun:test";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { createSubagentSettings } from "../src/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { cfgAdvisorDisabled } from "@oh-my-pi/pi-coding-agent/config/fork-settings";

test("global advisor opt-out survives lower-priority and child overrides", async () => {
	const dir = TempDir.createSync("@pi-advisor-disabled-");
	try {
		await Bun.write(path.join(dir.path(), "config.yml"), "advisor:\n  disabled: true\n  enabled: true\n");
		const settings = await Settings.loadReadOnly({ agentDir: dir.path(), cwd: dir.path() });
		cfgAdvisorDisabled.override(settings, false);
		cfgAdvisorEnabled.override(settings, true);
		expect(settings.isAdvisorDisabled()).toBe(true);
		const child = createSubagentSettings(settings, { "advisor.enabled": true, "advisor.disabled": false });
		expect(child.isAdvisorDisabled()).toBe(true);
	} finally {
		dir.removeSync();
	}
});

test("normal advisor behavior is unchanged without the hard opt-out", () => {
	expect(Settings.isolated({ "advisor.enabled": true }).isAdvisorDisabled()).toBe(false);
});
