import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

async function identityCommand(
	command: string[],
	cwd: string,
	env?: Record<string, string | undefined>,
): Promise<string | undefined> {
	try {
		const process = Bun.spawn(command, {
			cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			signal: AbortSignal.timeout(5_000),
		});
		const [exitCode, text] = await Promise.all([process.exited, new Response(process.stdout).text()]);
		return exitCode === 0 ? text.trim() : undefined;
	} catch {
		return undefined;
	}
}

async function cachedIdentity(store: string): Promise<string | undefined> {
	try {
		return (await Bun.file(path.join(store, "opencode")).text()).trim() || undefined;
	} catch {
		return undefined;
	}
}

/** OpenCode v2 project identity, read-only: never creates its VCS identity cache. */
export async function resolveInferenceProjectId(cwd: string): Promise<string | undefined> {
	const directory = path.resolve(cwd);
	let current = directory;
	try {
		for (;;) {
			if (fs.existsSync(path.join(current, ".git"))) {
				const repo = vcs.git(current);
				if (!repo) break;
				const info = repo.info();
				const origin = await identityCommand(["git", "remote", "get-url", "origin"], info.repoRoot);
				if (origin) {
					let host: string | undefined;
					let name: string | undefined;
					const parsed = URL.parse(origin);
					if (parsed && parsed.protocol !== "file:") {
						host = parsed.hostname;
						name = parsed.pathname;
					} else if (!parsed) {
						const scp = origin.match(/^([^@/:]+@)?([^/:]+):(.+)$/);
						host = scp?.[2];
						name = scp?.[3];
					}
					const pathname = name
						?.replace(/^\/+/, "")
						.replace(/\.git\/?$/, "")
						.replace(/\/+$/, "");
					if (host && pathname) {
						return new Bun.CryptoHasher("sha1")
							.update(`git-remote:${host.toLowerCase()}/${pathname}`)
							.digest("hex");
					}
				}
				const cached = await cachedIdentity(info.commonDir);
				if (cached) return cached;
				// A real unborn repository has no root commit; lookup failures in a
				// repository with HEAD must not masquerade as the global project.
				if (!(await repo.headSha())) return "global";
				const roots = await identityCommand(["git", "rev-list", "--max-parents=0", "HEAD"], info.repoRoot);
				return roots
					?.split("\n")
					.map(item => item.trim())
					.filter(Boolean)
					.sort()[0];
			}
			if (fs.existsSync(path.join(current, ".hg"))) {
				const cached = await cachedIdentity(path.join(current, ".hg"));
				if (cached) return cached;
				const roots = await identityCommand(["hg", "log", "-r", "roots(all())", "-T", "{node}\n"], current, {
					...Bun.env,
					HGPLAIN: "1",
				});
				return roots === undefined
					? undefined
					: (roots
							.split("\n")
							.map(item => item.trim())
							.filter(Boolean)
							.sort()[0] ?? "global");
			}
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
		}
		return new Bun.CryptoHasher("sha1").update(`directory:${directory}`).digest("hex");
	} catch {
		return undefined;
	}
}
