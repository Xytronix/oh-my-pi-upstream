import * as path from "node:path";
import { stateDigest } from "../decision/cache";
import {
	readReviewFile,
	type ReviewBaseline,
	type ReviewChange,
	type ReviewRule,
	reviewRelativePath,
} from "./rule-review-evidence";
import {
	prepareSupportingSide,
	REVIEW_CONTEXT_LIMITS,
	reviewDeclarations,
	reviewImports,
	reviewLanguage,
	type ReviewEvidenceChange,
	type ReviewSupport,
	type ReviewSupportSet,
} from "./rule-review-context";

export interface CollectedReviewSupport {
	state: ReviewSupportSet;
	digests: Map<string, string>;
}
function dependencyAllowed(rules: ReviewRule[], file: string): boolean {
	return (
		reviewRelativePath(file) &&
		reviewLanguage(file) !== undefined &&
		rules.every(rule => {
			const directory = path.posix.dirname(rule.source.path);
			return directory === "." || file.startsWith(directory + "/");
		})
	);
}
function resolveImport(file: string, module: string, tracked: Set<string>): string | undefined {
	if (!module.startsWith("./") && !module.startsWith("../")) return;
	const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), module));
	if (!reviewRelativePath(base)) return;
	if (tracked.has(base) && reviewLanguage(base)) return base;
	const stem = base.replace(/\.[cm]?jsx?$/u, "");
	const candidates = [
		...new Set([
			stem + ".ts",
			stem + ".tsx",
			stem + ".js",
			stem + ".mjs",
			stem + ".cts",
			stem + ".mts",
			stem + "/index.ts",
			stem + "/index.tsx",
			stem + "/index.js",
		]),
	].filter(name => tracked.has(name));
	return candidates.length === 1 ? candidates[0] : undefined;
}
export async function collectReviewSupport(
	base: ReviewBaseline,
	rules: ReviewRule[],
	changes: ReviewChange[],
	evidence: ReviewEvidenceChange[],
	signal: AbortSignal,
): Promise<CollectedReviewSupport> {
	const state: ReviewSupportSet = { files: [], unresolved: [], exhaustive: false };
	const digests = new Map<string, string>();
	const trackedList = await base.repo.lsFiles(false, true, signal);
	if (trackedList.length > 20000) return { state: { ...state, unresolved: ["repository-path-budget"] }, digests };
	const tracked = new Set(trackedList);
	const changed = new Set(changes.map(c => c.path));
	let supportBytes = 0;
	let scannedBytes = 0;
	const pending = new Map<string, { names: Set<string>; forFiles: Set<string> }>();
	for (const change of changes) {
		const forEvidence = evidence.find(item => item.path === change.path);
		const relevant = [...(forEvidence?.before.sections ?? []), ...(forEvidence?.after.sections ?? [])]
			.map(s => s.text)
			.join("\n");
		for (const source of [change.after, change.before]) {
			if (!source) continue;
			for (const item of await reviewImports(change.path, source, signal)) {
				if (!item.names.some(name => new RegExp("\\b" + name.replace(/[$]/gu, "\\$") + "\\b", "u").test(relevant)))
					continue;
				const file = resolveImport(change.path, item.module, tracked);
				if (!file || !dependencyAllowed(rules, file)) {
					if (state.unresolved.length < 32) state.unresolved.push(`${change.path}:${item.module}`);
					continue;
				}
				if (changed.has(file)) continue;
				const value = pending.get(file) ?? { names: new Set<string>(), forFiles: new Set<string>() };
				item.names.forEach(name => value.names.add(name));
				value.forFiles.add(change.path);
				pending.set(file, value);
			}
		}
	}
	async function unchanged(file: string): Promise<string | undefined> {
		signal.throwIfAborted();
		const text = await readReviewFile(base.root, file, signal, REVIEW_CONTEXT_LIMITS.localFileBytes);
		if (text === null) return;
		scannedBytes += Buffer.byteLength(text);
		if (scannedBytes > REVIEW_CONTEXT_LIMITS.localTotalBytes) return;
		const initial = await base.repo.showBlob(`${base.head}:${file}`, REVIEW_CONTEXT_LIMITS.localFileBytes, signal);
		if (initial.truncated || !initial.data.equals(Buffer.from(text))) return;
		return text;
	}
	async function attach(
		file: string,
		text: string,
		names: string[],
		forFiles: string[],
		relation: ReviewSupport["relation"],
	): Promise<void> {
		if (state.files.length >= REVIEW_CONTEXT_LIMITS.supportFiles) {
			state.unresolved.push("support-file-budget");
			return;
		}
		const side = await prepareSupportingSide(file, text, names, signal);
		if (!side || supportBytes + Buffer.byteLength(JSON.stringify(side)) > REVIEW_CONTEXT_LIMITS.supportBytes) {
			state.unresolved.push(`${file}:support-byte-budget`);
			return;
		}
		supportBytes += Buffer.byteLength(JSON.stringify(side));
		state.files.push({ path: file, revision: base.head, relation, forFiles, side });
		digests.set(file, stateDigest([text]));
	}
	for (const [file, item] of pending) {
		if (state.files.length >= REVIEW_CONTEXT_LIMITS.supportFiles) break;
		try {
			const text = await unchanged(file);
			if (text === undefined) state.unresolved.push(`${file}:not-unchanged`);
			else await attach(file, text, [...item.names], [...item.forFiles], "imported-definition");
		} catch {
			signal.throwIfAborted();
			state.unresolved.push(`${file}:unavailable`);
		}
	}
	if (state.files.length < REVIEW_CONTEXT_LIMITS.supportFiles) {
		const directories = new Set(changes.map(c => path.posix.dirname(c.path)));
		const candidates = trackedList
			.filter(
				file =>
					!changed.has(file) &&
					!digests.has(file) &&
					dependencyAllowed(rules, file) &&
					directories.has(path.posix.dirname(file)),
			)
			.sort()
			.slice(0, REVIEW_CONTEXT_LIMITS.callerCandidates);
		for (const file of candidates) {
			if (state.files.length >= REVIEW_CONTEXT_LIMITS.supportFiles) break;
			try {
				const text = await unchanged(file);
				if (!text) continue;
				const imports = (await reviewImports(file, text, signal)).filter(item =>
					changed.has(resolveImport(file, item.module, tracked) ?? ""),
				);
				if (!imports.length) continue;
				const names = new Set(imports.flatMap(item => item.names));
				const callers = (await reviewDeclarations(file, text, signal)).filter(declaration =>
					[...names].some(name =>
						new RegExp("\\b" + name.replace(/[$]/gu, "\\$") + "\\s*\\(", "u").test(declaration.text),
					),
				);
				if (!callers.length) continue;
				await attach(
					file,
					text,
					callers.flatMap(m => (m.metaVariables?.NAME ? [m.metaVariables.NAME] : [])),
					imports.flatMap(item => {
						const resolved = resolveImport(file, item.module, tracked);
						return resolved ? [resolved] : [];
					}),
					"local-caller",
				);
			} catch {
				signal.throwIfAborted();
			}
		}
	}
	state.unresolved = [...new Set(state.unresolved)].slice(0, 32);
	return { state, digests };
}
export async function reviewSupportUnchanged(
	base: ReviewBaseline,
	digests: Map<string, string>,
	signal: AbortSignal,
): Promise<boolean> {
	for (const [file, digest] of digests) {
		const content = await readReviewFile(base.root, file, signal, REVIEW_CONTEXT_LIMITS.localFileBytes);
		if (content === null || stateDigest([content]) !== digest) return false;
	}
	return true;
}
