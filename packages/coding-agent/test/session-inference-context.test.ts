import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as projectIdentity from "@oh-my-pi/pi-coding-agent/session/inference-project";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

async function git(cwd: string, ...args: string[]): Promise<string> {
	const process = Bun.spawn(["git", "-C", cwd, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...Bun.env,
			GIT_AUTHOR_NAME: "Inference Test",
			GIT_AUTHOR_EMAIL: "inference@example.invalid",
			GIT_COMMITTER_NAME: "Inference Test",
			GIT_COMMITTER_EMAIL: "inference@example.invalid",
			GIT_AUTHOR_DATE: "2026-10-14T00:00:00Z",
			GIT_COMMITTER_DATE: "2026-10-14T00:00:00Z",
		},
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		process.exited,
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
	return stdout.trim();
}

afterEach(() => vi.restoreAllMocks());

describe("authoritative inference conversation provenance", () => {
	it("keeps a non-VCS project stable across dispatch and resume without provider/cache identities", async () => {
		using directory = TempDir.createSync("@omp-inference-context-");
		const manager = SessionManager.create(directory.path(), directory.join("sessions"));
		const lookups = vi.spyOn(projectIdentity, "resolveInferenceProjectId");
		manager.appendMessage({ role: "user", content: "actual conversation", timestamp: 1 });
		const header = manager.getHeader()!;
		header.providerPromptCacheKey = "unrelated-provider-cache";
		header.taskPromptCacheKey = "unrelated-sibling-cache";
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const first = await manager.getInferenceSessionContext();
		expect(first.id).toBe(manager.getSessionId());
		expect(first.id).not.toBe(header.providerPromptCacheKey);
		expect(first.id).not.toBe(header.taskPromptCacheKey);
		expect(first.projectId).toMatch(/^[a-f0-9]{40}$/);
		expect(first.projectId).not.toBe("global");
		expect(first.parentId).toBeUndefined();
		expect(first.forkSessionId).toBeUndefined();
		expect(await manager.getInferenceSessionContext()).toBe(first);
		expect(lookups).toHaveBeenCalledTimes(1);
		await manager.close();

		const resumed = await SessionManager.open(file, directory.join("sessions"), undefined, {
			suppressBreadcrumb: true,
		});
		try {
			expect(await resumed.getInferenceSessionContext()).toEqual(first);
			expect(lookups).toHaveBeenCalledTimes(1);
		} finally {
			await resumed.close();
		}
	});

	it.each(["absolute", "relative", "id"])(
		"resolves a %s parent reference across parent relocation and resume",
		async reference => {
			using directory = TempDir.createSync("@omp-inference-parent-");
			const sessions = directory.join("sessions");
			const parent = SessionManager.create(directory.path(), sessions);
			parent.appendMessage({ role: "user", content: "parent", timestamp: 1 });
			await parent.ensureOnDisk();
			const parentFile = parent.getSessionFile()!;
			const parentId = parent.getSessionId();
			await parent.close();
			const parentReference =
				reference === "relative"
					? path.relative(process.cwd(), parentFile)
					: reference === "id"
						? parentId
						: parentFile;
			const child = SessionManager.create(directory.path(), sessions);
			await child.newSession({ parentSession: parentReference });
			child.appendMessage({ role: "user", content: "child", timestamp: 2 });
			const childFile = child.getSessionFile()!;
			const before = await child.getInferenceSessionContext();
			expect(before.parentId).toBe(parentId);
			expect(before.parentId).not.toBe(parentFile);
			expect(before.forkSessionId).toBeUndefined();
			await child.close();
			await fs.rename(parentFile, directory.join("relocated-parent.jsonl"));
			const resumed = await SessionManager.open(childFile, sessions, undefined, { suppressBreadcrumb: true });
			try {
				expect(await resumed.getInferenceSessionContext()).toEqual(before);
			} finally {
				await resumed.close();
			}
		},
	);

	it("omits an unresolved relative parent journal instead of emitting its path as an ID", async () => {
		using directory = TempDir.createSync("@omp-inference-missing-parent-");
		const manager = SessionManager.inMemory(directory.path());
		const parentReference = path.relative(process.cwd(), directory.join("missing-parent.jsonl"));
		await manager.newSession({ parentSession: parentReference });
		expect((await manager.getInferenceSessionContext()).parentId).toBeUndefined();
	});

	it("records a full fork's source without copying the source's spawned parent", async () => {
		using directory = TempDir.createSync("@omp-inference-fork-");
		const source = SessionManager.create(directory.path(), directory.join("sessions"));
		const parent = SessionManager.inMemory(directory.path());
		source.appendMessage({ role: "user", content: "source", timestamp: 1 });
		await source.ensureOnDisk();
		const sourceContext = await source.getInferenceSessionContext(parent.getSessionId());
		const sourceFile = source.getSessionFile()!;
		await source.close();
		const fork = await SessionManager.forkFrom(sourceFile, directory.path(), directory.join("forks"), undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
		});
		const forkFile = fork.getSessionFile()!;
		const context = await fork.getInferenceSessionContext();
		expect(context).toEqual({
			id: fork.getSessionId(),
			forkSessionId: sourceContext.id,
			projectId: sourceContext.projectId,
		});
		expect(context.id).not.toBe(sourceContext.id);
		await fork.close();
		const resumed = await SessionManager.open(forkFile, directory.join("forks"), undefined, {
			suppressBreadcrumb: true,
		});
		try {
			expect(await resumed.getInferenceSessionContext()).toEqual(context);
		} finally {
			await resumed.close();
		}
	});

	it("records entry-point forks and in-memory persisted copies as forks, not spawned children", async () => {
		using directory = TempDir.createSync("@omp-inference-entry-fork-");
		const source = SessionManager.inMemory(directory.path());
		const parent = SessionManager.inMemory(directory.path());
		const leaf = source.appendMessage({ role: "user", content: "source", timestamp: 1 });
		const original = await source.getInferenceSessionContext(parent.getSessionId());
		const copy = await source.persistCopy({ sessionDir: directory.join("copies"), suppressBreadcrumb: true });
		try {
			expect(await copy.getInferenceSessionContext()).toEqual({
				id: copy.getSessionId(),
				forkSessionId: original.id,
				projectId: original.projectId,
			});
		} finally {
			await copy.close();
		}
		source.createBranchedSession(leaf);
		expect(await source.getInferenceSessionContext()).toEqual({
			id: source.getSessionId(),
			forkSessionId: original.id,
			projectId: original.projectId,
		});
	});
});

describe("OpenCode v2 project identity", () => {
	it("distinguishes non-VCS directories while normalizing the same absolute directory", async () => {
		using directory = TempDir.createSync("@omp-inference-directory-");
		await fs.mkdir(directory.join("child"));
		const first = await projectIdentity.resolveInferenceProjectId(directory.path());
		expect(await projectIdentity.resolveInferenceProjectId(directory.join("child", ".."))).toBe(first);
		expect(await projectIdentity.resolveInferenceProjectId(directory.join("child"))).not.toBe(first);
	});

	it.each([
		"https://GitHub.COM/anomalyco/opencode.git/",
		"git@GITHUB.com:anomalyco/opencode.git",
		"ssh://git@github.com/anomalyco/opencode.git",
	])("uses the normalized origin over a pre-existing VCS identity cache: %s", async origin => {
		using directory = TempDir.createSync("@omp-inference-origin-");
		await git(directory.path(), "init", "--quiet");
		await git(directory.path(), "remote", "add", "origin", origin);
		await Bun.write(directory.join(".git", "opencode"), "existing-cached-project\n");
		// SHA-1 golden vector for the v2 normalized remote identity contract.
		expect(await projectIdentity.resolveInferenceProjectId(directory.path())).toBe(
			"012780c4098d08caa4ea8c479ed0a4690489f38d",
		);
		expect(await Bun.file(directory.join(".git", "opencode")).text()).toBe("existing-cached-project\n");
	});

	it("uses the real root commit for Git without a remote and creates no OpenCode cache", async () => {
		using directory = TempDir.createSync("@omp-inference-root-");
		await git(directory.path(), "init", "--quiet");
		await git(directory.path(), "commit", "--allow-empty", "--quiet", "-m", "root");
		const root = await git(directory.path(), "rev-parse", "HEAD");
		await git(directory.path(), "commit", "--allow-empty", "--quiet", "-m", "child");
		expect(await projectIdentity.resolveInferenceProjectId(directory.path())).toBe(root);
		expect(await Bun.file(directory.join(".git", "opencode")).exists()).toBe(false);
	});

	it("reads the existing common-directory identity for a linked Git worktree", async () => {
		using directory = TempDir.createSync("@omp-inference-common-");
		const repository = directory.join("repository");
		const worktree = directory.join("worktree");
		await fs.mkdir(repository);
		await git(repository, "init", "--quiet");
		await git(repository, "commit", "--allow-empty", "--quiet", "-m", "root");
		await Bun.write(path.join(repository, ".git", "opencode"), "existing-common-project\n");
		await git(repository, "worktree", "add", "--detach", worktree);
		expect(await projectIdentity.resolveInferenceProjectId(worktree)).toBe("existing-common-project");
		expect(await Bun.file(path.join(repository, ".git", "opencode")).text()).toBe("existing-common-project\n");
	});

	it("uses global only for a genuine unborn Git project without an origin or cache", async () => {
		using directory = TempDir.createSync("@omp-inference-unborn-");
		await git(directory.path(), "init", "--quiet");
		expect(await projectIdentity.resolveInferenceProjectId(directory.path())).toBe("global");
		expect(await Bun.file(directory.join(".git", "opencode")).exists()).toBe(false);
	});

	it("ignores file origins and reads a nearest Mercurial cache without invoking VCS commands", async () => {
		using directory = TempDir.createSync("@omp-inference-nearest-");
		await git(directory.path(), "init", "--quiet");
		await git(directory.path(), "remote", "add", "origin", "file:///tmp/source.git");
		await Bun.write(directory.join(".git", "opencode"), "git-project\n");
		expect(await projectIdentity.resolveInferenceProjectId(directory.path())).toBe("git-project");
		const mercurial = directory.join("nested");
		await fs.mkdir(path.join(mercurial, ".hg"), { recursive: true });
		await Bun.write(path.join(mercurial, ".hg", "opencode"), "mercurial-project\n");
		const spawn = vi.spyOn(Bun, "spawn");
		expect(await projectIdentity.resolveInferenceProjectId(mercurial)).toBe("mercurial-project");
		expect(spawn).not.toHaveBeenCalled();
	});
});
