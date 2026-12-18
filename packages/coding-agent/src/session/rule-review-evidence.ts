import { REVIEW_CONTEXT_LIMITS } from "./rule-review-context";
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isRecord } from "@oh-my-pi/pi-utils";
import { resolveContainedPath } from "../discovery/contained-path";
import { stateDigest } from "../decision/cache";

export const RULE_REVIEW_LIMITS = {
	rules: 8,
	files: 24,
	fileBytes: 65536,
	totalBytes: 80000,
	snapshotMs: 1500,
	reviewMs: 6000,
} as const;
export const RULE_REVIEW_RUBRIC = ".omp/rule-review.json";
export interface ReviewRule {
	evidence?: "changed-code" | "whole-file" | "repository";
	id: string;
	source: { path: string; startLine: number; endLine: number; quote: string };
	scope: string[];
}
export interface ReviewRules {
	rules: ReviewRule[];
	digest: string;
	sources: Map<string, string>;
}
export interface ReviewChange {
	path: string;
	before: string | null;
	after: string | null;
}
export interface ReviewBaseline {
	root: string;
	repo: VcsGitRepo;
	head: string;
	branch: string | null;
	rules: ReviewRules;
	dirty: Map<string, string | null>;
}
export class ReviewEvidenceError extends Error {}
export function reviewRelativePath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length < 512 &&
		!path.isAbsolute(value) &&
		!value.includes("\\") &&
		!value.split("/").includes("..") &&
		!/[\x00-\x1f:]/u.test(value)
	);
}
export async function readReviewFile(
	root: string,
	name: string,
	signal: AbortSignal,
	maxBytes: number = RULE_REVIEW_LIMITS.fileBytes,
): Promise<string | null> {
	signal.throwIfAborted();
	if (!reviewRelativePath(name)) throw new ReviewEvidenceError("unsafe-path");
	const target = path.join(root, name);
	let stat;
	try {
		stat = await fs.lstat(target);
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return null;
		throw error;
	}
	if (!stat.isFile() || stat.size > maxBytes) throw new ReviewEvidenceError("unsupported-file");
	const resolved = await resolveContainedPath(root, target);
	if (resolved.status !== "ok" || resolved.realPath !== target) throw new ReviewEvidenceError("unsafe-path");
	const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const bytes = Buffer.alloc(maxBytes + 1);
		const opened = await handle.stat();
		if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size)
			throw new ReviewEvidenceError("file-changed");
		let bytesRead = 0;
		while (bytesRead < bytes.length) {
			signal.throwIfAborted();
			const part = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
			if (!part.bytesRead) break;
			bytesRead += part.bytesRead;
		}
		const ended = await handle.stat();
		if (ended.size !== opened.size || ended.mtimeMs !== opened.mtimeMs || bytesRead !== ended.size)
			throw new ReviewEvidenceError("file-changed");
		signal.throwIfAborted();
		if (bytesRead > maxBytes || bytes.subarray(0, bytesRead).includes(0))
			throw new ReviewEvidenceError("unsupported-file");
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead));
	} finally {
		await handle.close();
	}
}
export function parseReviewRubric(raw: string): ReviewRule[] {
	const parsed: unknown = JSON.parse(raw);
	if (
		!isRecord(parsed) ||
		parsed.version !== 1 ||
		!Array.isArray(parsed.rules) ||
		parsed.rules.length > RULE_REVIEW_LIMITS.rules
	)
		throw new ReviewEvidenceError("invalid-rules");
	const rules: ReviewRule[] = [];
	const ids = new Set<string>();
	for (const value of parsed.rules) {
		if (
			!isRecord(value) ||
			typeof value.id !== "string" ||
			!/^[a-z][a-z0-9-]{0,63}$/u.test(value.id) ||
			ids.has(value.id) ||
			!isRecord(value.source) ||
			!reviewRelativePath(value.source.path) ||
			!["AGENTS.md", "CLAUDE.md", "RULES.md"].includes(path.basename(value.source.path)) ||
			typeof value.source.startLine !== "number" ||
			!Number.isSafeInteger(value.source.startLine) ||
			value.source.startLine < 1 ||
			typeof value.source.endLine !== "number" ||
			!Number.isSafeInteger(value.source.endLine) ||
			value.source.endLine < value.source.startLine ||
			value.source.endLine - value.source.startLine > 30 ||
			typeof value.source.quote !== "string" ||
			!value.source.quote.trim() ||
			value.source.quote.length > 3000 ||
			!Array.isArray(value.scope) ||
			!value.scope.length ||
			value.scope.length > 8 ||
			!value.scope.every(reviewRelativePath) ||
			(value.evidence !== undefined &&
				!["changed-code", "whole-file", "repository"].includes(String(value.evidence)))
		)
			throw new ReviewEvidenceError("invalid-rules");
		ids.add(value.id);
		rules.push({
			id: value.id,
			evidence: value.evidence === "changed-code" || value.evidence === "repository" ? value.evidence : "whole-file",
			source: {
				path: value.source.path,
				startLine: value.source.startLine,
				endLine: value.source.endLine,
				quote: value.source.quote,
			},
			scope: value.scope,
		});
	}
	return rules;
}
export async function loadReviewRules(root: string, signal: AbortSignal): Promise<ReviewRules | undefined> {
	const raw = await readReviewFile(root, RULE_REVIEW_RUBRIC, signal);
	if (raw === null) return;
	const rules = parseReviewRubric(raw);
	const sources = new Map<string, string>();
	for (const rule of rules) {
		const source = await readReviewFile(root, rule.source.path, signal);
		if (
			source === null ||
			source
				.split(/\r?\n/u)
				.slice(rule.source.startLine - 1, rule.source.endLine)
				.join("\n")
				.trim() !== rule.source.quote.trim()
		)
			throw new ReviewEvidenceError("invalid-rules");
		sources.set(rule.source.path, stateDigest(source));
	}
	return { rules, digest: stateDigest(raw), sources };
}
export function ruleApplies(rule: ReviewRule, file: string): boolean {
	if (!reviewRelativePath(file)) return false;
	const directory = path.posix.dirname(rule.source.path);
	if (directory !== "." && !file.startsWith(directory + "/")) return false;
	return rule.scope.some(pattern => new Bun.Glob(pattern).match(file));
}
async function changedPaths(
	base: Pick<ReviewBaseline, "repo" | "head" | "rules">,
	signal: AbortSignal,
): Promise<string[]> {
	const changed = await base.repo.changedFiles({ base: base.head }, signal);
	const untracked = await base.repo.lsFiles(true, true, signal);
	if (changed.length + untracked.length > 20000) throw new ReviewEvidenceError("file-budget");
	const selected = [...new Set([...changed, ...untracked])]
		.filter(file => base.rules.rules.some(rule => ruleApplies(rule, file)))
		.sort();
	if (selected.length > RULE_REVIEW_LIMITS.files) throw new ReviewEvidenceError("file-budget");
	return selected;
}
export async function captureReviewBaseline(
	root: string,
	repo: VcsGitRepo,
	rules: ReviewRules,
	signal: AbortSignal,
): Promise<ReviewBaseline> {
	const head = await repo.head(signal);
	if (!head.commit) throw new ReviewEvidenceError("unborn-repository");
	const baseline: ReviewBaseline = {
		root,
		repo,
		head: head.commit,
		branch: head.refName ?? null,
		rules,
		dirty: new Map(),
	};
	let bytes = 0;
	for (const file of await changedPaths(baseline, signal)) {
		const content = await readReviewFile(root, file, signal, REVIEW_CONTEXT_LIMITS.localFileBytes);
		bytes += Buffer.byteLength(content ?? "");
		if (bytes > REVIEW_CONTEXT_LIMITS.localTotalBytes) throw new ReviewEvidenceError("byte-budget");
		baseline.dirty.set(file, content);
	}
	if ((await repo.head(signal)).commit !== head.commit) throw new ReviewEvidenceError("repository-changed");
	return baseline;
}
export async function reviewRulesUnchanged(base: ReviewBaseline, signal: AbortSignal): Promise<boolean> {
	const raw = await readReviewFile(base.root, RULE_REVIEW_RUBRIC, signal);
	if (raw === null || stateDigest(raw) !== base.rules.digest) return false;
	for (const [file, digest] of base.rules.sources) {
		const text = await readReviewFile(base.root, file, signal);
		if (text === null || stateDigest(text) !== digest) return false;
	}
	return true;
}
export async function collectReviewChanges(base: ReviewBaseline, signal: AbortSignal): Promise<ReviewChange[]> {
	const head = await base.repo.head(signal);
	if ((head.refName ?? null) !== base.branch) throw new ReviewEvidenceError("branch-changed");
	const files = [...new Set([...(await changedPaths(base, signal)), ...base.dirty.keys()])].sort();
	if (files.length > RULE_REVIEW_LIMITS.files) throw new ReviewEvidenceError("file-budget");
	const changes: ReviewChange[] = [];
	let bytes = 0;
	for (const file of files) {
		let before: string | null;
		if (base.dirty.has(file)) before = base.dirty.get(file) ?? null;
		else {
			try {
				const blob = await base.repo.showBlob(`${base.head}:${file}`, REVIEW_CONTEXT_LIMITS.localFileBytes, signal);
				if (blob.truncated || blob.data.includes(0)) throw new ReviewEvidenceError("unsupported-file");
				before = new TextDecoder("utf-8", { fatal: true }).decode(blob.data);
			} catch (error) {
				if (vcs.isVcsError(error) && (error.code === "ObjectNotFound" || error.code === "RefNotFound"))
					before = null;
				else throw error;
			}
		}
		const after = await readReviewFile(base.root, file, signal, REVIEW_CONTEXT_LIMITS.localFileBytes);
		if (before === after) continue;
		bytes += Buffer.byteLength(before ?? "") + Buffer.byteLength(after ?? "");
		if (bytes > REVIEW_CONTEXT_LIMITS.localTotalBytes) throw new ReviewEvidenceError("byte-budget");
		changes.push({ path: file, before, after });
	}
	if ((await base.repo.head(signal)).commit !== head.commit) throw new ReviewEvidenceError("repository-changed");
	return changes;
}
