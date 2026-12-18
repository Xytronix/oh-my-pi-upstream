#!/usr/bin/env bun

/**
 * Checks the pinned fallback versions of the vendor CLIs omp impersonates
 * against their current upstream releases.
 *
 * At runtime these versions are resolved from the vendor (see
 * `wire/client-version`), so a stale pin is no longer user-visible — but it is
 * what omp falls back to offline, under `providers.clientVersionChannel:
 * pinned`, and in any test that blocks the network. Keeping the pins close to
 * reality keeps those paths honest.
 *
 * Usage:
 *   bun scripts/check-spoofed-versions.ts          # check and report
 *   bun scripts/check-spoofed-versions.ts --update  # update source in-place
 */

import * as path from "node:path";
import { USER_AGENT } from "@oh-my-pi/pi-utils";

const REPO_ROOT = path.join(import.meta.dir, "..");
const SEMVER_RE = /(\d+\.\d+\.\d+)/;

interface VersionCheck {
	/** Human label for the report. */
	name: string;
	/** Repo-relative source file holding the pinned version. */
	file: string;
	/** Regex whose first group captures the pinned version in `file`. */
	sourcePattern: RegExp;
	/**
	 * Further pins in the same file that must move with the primary one. Codex
	 * reports a build version in its User-Agent that the identity contract
	 * requires to start with the query version, so bumping one alone ships a
	 * self-inconsistent client.
	 */
	companionPatterns?: RegExp[];
	/** Resolves the latest released version, or null when upstream is unreachable. */
	fetchLatest: () => Promise<string | null>;
}

/** Highest ZCode Desktop release linked from its install docs; ZCode publishes no release feed. */
async function fetchLatestZCodeDesktopVersion(): Promise<string | null> {
	try {
		const res = await fetch("https://zcode.z.ai/en/docs/install", { headers: { "User-Agent": USER_AGENT } });
		if (!res.ok) return null;
		const versions = Array.from((await res.text()).matchAll(/\/releases\/(\d+\.\d+\.\d+)\//g), match => match[1]);
		return versions.sort(Bun.semver.order).at(-1) ?? null;
	} catch {
		return null;
	}
}

/** Fetch the `latest` dist-tag version of an npm package. */
async function fetchLatestNpmVersion(pkg: string): Promise<string | null> {
	try {
		const res = await fetch(`https://registry.npmjs.org/${pkg}/latest`, {
			headers: { Accept: "application/json", "User-Agent": USER_AGENT },
		});
		if (!res.ok) return null;
		const data = (await res.json()) as { version?: string };
		return data.version ? (SEMVER_RE.exec(data.version)?.[1] ?? null) : null;
	} catch {
		return null;
	}
}

/**
 * Fetch a vendor document and pull the version out of it. Covers the clients
 * that publish no package: a channel pointer (Grok), an install script naming
 * the build it downloads (Cursor, Factory Droid), and update manifests
 * (Antigravity, Devin).
 */
async function fetchVersionFromText(url: string, pattern: RegExp): Promise<string | null> {
	try {
		const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
		if (!res.ok) return null;
		return pattern.exec(await res.text())?.[1] ?? null;
	} catch {
		return null;
	}
}

const checks: VersionCheck[] = [
	{
		name: "Codex",
		file: "packages/catalog/src/wire/codex.ts",
		sourcePattern: /CODEX_CLIENT_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		companionPatterns: [/CODEX_CLIENT_BUILD_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/],
		fetchLatest: () => fetchLatestNpmVersion("@openai/codex"),
	},
	{
		// `latest`, not `stable`: Anthropic gates new models on the newest release.
		name: "Claude Code",
		file: "packages/ai/src/providers/claude-code-fingerprint.ts",
		sourcePattern: /DEFAULT_CLAUDE_CODE_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		fetchLatest: () => fetchLatestNpmVersion("@anthropic-ai/claude-code"),
	},
	{
		name: "Cursor CLI",
		file: "packages/catalog/src/wire/cursor.ts",
		sourcePattern: /CURSOR_CLIENT_VERSION\s*=\s*"cli-([\w.-]+)"/,
		fetchLatest: () =>
			fetchVersionFromText(
				"https://cursor.com/install",
				/downloads\.cursor\.com\/lab\/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]{6,40})\//,
			),
	},
	{
		name: "Antigravity",
		file: "packages/catalog/src/wire/gemini-headers.ts",
		sourcePattern: /DEFAULT_ANTIGRAVITY_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		fetchLatest: () =>
			fetchVersionFromText(
				"https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml",
				/^\s*version\s*:\s*(\d+\.\d+\.\d+)\s*$/m,
			),
	},
	{
		name: "Antigravity CLI",
		file: "packages/catalog/src/wire/gemini-headers.ts",
		sourcePattern: /DEFAULT_ANTIGRAVITY_CLI_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		fetchLatest: () =>
			fetchVersionFromText(
				"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json",
				/"version"\s*:\s*"(\d+\.\d+\.\d+)"/,
			),
	},
	{
		name: "Devin CLI",
		file: "packages/catalog/src/wire/devin.ts",
		sourcePattern: /DEVIN_CLI_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		fetchLatest: () =>
			fetchVersionFromText("https://static.devin.ai/cli/current/manifest.json", /"version"\s*:\s*"(\d+\.\d+\.\d+)"/),
	},
	{
		// The install script pins the release it downloads; droid publishes no feed.
		name: "Factory Droid",
		file: "packages/catalog/src/wire/factory-droid.ts",
		sourcePattern: /FACTORY_DROID_CLIENT_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		fetchLatest: () => fetchVersionFromText("https://app.factory.ai/cli", /^VER="(\d+\.\d+\.\d+)"$/m),
	},
	{
		name: "ZCode Desktop",
		file: "packages/ai/src/registry/oauth/zai.ts",
		sourcePattern: /ZCODE_CLIENT_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/,
		fetchLatest: fetchLatestZCodeDesktopVersion,
	},
];

async function run() {
	const doUpdate = process.argv.includes("--update");
	let anyDrift = false;
	let anyChecked = false;

	for (const check of checks) {
		const file = path.join(REPO_ROOT, check.file);
		const source = await Bun.file(file).text();
		const match = check.sourcePattern.exec(source);
		if (!match?.[1]) {
			console.error(`[WARN] Could not extract current ${check.name} version from ${check.file}`);
			continue;
		}

		const current = match[1];
		const latest = await check.fetchLatest();
		if (!latest) {
			console.error(`[FAIL] Could not fetch latest ${check.name} version`);
			continue;
		}

		anyChecked = true;
		if (current === latest) {
			console.log(`[OK]   ${check.name}: ${current} (up to date)`);
			continue;
		}

		console.log(`[DRIFT] ${check.name}: ${current} -> ${latest}`);
		anyDrift = true;
		if (doUpdate) {
			let updated = source.replace(match[0], match[0].replace(current, latest));
			for (const pattern of check.companionPatterns ?? []) {
				const companion = pattern.exec(updated);
				if (!companion?.[1]) {
					console.error(`[WARN] Could not extract companion pin in ${check.file}`);
					continue;
				}
				updated = updated.replace(companion[0], companion[0].replace(companion[1], latest));
			}
			await Bun.write(file, updated);
			console.log(`       Updated ${check.file}`);
		}
	}

	if (!anyChecked) {
		console.error("\nNo version checks succeeded. Cannot verify freshness.");
		process.exit(1);
	}

	if (anyDrift && !doUpdate) {
		console.log("\nRun with --update to apply version bumps.");
		process.exit(1);
	}
}

run();
