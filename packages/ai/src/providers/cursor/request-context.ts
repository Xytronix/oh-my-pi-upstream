import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	CustomSubagent,
	GitRepoInfo,
	LsDirectoryTreeNode,
	RequestContextEnv,
	SkillDescriptor,
	SkillOptions,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";

const TREE_DEPTH = 3;
const TREE_NODE_BUDGET = 200;
const MAX_SKILLS = 50;
const MAX_AGENTS = 50;
const MAX_MARKDOWN_BYTES = 64 * 1024;
const MAX_PROMPT_CHARS = 16_384;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_STATUS_CHARS = 32_000;
const GIT_TIMEOUT_MS = 2_000;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".omp"]);
const AGENT_EXTENSIONS = new Set([".md", ".mdc", ".markdown"]);
/** `agent.v1.PackageType`: project skill vs user skill. */
const PACKAGE_CURSOR_PROJECT = 1;
const PACKAGE_CURSOR_PERSONAL = 2;

export interface CursorWorkspaceContext {
	env: RequestContextEnv;
	gitRepos: GitRepoInfo[];
	projectLayouts: LsDirectoryTreeNode[];
	skillOptions: SkillOptions;
	customSubagents: CustomSubagent[];
}

/**
 * Workspace facts Cursor rebuilds the model prompt from.
 *
 * `RequestContext` has no `env_info_complete` / `git_repo_info_complete` /
 * `agent_skills_info_complete` fields — those live on a separate partial-context
 * cache. Filling `env`, `gitRepos`, `projectLayouts`, `skillOptions`, and
 * `customSubagents` is what stops the server from treating the client as an
 * old IDE that left them blank.
 *
 * Discovery failures degrade to empty lists. This must not throw: a throw
 * strands the exec id the server is waiting on.
 */
export async function buildCursorWorkspaceContext(cwd: string | undefined): Promise<CursorWorkspaceContext> {
	const workspace = await resolveWorkspace(cwd);
	const env = buildEnv(workspace);
	if (!workspace) {
		return { env, gitRepos: [], projectLayouts: [], skillOptions: { skillDescriptors: [] }, customSubagents: [] };
	}
	const [gitRepos, projectLayouts, discovered] = await Promise.all([
		loadGitRepos(workspace).catch(() => [] as GitRepoInfo[]),
		loadProjectLayout(workspace).catch(() => [] as LsDirectoryTreeNode[]),
		loadSkillsAndAgents(workspace).catch(() => ({
			skills: [] as SkillDescriptor[],
			agents: [] as CustomSubagent[],
		})),
	]);
	return {
		env,
		gitRepos,
		projectLayouts,
		skillOptions: { skillDescriptors: discovered.skills },
		customSubagents: discovered.agents,
	};
}

/** Drop userinfo so a token embedded in an origin URL is not sent to Cursor. */
export function sanitizeGitRemoteUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) {
			parsed.username = "";
			parsed.password = "";
		}
		return parsed.toString();
	} catch {
		return trimmed.replace(/\/\/(?:[^/@\s]+)(?::[^/@\s]*)?@/g, "//");
	}
}

function buildEnv(workspace: string | undefined): RequestContextEnv {
	return {
		osVersion: `${os.platform()} ${os.release()}`,
		workspacePaths: workspace ? [workspace] : [],
		shell: process.env.SHELL || (process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh"),
		sandboxEnabled: false,
		terminalsFolder: "",
		agentSharedNotesFolder: "",
		agentConversationNotesFolder: "",
		timeZone: timeZone(),
		projectFolder: workspace ?? "",
		agentTranscriptsFolder: "",
	};
}

function timeZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
	} catch {
		return "";
	}
}

async function resolveWorkspace(cwd: string | undefined): Promise<string | undefined> {
	if (!cwd?.trim()) return undefined;
	const resolved = path.resolve(cwd);
	try {
		const stat = await fs.stat(resolved);
		if (!stat.isDirectory()) return undefined;
		return await fs.realpath(resolved);
	} catch {
		return undefined;
	}
}

async function loadGitRepos(cwd: string): Promise<GitRepoInfo[]> {
	const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (!inside || inside.code !== 0 || inside.stdout.trim() !== "true") return [];
	const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	const repoPath = top && top.code === 0 && top.stdout.trim() ? top.stdout.trim() : cwd;
	const [status, branch, remote] = await Promise.all([
		runGit(repoPath, ["status", "--short"]),
		runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
		runGit(repoPath, ["remote", "get-url", "origin"]),
	]);
	const info: GitRepoInfo = {
		path: repoPath,
		status: (status?.code === 0 ? status.stdout : "").slice(0, MAX_STATUS_CHARS),
		branchName: branch?.code === 0 ? branch.stdout.trim() : "",
	};
	const remoteUrl = remote && remote.code === 0 ? sanitizeGitRemoteUrl(remote.stdout) : "";
	if (remoteUrl) info.remoteUrl = remoteUrl;
	return [info];
}

async function loadProjectLayout(cwd: string): Promise<LsDirectoryTreeNode[]> {
	const budget = { remaining: TREE_NODE_BUDGET };
	return [await walkTree(cwd, 0, budget)];
}

async function walkTree(dir: string, depth: number, budget: { remaining: number }): Promise<LsDirectoryTreeNode> {
	const node: LsDirectoryTreeNode = {
		absPath: dir,
		childrenDirs: [],
		childrenFiles: [],
		childrenWereProcessed: false,
		fullSubtreeExtensionCounts: {},
		numFiles: 0,
	};
	if (depth >= TREE_DEPTH || budget.remaining <= 0) return node;
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return node;
	}
	node.childrenWereProcessed = true;
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (budget.remaining <= 0) {
			node.childrenWereProcessed = false;
			break;
		}
		if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
		const childPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			budget.remaining -= 1;
			const child = await walkTree(childPath, depth + 1, budget);
			node.childrenDirs.push(child);
			node.numFiles += child.numFiles;
			for (const [ext, count] of Object.entries(child.fullSubtreeExtensionCounts)) {
				node.fullSubtreeExtensionCounts[ext] = (node.fullSubtreeExtensionCounts[ext] ?? 0) + count;
			}
			continue;
		}
		if (!entry.isFile()) continue;
		budget.remaining -= 1;
		node.childrenFiles.push({ name: entry.name });
		node.numFiles += 1;
		const ext = path.extname(entry.name).toLowerCase();
		if (ext) node.fullSubtreeExtensionCounts[ext] = (node.fullSubtreeExtensionCounts[ext] ?? 0) + 1;
	}
	return node;
}

async function loadSkillsAndAgents(cwd: string): Promise<{ skills: SkillDescriptor[]; agents: CustomSubagent[] }> {
	const skills: SkillDescriptor[] = [];
	const agents: CustomSubagent[] = [];
	await loadSkills(path.join(cwd, ".cursor", "skills"), PACKAGE_CURSOR_PROJECT, skills);
	await loadAgents(path.join(cwd, ".cursor", "agents"), agents);
	const home = await homeDir();
	if (home && home !== cwd) {
		await loadSkills(path.join(home, ".cursor", "skills"), PACKAGE_CURSOR_PERSONAL, skills);
		await loadAgents(path.join(home, ".cursor", "agents"), agents);
	}
	return { skills, agents };
}

async function homeDir(): Promise<string | undefined> {
	try {
		const home = os.homedir();
		if (!home) return undefined;
		return await fs.realpath(home);
	} catch {
		return undefined;
	}
}

async function loadSkills(root: string, packageType: number, out: SkillDescriptor[]): Promise<void> {
	await walkSkills(root, root, 0, packageType, out);
}

async function walkSkills(
	root: string,
	dir: string,
	depth: number,
	packageType: number,
	out: SkillDescriptor[],
): Promise<void> {
	if (depth > 4 || out.length >= MAX_SKILLS) return;
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (out.length >= MAX_SKILLS) return;
		if (entry.isSymbolicLink()) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await walkSkills(root, full, depth + 1, packageType, out);
			continue;
		}
		if (!entry.isFile() || entry.name !== "SKILL.md") continue;
		const skill = await readSkill(root, full, packageType);
		if (skill) out.push(skill);
	}
}

async function readSkill(root: string, filePath: string, packageType: number): Promise<SkillDescriptor | undefined> {
	const text = await readMarkdown(root, filePath);
	if (text === undefined) return undefined;
	const { frontmatter, body } = parseFrontmatter(text, { level: "warn" });
	const folderPath = path.dirname(filePath);
	const name = asString(frontmatter.name) || path.basename(folderPath);
	const description = (asString(frontmatter.description) || firstParagraph(body)).slice(0, MAX_DESCRIPTION_CHARS);
	return {
		name,
		description,
		folderPath,
		enabled: true,
		readmeFilePath: filePath,
		packageType,
	};
}

async function loadAgents(root: string, out: CustomSubagent[]): Promise<void> {
	await walkAgents(root, root, 0, out);
}

async function walkAgents(root: string, dir: string, depth: number, out: CustomSubagent[]): Promise<void> {
	if (depth > 4 || out.length >= MAX_AGENTS) return;
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (out.length >= MAX_AGENTS) return;
		if (entry.isSymbolicLink()) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await walkAgents(root, full, depth + 1, out);
			continue;
		}
		if (!entry.isFile() || !AGENT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
		if (entry.name === "SKILL.md") continue;
		const agent = await readAgent(root, full);
		if (agent) out.push(agent);
	}
}

async function readAgent(root: string, filePath: string): Promise<CustomSubagent | undefined> {
	const text = await readMarkdown(root, filePath);
	if (text === undefined) return undefined;
	const { frontmatter, body } = parseFrontmatter(text, { level: "warn" });
	const name = asString(frontmatter.name) || path.basename(filePath, path.extname(filePath));
	const permission = frontmatter.permissionMode;
	return {
		fullPath: filePath,
		name,
		description: (asString(frontmatter.description) || firstParagraph(body)).slice(0, MAX_DESCRIPTION_CHARS),
		tools: stringList(frontmatter.tools),
		model: asString(frontmatter.model),
		prompt: body.slice(0, MAX_PROMPT_CHARS),
		permissionMode: typeof permission === "number" && Number.isInteger(permission) ? permission : 0,
	};
}

async function readMarkdown(root: string, filePath: string): Promise<string | undefined> {
	if (!(await isInside(root, filePath))) return undefined;
	try {
		const stat = await fs.stat(filePath);
		if (!stat.isFile() || stat.size > MAX_MARKDOWN_BYTES) return undefined;
		const text = await fs.readFile(filePath, "utf8");
		if (text.includes("\0")) return undefined;
		return text;
	} catch {
		return undefined;
	}
}

async function isInside(root: string, target: string): Promise<boolean> {
	try {
		const realRoot = await fs.realpath(root);
		const realTarget = await fs.realpath(target);
		const relative = path.relative(realRoot, realTarget);
		return (
			relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
		);
	} catch {
		return false;
	}
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map(entry => entry.trim())
			.filter(Boolean);
	}
	return [];
}

function firstParagraph(body: string): string {
	const paragraph = body
		.split(/\n\s*\n/)
		.map(part => part.trim())
		.find(Boolean);
	return paragraph ?? "";
}

interface GitResult {
	code: number;
	stdout: string;
}

function runGit(cwd: string, args: string[]): Promise<GitResult | undefined> {
	return new Promise(resolve => {
		let settled = false;
		const finish = (result: GitResult | undefined): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const child = spawn("git", args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				GCM_INTERACTIVE: "Never",
				GIT_PAGER: "cat",
				PAGER: "cat",
			},
		});
		const stdout: Buffer[] = [];
		let stdoutBytes = 0;
		const timer = setTimeout(() => {
			child.kill();
			finish(undefined);
		}, GIT_TIMEOUT_MS);
		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.byteLength;
			if (stdoutBytes > MAX_STATUS_CHARS * 4) {
				child.kill();
				finish(undefined);
				return;
			}
			stdout.push(chunk);
		});
		child.on("error", () => finish(undefined));
		child.on("close", code => {
			finish({ code: code ?? 1, stdout: Buffer.concat(stdout).toString("utf8") });
		});
	});
}
