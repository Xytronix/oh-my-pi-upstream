import * as path from "node:path";

export interface CanonicalProjectInput {
	host?: string;
	cwd?: string | null;
	gitRoot?: string | null;
	gitRemote?: string | null;
	project?: string | null;
	filePath?: string | null;
}

export interface CanonicalProject {
	id: string | null;
	name: string | null;
	cwd: string | null;
	gitRoot: string | null;
	gitRemote: string | null;
}

/** Absolute factual paths only. Session directory encodings are lossy, not paths. */
function absolutePath(value: string | null | undefined): string | null {
	if (!value?.trim() || /[\u0000-\u001f]/u.test(value)) return null;
	let candidate = value.trim();
	if (candidate.startsWith("file://")) {
		try {
			const url = new URL(candidate);
			candidate = decodeURIComponent(url.pathname);
			if (url.hostname && url.hostname !== "localhost") candidate = `//${url.hostname}${candidate}`;
			else if (/^\/[A-Za-z]:\//u.test(candidate)) candidate = candidate.slice(1);
		} catch {
			return null;
		}
	}
	if (/[\u0000-\u001f]/u.test(candidate)) return null;
	if (/^[A-Za-z]:[/\\]/u.test(candidate) || /^[/\\]{2}[^/\\]/u.test(candidate)) {
		const normalized = path.win32
			.normalize(candidate)
			.replaceAll("\\", "/")
			.replace(/^([a-z]):/u, (_, drive: string) => `${drive.toUpperCase()}:`);
		return /^[A-Z]:\/$/u.test(normalized) ? normalized : normalized.replace(/\/$/u, "");
	}
	if (!candidate.startsWith("/")) return null;
	const normalized = path.posix.normalize(candidate);
	return normalized === "/" ? normalized : normalized.replace(/\/$/u, "");
}

/** Transport-independent identity; credentials, URL queries and fragments are never retained. */
function remoteIdentity(value: string | null | undefined): string | null {
	if (!value?.trim() || /[\u0000-\u0020]/u.test(value.trim())) return null;
	let candidate = value.trim();
	// git@host:owner/repo and host:owner/repo are the SCP form, not Windows paths.
	if (!candidate.includes("://")) {
		if (/^[A-Za-z]:[/\\]/u.test(candidate)) return null;
		const scp = /^(?:[^/@:]+@)?([^/:]+):(.+)$/u.exec(candidate);
		if (!scp) return null;
		candidate = `ssh://${scp[1]}/${scp[2]}`;
	}
	try {
		const url = new URL(candidate);
		if (!["https:", "http:", "ssh:", "git:", "git+ssh:"].includes(url.protocol) || !url.hostname) return null;
		const host = url.hostname.toLowerCase();
		const port =
			url.port &&
			!(url.port === "22" && ["ssh:", "git+ssh:"].includes(url.protocol)) &&
			!(url.port === "9418" && url.protocol === "git:")
				? `:${url.port}`
				: "";
		let repository = path.posix
			.normalize(decodeURI(url.pathname))
			.replace(/^\/+|\/+$/gu, "")
			.replace(/\.git$/iu, "");
		if (!repository || repository === "." || repository.startsWith("../") || /[\u0000-\u001f]/u.test(repository))
			return null;
		// GitHub documents owner/repository names as case-insensitive. Other hosts may be case-sensitive.
		if (host === "github.com") repository = repository.toLowerCase();
		return `${host}${port}/${repository}`;
	} catch {
		return null;
	}
}

function factualFilePath(value: string | null | undefined): string | null {
	const candidate = absolutePath(value);
	if (!candidate) return null;
	// AV's file_path often names a transcript/archive, not its working directory.
	// The storage location (including --cwd--/-home-relative/hashed folders) cannot recover cwd.
	if (
		/\.(?:jsonl?|ndjson|sqlite3?|db|gz|zst)$/iu.test(candidate) ||
		/(?:^|\/)\.(?:omp|pi|claude|codex)\/(?:agent\/)?(?:sessions|projects)(?:\/|$)/u.test(candidate)
	)
		return null;
	return candidate;
}

/**
 * Remote repositories merge across hosts, worktrees and paths. Without a remote,
 * the actual git root (then cwd) is host-scoped. Never reverse the session writer's
 * ambiguous hyphen encoding or infer a project from a display name/virtual key.
 */
export function canonicalProject(input: CanonicalProjectInput): CanonicalProject {
	const cwd = absolutePath(input.cwd) ?? absolutePath(input.project) ?? factualFilePath(input.filePath);
	const gitRoot = absolutePath(input.gitRoot);
	const gitRemote = remoteIdentity(input.gitRemote);
	const projectPath = gitRoot ?? cwd;
	const host = input.host?.trim().toLowerCase() || "local";
	const pathIdentity =
		projectPath && (/^[A-Za-z]:\//u.test(projectPath) || projectPath.startsWith("//"))
			? projectPath.toLowerCase()
			: projectPath;
	return {
		id: gitRemote ? `git:${gitRemote}` : pathIdentity ? `path:${encodeURIComponent(host)}:${pathIdentity}` : null,
		name: gitRemote
			? gitRemote.slice(gitRemote.lastIndexOf("/") + 1)
			: projectPath
				? path.posix.basename(projectPath) || projectPath
				: null,
		cwd,
		gitRoot,
		gitRemote: gitRemote ? `https://${gitRemote}` : null,
	};
}

/**
 * Exact remote branch of resolveInferenceProjectId's existing header protocol.
 * Unlike canonical GitHub identity, this wire hash preserves repository case.
 * Cached/root-commit/non-VCS identities must be supplied as observed metadata.
 */
export function inferenceProjectIdForRemote(remote: string | null | undefined): string | null {
	if (!remote) return null;
	const parsed = URL.parse(remote);
	let host: string | undefined;
	let name: string | undefined;
	if (parsed && parsed.protocol !== "file:") {
		host = parsed.hostname;
		name = parsed.pathname;
	} else if (!parsed) {
		const scp = remote.match(/^([^@/:]+@)?([^/:]+):(.+)$/u);
		host = scp?.[2];
		name = scp?.[3];
	}
	const pathname = name
		?.replace(/^\/+/u, "")
		.replace(/\.git\/?$/u, "")
		.replace(/\/+$/u, "");
	return host && pathname
		? new Bun.CryptoHasher("sha1").update(`git-remote:${host.toLowerCase()}/${pathname}`).digest("hex")
		: null;
}
