import { all as allSettings } from "../../src/config/registry";
import { Settings } from "../../src/config/settings";

/** Preserve the legacy classifier fixture inputs while exercising real trusted settings. */
export function judgmentFixtureSettings(fixture: {
	get: (path: string) => unknown;
	getModelRole?: (role: string) => string | undefined;
	getStorage?: () => unknown;
}): Settings {
	const values: Record<string, unknown> = {};
	for (const setting of allSettings()) {
		const value = fixture.get(setting.id);
		if (value !== undefined) values[setting.id] = value;
	}
	const settings = Settings.isolated(values);
	for (const role of ["tiny", "smol", "default"] as const) {
		const selector = fixture.getModelRole?.(role);
		if (selector !== undefined) settings.setModelRole(role, selector);
	}
	return settings;
}
