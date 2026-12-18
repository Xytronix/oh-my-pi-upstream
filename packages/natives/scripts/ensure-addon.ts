/**
 * Ensures `packages/natives/native/` holds a native addon that matches the
 * current `@oh-my-pi/pi-natives` version for a given platform tag.
 *
 * `native/` is gitignored and only ever populated by a local `build:bindings`
 * run (host target) or by hand (cross targets). After a version bump the
 * leftover cross-target addon is from the previous release, and the loader
 * rejects it at runtime via the version sentinel.
 *
 * Sources, in preference order:
 * 1. `PI_NATIVES_FORK_ADDONS_DIR`: a directory of fork-built addons (the farm
 *    natives build's `addons/` output). A version-matched addon there that
 *    declares the fork capability manifest replaces whatever `native/` holds.
 * 2. A version-matched addon already in `native/`.
 * 3. The version-matched npm leaf package. Those are upstream builds: they
 *    carry the same release stamp but no fork capability manifest.
 *
 * The embed step (`embed-native.ts`) then reports every embedded addon that
 * lacks expected fork capabilities.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { readCapabilityManifest } from "../native/capability-manifest.js";
import { containsLegacyVersionSentinel, containsVersionStamp } from "../native/version-sentinel.js";

/** Addon filenames the loader accepts for a platform tag: one addon per platform. */
export function addonFilenames(platformTag: string): string[] {
	return [`pi_natives.${platformTag}.node`];
}

/** Sentinel export name the loader derives from `package.json#version`. */
export function versionSentinel(version: string): string {
	return `__piNativesV${version.replace(/[^A-Za-z0-9]/g, "_")}`;
}

async function readAddon(file: string): Promise<Uint8Array | null> {
	try {
		return await fs.readFile(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

/** Whether `bytes` carry the exact `version` stamp or legacy sentinel. */
const matchesVersion = (bytes: Uint8Array, version: string): boolean =>
	containsVersionStamp(bytes, version) || containsLegacyVersionSentinel(bytes, version);

/** First addon in `nativeDir` with an exact current stamp or legacy sentinel. */
async function findUsableAddon(nativeDir: string, platformTag: string, version: string): Promise<string | null> {
	for (const filename of addonFilenames(platformTag)) {
		const bytes = await readAddon(path.join(nativeDir, filename));
		if (bytes && matchesVersion(bytes, version)) return filename;
	}
	return null;
}

/**
 * Copy every version-matched addon for `platformTag` that declares a fork
 * capability manifest from `forkDir` into `nativeDir`. Returns the copied names.
 */
export async function importForkAddons(
	forkDir: string,
	nativeDir: string,
	platformTag: string,
	version: string,
): Promise<string[]> {
	const copied: string[] = [];
	for (const filename of addonFilenames(platformTag)) {
		const source = path.join(forkDir, filename);
		const bytes = await readAddon(source);
		if (!bytes || !matchesVersion(bytes, version) || readCapabilityManifest(bytes) === null) continue;
		const destination = path.join(nativeDir, filename);
		const temp = `${destination}.fork.${process.pid}`;
		await fs.copyFile(source, temp);
		await fs.rename(temp, destination);
		copied.push(filename);
	}
	return copied;
}

/**
 * Download `@oh-my-pi/pi-natives-<platformTag>@<version>` and copy every addon
 * it ships into `nativeDir`, replacing whatever was there.
 */
async function downloadAddons(nativeDir: string, platformTag: string, version: string): Promise<string[]> {
	const packageName = `pi-natives-${platformTag}`;
	// Resolved per call so an override applied after module load still applies.
	const registryBase = Bun.env.OMP_NPM_REGISTRY?.replace(/\/+$/, "") || "https://registry.npmjs.org";
	const url = `${registryBase}/@oh-my-pi/${packageName}/-/${packageName}-${version}.tgz`;
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(
			`Failed to download @oh-my-pi/${packageName}@${version} (HTTP ${response.status} ${response.statusText}) from ${url}. ` +
				`Build the addon locally (\`bun --cwd=packages/natives run build:bindings\`) or place it in packages/natives/native/.`,
		);
	}

	const scratch = await fs.mkdtemp(path.join(nativeDir, ".addon-download-"));
	try {
		const tarball = path.join(scratch, "addon.tgz");
		await Bun.write(tarball, await response.bytes());
		// Bun.Archive is write-only, so unpack with the platform tar (bsdtar on
		// macOS and Windows 10+, GNU tar on Linux).
		const untar = Bun.spawn(["tar", "-xzf", tarball, "-C", scratch], { stdout: "pipe", stderr: "pipe" });
		if ((await untar.exited) !== 0) {
			throw new Error(`tar failed to unpack ${packageName}@${version}: ${await new Response(untar.stderr).text()}`);
		}

		const unpackedDir = path.join(scratch, "package");
		const copied: string[] = [];
		for (const filename of addonFilenames(platformTag)) {
			const source = path.join(unpackedDir, filename);
			if (!(await Bun.file(source).exists())) continue;
			// Replace via rename so a running process keeps its handle on the old
			// inode instead of reading a half-written file.
			const destination = path.join(nativeDir, filename);
			await fs.rm(destination, { force: true });
			await fs.rename(source, destination);
			copied.push(filename);
		}
		if (copied.length === 0) {
			throw new Error(
				`@oh-my-pi/${packageName}@${version} shipped none of the expected addons: ${addonFilenames(platformTag).join(", ")}.`,
			);
		}
		return copied;
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

export interface EnsureAddonInput {
	/** Absolute `packages/natives/native` directory. */
	readonly nativeDir: string;
	/** `<platform>-<arch>`, e.g. `win32-x64`. */
	readonly platformTag: string;
	/** Expected `@oh-my-pi/pi-natives` version. */
	readonly version: string;
	/** Directory of fork-built addons to prefer; defaults to `PI_NATIVES_FORK_ADDONS_DIR`. */
	readonly forkAddonsDir?: string;
	/** Report progress; defaults to no output. */
	readonly log?: (message: string) => void;
	/** Report a fork addons directory that offers nothing usable; defaults to `console.warn`. */
	readonly warn?: (message: string) => void;
	/**
	 * Permit falling back to the upstream npm prebuilt when no fork or on-disk addon
	 * matches; defaults to `true` for local/dev use. Release builds pass `false`: a
	 * shipping binary must embed fork natives (the npm prebuilt is an upstream build
	 * that silently drops fork capabilities), so a missing artifact must fail the
	 * build rather than degrade to upstream.
	 */
	readonly allowUpstreamDownload?: boolean;
}

/**
 * Guarantee a version-matched addon for `platformTag` exists in `nativeDir`,
 * preferring fork-built addons and downloading the upstream npm leaf only when
 * neither a fork addon nor an on-disk match exists.
 */
export async function ensureAddonForVersion(input: EnsureAddonInput): Promise<string> {
	const warn = input.warn ?? ((message: string) => console.warn(message));
	const forkDir = input.forkAddonsDir ?? (Bun.env.PI_NATIVES_FORK_ADDONS_DIR?.trim() || undefined);
	await fs.mkdir(input.nativeDir, { recursive: true });
	if (forkDir) {
		const imported = await importForkAddons(forkDir, input.nativeDir, input.platformTag, input.version);
		if (imported.length > 0) {
			input.log?.(`Using fork-built ${imported.join(", ")} for ${input.platformTag} from ${forkDir}.`);
		} else {
			warn(
				`WARNING: PI_NATIVES_FORK_ADDONS_DIR=${forkDir} holds no @oh-my-pi/pi-natives@${input.version} addon for ` +
					`${input.platformTag} with a fork capability manifest.`,
			);
		}
	}

	let resolved = await findUsableAddon(input.nativeDir, input.platformTag, input.version);
	if (!resolved) {
		if (input.allowUpstreamDownload === false) {
			throw new Error(
				`No @oh-my-pi/pi-natives@${input.version} addon for ${input.platformTag} with a fork capability manifest in ` +
					`${input.nativeDir}, and this build forbids the upstream npm prebuilt (allowUpstreamDownload=false). ` +
					`Build the fork natives (\`bun scripts/bazel-natives.ts ${input.platformTag}\` or the farm natives build) ` +
					`or point PI_NATIVES_FORK_ADDONS_DIR at them.`,
			);
		}
		input.log?.(
			`No @oh-my-pi/pi-natives@${input.version} addon for ${input.platformTag} in packages/natives/native; downloading the upstream npm prebuilt.`,
		);
		const copied = await downloadAddons(input.nativeDir, input.platformTag, input.version);
		resolved = await findUsableAddon(input.nativeDir, input.platformTag, input.version);
		if (!resolved) {
			throw new Error(
				`Downloaded @oh-my-pi/pi-natives-${input.platformTag}@${input.version} (${copied.join(", ")}) but no addon carries ` +
					`its version stamp or legacy sentinel. The published package disagrees with this tree's version.`,
			);
		}
		input.log?.(`Downloaded ${resolved} for ${input.platformTag}.`);
	}

	return resolved;
}
