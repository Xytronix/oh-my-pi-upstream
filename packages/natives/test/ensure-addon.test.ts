/**
 * Release builds populate the gitignored `packages/natives/native/` directory
 * for cross-compilation targets from npm. `ensureAddonForVersion` decides
 * whether the on-disk addon can satisfy the loader for the current package
 * version, and downloads the version-matched leaf package when it cannot.
 *
 * The bug it exists for: after a version bump, a leftover cross-target addon
 * from the previous release was embedded unchecked, producing a binary that
 * reported the new version but threw "does not expose the … version sentinel"
 * on first native use.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { addonFilenames, ensureAddonForVersion, versionSentinel } from "../scripts/ensure-addon";

const scratchDirs: string[] = [];

afterEach(async () => {
	await Promise.all(scratchDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function scratchNativeDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ensure-addon-"));
	scratchDirs.push(dir);
	return dir;
}

/** Write a stand-in addon whose only meaningful content is `sentinel`. */
async function writeAddon(nativeDir: string, filename: string, sentinel: string): Promise<void> {
	await Bun.write(path.join(nativeDir, filename), `\0\0addon exporting ${sentinel}\0\0`);
}

describe("addonFilenames", () => {
	it("offers a single addon per platform", () => {
		expect(addonFilenames("win32-x64")).toEqual(["pi_natives.win32-x64.node"]);
		expect(addonFilenames("darwin-arm64")).toEqual(["pi_natives.darwin-arm64.node"]);
	});
});

describe("ensureAddonForVersion", () => {
	it("keeps a matching addon without contacting the registry", async () => {
		const nativeDir = await scratchNativeDir();
		await writeAddon(nativeDir, "pi_natives.win32-x64.node", versionSentinel("18.1.18"));

		const messages: string[] = [];
		const resolved = await ensureAddonForVersion({
			nativeDir,
			platformTag: "win32-x64",
			version: "18.1.18",
			log: message => messages.push(message),
		});

		expect(resolved).toBe("pi_natives.win32-x64.node");
		// A download would have been announced; silence proves the local file was
		// accepted (the test would otherwise hit the real npm registry).
		expect(messages).toEqual([]);
	});

	it("rejects an addon from a previous release instead of accepting it", async () => {
		const nativeDir = await scratchNativeDir();
		await writeAddon(nativeDir, "pi_natives.win32-x64.node", versionSentinel("18.1.17"));

		// Point at a registry that cannot serve anything: reaching the download at
		// all proves the stale addon was refused.
		const previousRegistry = Bun.env.OMP_NPM_REGISTRY;
		Bun.env.OMP_NPM_REGISTRY = "http://127.0.0.1:1/registry";
		try {
			const promise = ensureAddonForVersion({ nativeDir, platformTag: "win32-x64", version: "18.1.18" });
			await expect(promise).rejects.toThrow();
		} finally {
			if (previousRegistry === undefined) delete Bun.env.OMP_NPM_REGISTRY;
			else Bun.env.OMP_NPM_REGISTRY = previousRegistry;
		}
	});

	it("accepts a post-link version stamp for the expected release", async () => {
		const nativeDir = await scratchNativeDir();
		const version = "18.3.5";
		await Bun.write(
			path.join(nativeDir, "pi_natives.linux-x64.node"),
			`prefix PI_NATIVES_VERSION_STAMP:${version}\0${"\0".repeat(40)}`,
		);

		const resolved = await ensureAddonForVersion({ nativeDir, platformTag: "linux-x64", version });

		expect(resolved).toBe("pi_natives.linux-x64.node");
	});
});
