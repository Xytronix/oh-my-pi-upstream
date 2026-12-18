/**
 * A fork addon and the upstream npm prebuilt of one release carry the same
 * version stamp, so a build that fetched npm natives silently shipped without
 * fork native features (per-file edit gating, for one). The capability
 * manifest linked into fork addons is what tells them apart; these tests pin
 * that every path an addon takes — runtime load, ensure-addon, embedding —
 * notices an addon without it, and that the runtime says so exactly once.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describeLoadedAddon } from "../native/loader-state.js";
import { takeNativeCapabilityWarning } from "../native/provenance.js";
import { embeddedAddonFiles } from "../scripts/embed-native";
import { ensureAddonForVersion } from "../scripts/ensure-addon";

const VERSION = "19.2.1";
const STAMP = `PI_NATIVES_VERSION_STAMP:${VERSION}\0`;
const FORK_ADDON = `fork ${STAMP} PI_NATIVES_CAPABILITIES:edit-sections\0 tail`;
const NPM_ADDON = `npm ${STAMP} tail`;
const ctx = { packageVersion: VERSION };

const scratchDirs: string[] = [];
afterEach(async () => {
	await Promise.all(scratchDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-capabilities-"));
	scratchDirs.push(dir);
	return dir;
}

/** Bindings shaped like a loaded addon: release stamp, optional manifest, `editInspect` with or without `sections`. */
function bindings({ manifest, sections }: { manifest?: string[]; sections: boolean }): Record<string, unknown> {
	return {
		__piNativesBuildVersion: () => VERSION,
		...(manifest ? { __piNativesCapabilities: () => manifest } : {}),
		editInspect: () => ({ paths: [], entries: [], fileOps: [], ...(sections ? { sections: [] } : {}) }),
	};
}

describe("loaded addon capabilities", () => {
	it("reports nothing missing for a fork addon declaring edit-sections", () => {
		const status = describeLoadedAddon(bindings({ manifest: ["edit-sections"], sections: true }), "/a.node", ctx);

		expect(status.capabilities).toEqual(["edit-sections"]);
		expect(status.missingCapabilities).toEqual([]);
		expect(status.capabilityWarning).toBeNull();
	});

	it("names the missing capability and its consequence for an upstream addon", () => {
		const status = describeLoadedAddon(bindings({ sections: false }), "/npm.node", ctx);

		expect(status.capabilities).toBeNull();
		expect(status.missingCapabilities).toEqual(["edit-sections"]);
		expect(status.capabilityWarning).toContain("/npm.node lacks fork capabilities [edit-sections]");
		expect(status.capabilityWarning).toContain("per-file edit gating degrades to whole-call gating");
	});

	it("credits a fork addon predating the manifest whose editInspect returns sections", () => {
		const status = describeLoadedAddon(bindings({ sections: true }), "/old-fork.node", ctx);

		expect(status.missingCapabilities).toEqual([]);
	});

	it("trusts a manifest over the probe: a declared-empty manifest lacks edit-sections", () => {
		const status = describeLoadedAddon(bindings({ manifest: [], sections: true }), "/a.node", ctx);

		expect(status.missingCapabilities).toEqual(["edit-sections"]);
	});

	it("hands the warning out once per process", () => {
		const status = describeLoadedAddon(bindings({ sections: false }), "/npm.node", ctx);

		expect(takeNativeCapabilityWarning(status)).toBe(status.capabilityWarning);
		expect(takeNativeCapabilityWarning(status)).toBeNull();
	});
});

describe("embedding an addon into a binary", () => {
	async function embed(addon: string) {
		const nativeDir = await scratch();
		await Bun.write(path.join(nativeDir, "pi_natives.linux-arm64.node"), addon);
		const warnings: string[] = [];
		await embeddedAddonFiles({
			platform: "linux",
			arch: "arm64",
			nativeDir,
			version: VERSION,
			warn: message => warnings.push(message),
		});
		return warnings;
	}

	it("embeds a fork addon without warning", async () => {
		expect(await embed(FORK_ADDON)).toEqual([]);
	});

	it("refuses to embed an addon without the capability manifest by default", async () => {
		await expect(embed(NPM_ADDON)).rejects.toThrow("lacks fork capabilities [edit-sections]");
		await expect(embed(NPM_ADDON)).rejects.toThrow("PI_NATIVES_FORK_ADDONS_DIR");
	});

	it("warns instead of refusing when PI_NATIVES_ALLOW_UPSTREAM=1 opts into upstream natives", async () => {
		const previous = Bun.env.PI_NATIVES_ALLOW_UPSTREAM;
		Bun.env.PI_NATIVES_ALLOW_UPSTREAM = "1";
		try {
			const warnings = await embed(NPM_ADDON);

			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("lacks fork capabilities [edit-sections]");
			expect(warnings[0]).toContain("PI_NATIVES_FORK_ADDONS_DIR");
		} finally {
			if (previous === undefined) delete Bun.env.PI_NATIVES_ALLOW_UPSTREAM;
			else Bun.env.PI_NATIVES_ALLOW_UPSTREAM = previous;
		}
	});
});

describe("ensureAddonForVersion with fork-built addons", () => {
	it("replaces a version-matched npm addon with the fork addon", async () => {
		const nativeDir = await scratch();
		const forkDir = await scratch();
		await Bun.write(path.join(nativeDir, "pi_natives.linux-arm64.node"), NPM_ADDON);
		await Bun.write(path.join(forkDir, "pi_natives.linux-arm64.node"), FORK_ADDON);

		const resolved = await ensureAddonForVersion({
			nativeDir,
			platformTag: "linux-arm64",
			version: VERSION,
			forkAddonsDir: forkDir,
		});

		expect(resolved).toBe("pi_natives.linux-arm64.node");
		expect(await Bun.file(path.join(nativeDir, resolved)).text()).toBe(FORK_ADDON);
	});

	it("ignores a fork-dir addon without a manifest and says so", async () => {
		const nativeDir = await scratch();
		const forkDir = await scratch();
		await Bun.write(path.join(nativeDir, "pi_natives.linux-arm64.node"), FORK_ADDON.replace("fork", "disk"));
		await Bun.write(path.join(forkDir, "pi_natives.linux-arm64.node"), NPM_ADDON);
		const warnings: string[] = [];

		await ensureAddonForVersion({
			nativeDir,
			platformTag: "linux-arm64",
			version: VERSION,
			forkAddonsDir: forkDir,
			warn: message => warnings.push(message),
		});

		expect(await Bun.file(path.join(nativeDir, "pi_natives.linux-arm64.node")).text()).toStartWith("disk");
		expect(warnings).toEqual([expect.stringContaining("holds no @oh-my-pi/pi-natives@19.2.1 addon for linux-arm64")]);
	});
});
