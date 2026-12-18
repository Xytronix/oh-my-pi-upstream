import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fetchBuild,
	OMP_BUILD,
	parseBuildAnswer,
	resolveBuildHost,
} from "../packages/coding-agent/src/cli/build-service";
import { writeForkBuildIndex } from "./fork-build-index";

test("Pages answers round-trip and only a release signed by the pinned key is accepted", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-pages-"));
	try {
		const keyFile = join(dir, "test.pem");
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		await Bun.write(keyFile, keys.privateKey.export({ format: "pem", type: "pkcs8" }));
		const trustedKeys = [keys.publicKey.export({ format: "pem", type: "spki" }).toString()];
		const version = "19.7.1-xy.10";
		const out = join(dir, "pages");
		const repo = "Xytronix/oh-my-pi-upstream";
		const options = { version, repo, commit: "a".repeat(40), binaries: dir, out, keyFile };
		const host = resolveBuildHost("win32", "x64", false);
		const name = OMP_BUILD.fileName(host, version);
		const bytes = "windows release";
		await Bun.write(join(dir, name), bytes);
		await Bun.write(join(dir, "omp-linux-musl-arm64"), "linux release");
		await expect(writeForkBuildIndex(options)).rejects.toThrow("does not verify");
		await writeForkBuildIndex(options, trustedKeys);
		const file = { name, size: bytes.length, sha256: Bun.SHA256.hash(bytes, "hex") };
		const download = `https://github.com/${repo}/releases/download/v${version}/omp-windows-x64.exe`;
		for (const path of ["latest", `versions/${version}`]) {
			const body = await Bun.file(join(out, "api/products/omp", path, host.target)).json();
			expect(parseBuildAnswer(body, OMP_BUILD, host)).toEqual({ version, file, download, patch: undefined });
		}
		const product = { ...OMP_BUILD, trustedKeys, defaultOrigin: "https://pages.test" };
		const check = () =>
			fetchBuild(
				{ channel: "stable" },
				{
					product,
					host,
					fetchImpl: async input => {
						const url = new URL(String(input));
						const path = url.pathname.slice(
							url.pathname.indexOf("/api/") >= 0 ? url.pathname.indexOf("/api/") : url.pathname.indexOf("/web/"),
						);
						return new Response(Bun.file(join(out, path)));
					},
				},
			);
		expect((await check()).file).toEqual(file);
		const manifest = join(out, "web/omp", version, "omp-build-manifest.txt");
		const signed = await Bun.file(manifest).text();
		expect(signed).toContain(`source ${repo}@${options.commit}\n`);
		await Bun.write(manifest, signed.replace("stable", "canary"));
		await expect(check()).rejects.toThrow("does not verify");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
