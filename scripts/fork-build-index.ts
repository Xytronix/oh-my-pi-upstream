#!/usr/bin/env bun
import { createPrivateKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	type BuildManifestFile,
	buildManifestFileNames,
	buildManifestMessage,
	encodeBuildManifest,
	FLEET_RELEASE_KEYS,
	verifyBuildManifest,
} from "../packages/coding-agent/src/cli/build-manifest";
import { isBuildVersion, OMP_BUILD, resolveBuildHost } from "../packages/coding-agent/src/cli/build-service";

interface IndexOptions {
	version: string;
	repo: string;
	commit: string;
	binaries: string;
	out: string;
	keyFile: string;
}

/** Add a signed release to an existing Pages tree, preserving other versions and targets. */
export async function writeForkBuildIndex(
	options: IndexOptions,
	trustedKeys: readonly string[] = FLEET_RELEASE_KEYS,
): Promise<void> {
	const { version, repo, commit, binaries, out, keyFile } = options;
	if (!isBuildVersion(version)) throw new Error("Invalid release version");
	if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error("Expected a GitHub owner/repo");
	if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Expected a full fork commit SHA");
	const key = createPrivateKey(await readFile(keyFile));
	const names = new Set(await readdir(binaries));
	const files: BuildManifestFile[] = [];
	for (const platform of ["linux", "darwin", "win32"] as const) {
		for (const arch of ["arm64", "x64"]) {
			for (const musl of platform === "linux" ? [false, true] : [false]) {
				const host = resolveBuildHost(platform, arch, musl);
				const name = OMP_BUILD.fileName(host, version);
				if (!names.has(name)) continue;
				const hash = new Bun.SHA256();
				let size = 0;
				for await (const chunk of createReadStream(join(binaries, name))) {
					hash.update(chunk);
					size += chunk.byteLength;
				}
				files.push({ name, target: host.target, size, sha256: hash.digest("hex") });
			}
		}
	}
	if (!files.length) throw new Error(`No release binaries found in ${binaries}`);
	const product = OMP_BUILD.id;
	const manifest = encodeBuildManifest({
		product,
		version,
		channel: "stable",
		source: `${repo}@${commit}`,
		files,
	});
	const signature = sign("sha256", buildManifestMessage(manifest), key);
	verifyBuildManifest(manifest, signature, trustedKeys);
	const web = join(out, "web", product, version);
	const paths = buildManifestFileNames(product);
	await Bun.write(join(web, paths.manifest), manifest);
	await Bun.write(join(web, paths.signature), signature);
	await Bun.write(join(out, ".nojekyll"), "");
	const api = join(out, "api/products", product);
	for (const { target, ...file } of files) {
		const download = `https://github.com/${repo}/releases/download/v${version}/${file.name}`;
		const body = JSON.stringify({ build: { version }, file, download });
		await Bun.write(join(api, "versions", version, target), body);
		await Bun.write(join(api, "latest", target), body);
	}
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			version: { type: "string" },
			repo: { type: "string" },
			commit: { type: "string" },
			binaries: { type: "string" },
			out: { type: "string" },
			key: { type: "string" },
		},
	});
	const { version, repo, commit, binaries, out } = values;
	const keyFile = values.key ?? Bun.env.OMP_RELEASE_KEY_FILE;
	if (!keyFile) throw new Error("Set OMP_RELEASE_KEY_FILE or pass --key <path>");
	if (!version || !repo || !commit || !binaries || !out)
		throw new Error("Required: --version <version> --repo <owner/repo> --commit <sha> --binaries <dir> --out <dir>");
	await writeForkBuildIndex({ version, repo, commit, binaries, out, keyFile });
}
