import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type FileDiff,
	type FileDiff_Chunk,
	type GetDiffRequest,
	type GetDiffResponse,
	GetDiffRequest_OutputFormat,
	GetDiffResponseSchema,
	GitDiff_DiffType,
	GitDiffSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const MAX_DIFF_STDOUT_BYTES = 8_000_000;
const MAX_FILE_CONTENTS_BYTES = 256 * 1024;
const MAX_CONTENT_FILES = 20;
const MAX_UNTRACKED_FILES = 100;
const GIT_TIMEOUT_MS = 15_000;

export class GitDiffError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitDiffError";
	}
}

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * `GetDiffResponse` has no error variant. Callers throw this (the exec
 * `throw` channel) when git cannot produce a diff. An empty diff is a
 * successful response with no files, not an error.
 */
export async function computeGitDiff(request: GetDiffRequest, fallbackCwd?: string): Promise<GetDiffResponse> {
	const cwd = await resolveDiffCwd(request.cwd, fallbackCwd);
	assertSafeGitToken(request.ref, "ref");
	assertSafeGitToken(request.baseRef, "base ref");
	for (const target of request.targetPaths) assertSafeGitToken(target, "path");
	if (request.unifiedContextLines !== undefined) {
		const lines = request.unifiedContextLines;
		if (!Number.isInteger(lines) || lines < 0 || lines > 100_000) {
			throw new GitDiffError("Refusing unified context line count");
		}
	}

	const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], GIT_TIMEOUT_MS);
	if (inside.code !== 0 || inside.stdout.trim() !== "true") {
		throw new GitDiffError(gitFailureText(inside, "Not a git repository"));
	}

	const committedOnly = request.committedOnly === true;
	const baseRef = request.baseRef.trim();
	const ref = request.ref.trim();
	if (committedOnly && !baseRef && !ref) {
		return emptyDiff(GitDiff_DiffType.UNSPECIFIED);
	}

	let left = baseRef;
	if (request.mergeBase && baseRef) {
		const merged = await runGit(cwd, ["merge-base", baseRef, ref || "HEAD"], GIT_TIMEOUT_MS);
		if (merged.code !== 0) throw new GitDiffError(gitFailureText(merged, "git merge-base failed"));
		left = merged.stdout.trim();
		assertSafeGitToken(left, "merge base");
	}

	const args = ["diff", "--no-color"];
	if (!request.includeSpaceChanges) args.push("--ignore-space-change");
	if (request.unifiedContextLines !== undefined) args.push(`-U${request.unifiedContextLines}`);
	// `committedOnly` is a commit range. A single ref diffs that commit against
	// its parent (or the empty tree, for a root commit). A bare `git diff <ref>`
	// would include the worktree.
	if (committedOnly) {
		const range = await committedRange(cwd, left, ref);
		if (range) args.push(range[0], range[1]);
	} else if (left && ref) args.push(left, ref);
	else if (left) args.push(left);
	else if (ref) args.push(ref);
	else args.push("HEAD");
	if (request.targetPaths.length > 0) args.push("--", ...request.targetPaths);

	const diff = await runGit(cwd, args, GIT_TIMEOUT_MS);
	if (diff.code !== 0) throw new GitDiffError(gitFailureText(diff, "git diff failed"));

	let files = parseUnifiedDiff(diff.stdout);
	if (!committedOnly && request.maxUntrackedFiles > 0) {
		files = await appendUntracked(cwd, files, Math.min(request.maxUntrackedFiles, MAX_UNTRACKED_FILES));
	}

	const format = request.outputFormat ?? GetDiffRequest_OutputFormat.UNSPECIFIED;
	if (
		format === GetDiffRequest_OutputFormat.NAME_STATUS ||
		format === GetDiffRequest_OutputFormat.NAME_STATUS_AND_NUMSTAT
	) {
		for (const file of files) file.chunks = [];
	} else if (format === GetDiffRequest_OutputFormat.DIFFS_WITH_BEFORE_AND_AFTER) {
		await fillBeforeAfter(cwd, files, left, ref);
	}

	const diffType = baseRef ? GitDiff_DiffType.UNSPECIFIED : GitDiff_DiffType.DIFF_TO_HEAD;
	const response = create(GetDiffResponseSchema, {
		diff: create(GitDiffSchema, { diffs: files, diffType }),
		submoduleDiffs: [],
	});

	if (request.computePatchId && diff.stdout) {
		const patch = await runGitInput(cwd, ["patch-id", "--stable"], diff.stdout, GIT_TIMEOUT_MS).catch(
			() => undefined,
		);
		const patchId = patch?.code === 0 ? patch.stdout.trim().split(/\s+/)[0] : undefined;
		if (patchId) response.patchId = patchId;
	}

	if (request.returnHeadSha) {
		const [head, status] = await Promise.all([
			runGit(cwd, ["rev-parse", "HEAD"], GIT_TIMEOUT_MS),
			runGit(cwd, ["status", "--porcelain=v1", "--untracked-files=all"], GIT_TIMEOUT_MS),
		]);
		if (head.code === 0) response.headSha = head.stdout.trim();
		if (status.code === 0) response.hasUncommittedChanges = status.stdout.trim().length > 0;
	}

	if (request.maxResponseBytes !== undefined) {
		const encoded = toBinary(GetDiffResponseSchema, response);
		if (encoded.byteLength > request.maxResponseBytes) {
			throw new GitDiffError(
				`Git diff response is ${encoded.byteLength} bytes, over the ${request.maxResponseBytes} byte limit`,
			);
		}
	}
	return response;
}

export function parseUnifiedDiff(text: string): FileDiff[] {
	const files: FileDiff[] = [];
	let current: FileDiff | undefined;
	let chunk: FileDiff_Chunk | undefined;
	const lines = text.split("\n");

	const finishChunk = (): void => {
		if (!current || !chunk) return;
		chunk.content = chunk.lines.join("\n");
		current.chunks.push(chunk);
		chunk = undefined;
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (line === "" && index === lines.length - 1) break;
		if (line.startsWith("diff --git ")) {
			finishChunk();
			const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			current = {
				from: match?.[1] ?? "",
				to: match?.[2] ?? "",
				chunks: [],
				added: 0,
				removed: 0,
			};
			files.push(current);
			continue;
		}
		if (!current) continue;
		if (line.startsWith("--- ")) {
			const filePath = stripDiffPath(line.slice(4));
			if (filePath) current.from = filePath;
			continue;
		}
		if (line.startsWith("+++ ")) {
			const filePath = stripDiffPath(line.slice(4));
			if (filePath) current.to = filePath;
			continue;
		}
		const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunk) {
			finishChunk();
			chunk = {
				content: "",
				lines: [line],
				oldStart: Number(hunk[1]),
				oldLines: hunk[2] === undefined ? 1 : Number(hunk[2]),
				newStart: Number(hunk[3]),
				newLines: hunk[4] === undefined ? 1 : Number(hunk[4]),
			};
			continue;
		}
		if (!chunk) continue;
		if (line.startsWith("\\")) {
			chunk.lines.push(line);
			continue;
		}
		if (line.startsWith("+")) {
			current.added = saturateInt32(current.added + 1);
			chunk.lines.push(line);
			continue;
		}
		if (line.startsWith("-")) {
			current.removed = saturateInt32(current.removed + 1);
			chunk.lines.push(line);
			continue;
		}
		if (line.startsWith(" ")) chunk.lines.push(line);
	}
	finishChunk();
	return files;
}

async function appendUntracked(cwd: string, files: FileDiff[], limit: number): Promise<FileDiff[]> {
	const listed = await runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], GIT_TIMEOUT_MS);
	if (listed.code !== 0) return files;
	const seen = new Set(files.map(file => file.to));
	const next = [...files];
	for (const relative of listed.stdout.split("\0")) {
		if (!relative || next.length - files.length >= limit) break;
		if (seen.has(relative)) continue;
		assertSafeGitToken(relative, "path");
		const absolute = path.resolve(cwd, relative);
		if (!isInside(cwd, absolute)) continue;
		const contents = await readTextFile(absolute);
		const body = contents ?? "";
		const added = body.length === 0 ? 0 : body.split("\n").length;
		next.push({
			from: "/dev/null",
			to: relative,
			added,
			removed: 0,
			chunks: [
				{
					content: body,
					lines: body.split("\n").map(entry => `+${entry}`),
					oldStart: 0,
					oldLines: 0,
					newStart: 1,
					newLines: added,
				},
			],
		});
	}
	return next;
}

async function fillBeforeAfter(cwd: string, files: FileDiff[], left: string, ref: string): Promise<void> {
	const comparingRange = Boolean(left && ref);
	let filled = 0;
	for (const file of files) {
		if (filled >= MAX_CONTENT_FILES) break;
		filled += 1;
		if (file.from !== "/dev/null" && file.from) {
			const shown = await runGit(cwd, ["show", `${left || "HEAD"}:${file.from}`], GIT_TIMEOUT_MS).catch(
				() => undefined,
			);
			if (
				shown?.code === 0 &&
				!shown.stdout.includes("\0") &&
				Buffer.byteLength(shown.stdout) <= MAX_FILE_CONTENTS_BYTES
			) {
				file.beforeFileContents = shown.stdout;
			}
		} else {
			file.beforeFileContents = "";
		}
		if (file.to === "/dev/null" || !file.to) {
			file.afterFileContents = "";
			continue;
		}
		if (comparingRange) {
			const shown = await runGit(cwd, ["show", `${ref}:${file.to}`], GIT_TIMEOUT_MS).catch(() => undefined);
			if (
				shown?.code === 0 &&
				!shown.stdout.includes("\0") &&
				Buffer.byteLength(shown.stdout) <= MAX_FILE_CONTENTS_BYTES
			) {
				file.afterFileContents = shown.stdout;
			}
			continue;
		}
		const absolute = path.resolve(cwd, file.to);
		if (!isInside(cwd, absolute)) continue;
		const contents = await readTextFile(absolute);
		if (contents !== undefined) file.afterFileContents = contents;
	}
}

function emptyDiff(diffType: GitDiff_DiffType): GetDiffResponse {
	return create(GetDiffResponseSchema, {
		diff: create(GitDiffSchema, { diffs: [], diffType }),
		submoduleDiffs: [],
	});
}

async function committedRange(cwd: string, left: string, ref: string): Promise<[string, string] | undefined> {
	if (left && ref) return [left, ref];
	if (ref) {
		const parent = await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^`], GIT_TIMEOUT_MS);
		const parentSha = parent.code === 0 ? parent.stdout.trim() : "";
		if (parentSha) {
			assertSafeGitToken(parentSha, "parent ref");
			return [parentSha, ref];
		}
		const empty = await runGit(cwd, ["hash-object", "-t", "tree", "/dev/null"], GIT_TIMEOUT_MS);
		if (empty.code !== 0) throw new GitDiffError(gitFailureText(empty, "Could not resolve the empty tree"));
		const tree = empty.stdout.trim();
		assertSafeGitToken(tree, "empty tree");
		return [tree, ref];
	}
	if (left) return [left, "HEAD"];
	return undefined;
}

async function resolveDiffCwd(requestCwd: string, fallbackCwd: string | undefined): Promise<string> {
	const requested = requestCwd.trim();
	assertSafeGitToken(requested, "working directory");
	const fallback = fallbackCwd?.trim();
	if (fallback) assertSafeGitToken(fallback, "working directory");
	const cwd = requested
		? path.isAbsolute(requested)
			? requested
			: path.resolve(fallback || process.cwd(), requested)
		: fallback
			? path.resolve(fallback)
			: "";
	if (!cwd) throw new GitDiffError("Git diff requires a working directory");
	let stat: Awaited<ReturnType<typeof fs.stat>>;
	try {
		stat = await fs.stat(cwd);
	} catch {
		throw new GitDiffError("Git diff working directory does not exist");
	}
	if (!stat.isDirectory()) throw new GitDiffError("Git diff working directory is not a directory");
	return cwd;
}

function assertSafeGitToken(value: string, label: string): void {
	if (!value) return;
	if (value.length > 4096 || value.startsWith("-") || /[\0\r\n]/.test(value)) {
		throw new GitDiffError(`Refusing unsafe git ${label}`);
	}
}

function gitFailureText(result: GitResult, fallback: string): string {
	const detail = result.stderr.trim() || result.stdout.trim();
	return (detail || fallback).slice(0, 500);
}

function stripDiffPath(raw: string): string {
	const trimmed = raw.trim().replace(/\t.*$/, "");
	if (trimmed === "/dev/null") return trimmed;
	if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) return trimmed.slice(2);
	return trimmed;
}

function saturateInt32(value: number): number {
	return value > 2_147_483_647 ? 2_147_483_647 : value;
}

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function readTextFile(absolute: string): Promise<string | undefined> {
	try {
		const stat = await fs.stat(absolute);
		if (!stat.isFile() || stat.size > MAX_FILE_CONTENTS_BYTES) return undefined;
		const text = await fs.readFile(absolute, "utf8");
		if (text.includes("\0")) return undefined;
		return text;
	} catch {
		return undefined;
	}
}

function runGit(cwd: string, args: string[], timeoutMs: number): Promise<GitResult> {
	return runGitInput(cwd, args, undefined, timeoutMs);
}

function runGitInput(cwd: string, args: string[], input: string | undefined, timeoutMs: number): Promise<GitResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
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
		const stderr: Buffer[] = [];
		let stdoutBytes = 0;
		let settled = false;
		const finish = (error?: Error, result?: GitResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (error) reject(error);
			else resolve(result!);
		};
		const timer = setTimeout(() => {
			child.kill();
			finish(new GitDiffError(`git timed out: ${args[0] ?? "git"}`));
		}, timeoutMs);
		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.byteLength;
			if (stdoutBytes > MAX_DIFF_STDOUT_BYTES) {
				child.kill();
				finish(new GitDiffError("Git diff output exceeded the size limit"));
				return;
			}
			stdout.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr.push(chunk);
		});
		child.on("error", error => finish(error));
		child.on("close", code => {
			finish(undefined, {
				code: code ?? 1,
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
			});
		});
		if (input !== undefined) child.stdin?.end(input);
	});
}
