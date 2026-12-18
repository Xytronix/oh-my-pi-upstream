import { describe, expect, it } from "bun:test";
import { canonicalProject, inferenceProjectIdForRemote } from "../src/sources/projects";

describe("canonical project identity", () => {
	it("merges HTTPS, SSH and SCP remotes across Linux, macOS, Windows and worktrees", () => {
		const projects = [
			canonicalProject({
				host: "local",
				cwd: "/work/App",
				gitRoot: "/work/App",
				gitRemote: "https://user:secret@GitHub.COM/Owner/App.git/?token=secret#readme",
			}),
			canonicalProject({
				host: "Mac",
				cwd: "/Users/dev/App/.worktrees/feature",
				gitRoot: "/Users/dev/App/.worktrees/feature",
				gitRemote: "git@github.com:owner/app.git",
			}),
			canonicalProject({
				host: "WINDOWS",
				cwd: "C:\\Users\\dev\\App\\packages\\stats",
				gitRoot: "C:\\Users\\dev\\App",
				gitRemote: "ssh://git@GITHUB.com:22/OWNER/APP.git/",
			}),
		];
		expect(projects.map(project => project.id)).toEqual(Array(3).fill("git:github.com/owner/app"));
		expect(projects.map(project => project.gitRemote)).toEqual(Array(3).fill("https://github.com/owner/app"));
		expect(projects[0]?.name).toBe("app");
		expect(projects[1]?.cwd).toBe("/Users/dev/App/.worktrees/feature");
		expect(projects[2]?.cwd).toBe("C:/Users/dev/App/packages/stats");
		expect(JSON.stringify(projects)).not.toContain("secret");
	});

	it("preserves repository path case except documented GitHub case-insensitivity", () => {
		const upper = canonicalProject({ gitRemote: "git@GITLAB.example:Team/Repo.git" });
		const lower = canonicalProject({ gitRemote: "https://gitlab.example/team/repo" });
		expect(upper.id).toBe("git:gitlab.example/Team/Repo");
		expect(upper.id).not.toBe(lower.id);
		expect(canonicalProject({ gitRemote: "ssh://git@gitlab.example:2222/Team/Repo.git" }).id).toBe(
			"git:gitlab.example:2222/Team/Repo",
		);
		expect(canonicalProject({ gitRemote: upper.gitRemote }).id).toBe(upper.id);
	});

	it("prefers the actual git root to cwd without rewriting the checkout path", () => {
		const project = canonicalProject({
			host: "Farm",
			cwd: "/srv/app/packages/stats/../stats/",
			gitRoot: "/srv/app/",
			project: "/wrong",
		});
		expect(project).toEqual({
			id: "path:farm:/srv/app",
			name: "app",
			cwd: "/srv/app/packages/stats",
			gitRoot: "/srv/app",
			gitRemote: null,
		});
		expect(
			canonicalProject({ host: "farm", gitRoot: "/srv/app", gitRemote: "https://git.example/Team/Repo" }).id,
		).toBe("git:git.example/Team/Repo");
	});

	it("keeps path-only identities host-scoped while normalizing the host", () => {
		const linux = canonicalProject({ host: "FARM", cwd: "/work/project" });
		expect(linux.id).toBe(canonicalProject({ host: "farm", cwd: "/work/project/" }).id);
		expect(linux.id).not.toBe(canonicalProject({ host: "business", cwd: "/work/project" }).id);
		expect(canonicalProject({ host: "farm", cwd: "/work/Project" }).id).not.toBe(linux.id);
	});

	it("normalizes Windows drive and UNC paths without assuming macOS case folding", () => {
		const windows = canonicalProject({ host: "windows", cwd: "c:\\Work\\Repo\\src\\..\\" });
		expect(windows.cwd).toBe("C:/Work/Repo");
		expect(windows.id).toBe(canonicalProject({ host: "WINDOWS", cwd: "C:/work/repo" }).id);
		expect(canonicalProject({ host: "windows", cwd: "C:\\" }).cwd).toBe("C:/");
		expect(canonicalProject({ host: "windows", cwd: "\\\\SERVER\\Share\\Repo\\" }).id).toBe(
			"path:windows://server/share/repo",
		);
		expect(canonicalProject({ host: "mac", cwd: "/Users/dev/Repo" }).id).not.toBe(
			canonicalProject({ host: "mac", cwd: "/Users/dev/repo" }).id,
		);
	});

	it("uses factual AV project paths and file URLs without guessing from display names", () => {
		expect(canonicalProject({ host: "mac", project: "file:///Users/dev/My%20Project/" }).cwd).toBe(
			"/Users/dev/My Project",
		);
		expect(canonicalProject({ host: "windows", cwd: "file:///C:/Work/My%20Project" }).cwd).toBe("C:/Work/My Project");
		expect(canonicalProject({ host: "farm", filePath: "/srv/factual-project/" }).cwd).toBe("/srv/factual-project");
		expect(canonicalProject({ project: "friendly repository label" }).id).toBeNull();
		expect(canonicalProject({ project: "a".repeat(40) }).id).toBeNull();
		expect(canonicalProject({ cwd: "file:///tmp/%00bad" }).id).toBeNull();
	});

	it("does not reverse lossy legacy, home-relative, temporary or hashed session folders", () => {
		for (const encoded of [
			"--work-my-project--",
			"--work--pi--",
			"-my-project",
			"-tmp-my-project",
			`home-project-${"a".repeat(64)}`,
		]) {
			expect(canonicalProject({ project: encoded })).toEqual({
				id: null,
				name: null,
				cwd: null,
				gitRoot: null,
				gitRemote: null,
			});
			expect(
				canonicalProject({ filePath: `/home/dev/.omp/agent/sessions/${encoded}/1700000000000_uuid.jsonl` }).id,
			).toBeNull();
		}
		expect(
			canonicalProject({ cwd: "/actual/my-project", filePath: "/archive/--work-my-project--/session.jsonl" }).cwd,
		).toBe("/actual/my-project");
	});

	it("keeps a completely unknown project unknown and rejects local git remotes as shared identities", () => {
		expect(canonicalProject({})).toEqual({ id: null, name: null, cwd: null, gitRoot: null, gitRemote: null });
		expect(canonicalProject({ gitRemote: "/srv/git/repo.git", cwd: "/srv/repo", host: "farm" }).id).toBe(
			"path:farm:/srv/repo",
		);
		expect(canonicalProject({ gitRemote: "file:///srv/git/repo.git" }).id).toBeNull();
	});

	it("matches the existing inference-project remote hash without canonical case folding", () => {
		const expected = new Bun.CryptoHasher("sha1").update("git-remote:github.com/Owner/App").digest("hex");
		expect(inferenceProjectIdForRemote("git@GitHub.COM:Owner/App.git")).toBe(expected);
		expect(inferenceProjectIdForRemote("ssh://git@github.com:2222/Owner/App.git/")).toBe(expected);
		expect(inferenceProjectIdForRemote("https://github.com/owner/app.git")).not.toBe(expected);
		expect(inferenceProjectIdForRemote("file:///repo.git")).toBeNull();
	});
});
