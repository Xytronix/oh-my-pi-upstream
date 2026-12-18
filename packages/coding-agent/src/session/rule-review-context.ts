import { astMatch, AstMatchStrictness, diffLines, type AstFindMatch } from "@oh-my-pi/pi-natives";
import { stateDigest } from "../decision/cache";
import type { ReviewChange } from "./rule-review-evidence";

export const REVIEW_CONTEXT_LIMITS = {
	localFileBytes: 1_048_576,
	localTotalBytes: 8_388_608,
	fullPairBytes: 24_000,
	sectionBytes: 12_000,
	sections: 64,
	astMatches: 4096,
	supportFiles: 4,
	supportBytes: 16_000,
	callerCandidates: 12,
} as const;
export interface ReviewSection {
	startLine: number;
	endLine: number;
	kind: "file" | "declaration" | "context";
	text: string;
}
export interface ReviewSide {
	exists: boolean;
	lines: number;
	digest: string;
	complete: boolean;
	sections: ReviewSection[];
}
export interface ReviewEvidenceChange {
	path: string;
	coverage: "full-file" | "changed-units" | "changed-lines";
	before: ReviewSide;
	after: ReviewSide;
}
export interface ReviewSupport {
	path: string;
	revision: string;
	relation: "imported-definition" | "local-caller";
	forFiles: string[];
	side: ReviewSide;
}
export interface ReviewSupportSet {
	files: ReviewSupport[];
	unresolved: string[];
	exhaustive: false;
}
export interface ReviewImport {
	module: string;
	names: string[];
	startLine: number;
	endLine: number;
}
interface LineRange {
	start: number;
	end: number;
	declaration: boolean;
}

export function reviewSourceLines(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}
export function reviewLanguage(file: string): "ts" | "tsx" | undefined {
	if (/\.(tsx|jsx)$/u.test(file)) return "tsx";
	if (/\.(?:[cm]?[jt]s)$/u.test(file)) return "ts";
}
export async function reviewDeclarations(file: string, source: string, signal: AbortSignal): Promise<AstFindMatch[]> {
	const lang = reviewLanguage(file);
	if (!lang || !source) return [];
	const groups = [
		{
			patterns: [
				"function $NAME($$$ARGS) { $$$BODY }",
				"function $NAME($$$ARGS): $RET { $$$BODY }",
				"async function $NAME($$$ARGS) { $$$BODY }",
				"async function $NAME($$$ARGS): $RET { $$$BODY }",
			],
			selector: undefined,
		},
		{
			patterns: [
				"const $NAME = ($$$ARGS) => { $$$BODY }",
				"const $NAME = ($$$ARGS): $RET => { $$$BODY }",
				"let $NAME = ($$$ARGS) => { $$$BODY }",
			],
			selector: undefined,
		},
		{
			patterns: [
				"class A { $NAME($$$ARGS) { $$$BODY } }",
				"class A { $NAME($$$ARGS): $RET { $$$BODY } }",
				"class A { async $NAME($$$ARGS) { $$$BODY } }",
				"class A { async $NAME($$$ARGS): $RET { $$$BODY } }",
			],
			selector: "method_definition",
		},
	];
	const matches: AstFindMatch[] = [];
	for (const group of groups) {
		signal.throwIfAborted();
		try {
			const result = await astMatch({
				source,
				lang,
				...group,
				strictness: AstMatchStrictness.Smart,
				includeMeta: true,
				limit: REVIEW_CONTEXT_LIMITS.astMatches,
				timeoutMs: 500,
				signal,
			});
			if (result.limitReached || result.parseErrors?.length) continue;
			matches.push(...result.matches);
		} catch {
			signal.throwIfAborted();
		}
	}
	return matches;
}
export async function reviewImports(file: string, source: string, signal: AbortSignal): Promise<ReviewImport[]> {
	const lang = reviewLanguage(file);
	if (!lang || !source) return [];
	try {
		const result = await astMatch({
			source,
			lang,
			// Module placeholders must be quoted; their bindings are the unquoted string fragments.
			patterns: [
				"import $NAME from '$MODULE'",
				'import $NAME from "$MODULE"',
				"import type $NAME from '$MODULE'",
				'import type $NAME from "$MODULE"',
			],
			strictness: AstMatchStrictness.Smart,
			includeMeta: true,
			limit: 128,
			timeoutMs: 400,
			signal,
		});
		if (result.parseErrors?.length) return [];
		return result.matches.flatMap(match => {
			const module = match.metaVariables?.MODULE;
			if (!module || /['"\\\n]/u.test(module)) return [];
			const names =
				(match.metaVariables?.NAME ?? "")
					.match(/[A-Za-z_$][\w$]*/gu)
					?.filter(name => name !== "as" && name !== "type") ?? [];
			return [{ module, names, startLine: match.startLine, endLine: match.endLine }];
		});
	} catch {
		signal.throwIfAborted();
		return [];
	}
}
function fullSide(text: string | null): ReviewSide {
	const lines = reviewSourceLines(text ?? "");
	return {
		exists: text !== null,
		lines: lines.length,
		digest: stateDigest([text]),
		complete: true,
		sections: lines.length ? [{ startLine: 1, endLine: lines.length, kind: "file", text: text! }] : [],
	};
}
function changedRanges(before: string, after: string): { before: LineRange[]; after: LineRange[] } {
	const ranges: { before: LineRange[]; after: LineRange[] } = { before: [], after: [] };
	let old = 1,
		next = 1;
	for (const change of diffLines(before, after)) {
		if (change.removed) {
			ranges.before.push({ start: old, end: old + change.count - 1, declaration: false });
			ranges.after.push({ start: next, end: next, declaration: false });
			old += change.count;
		} else if (change.added) {
			ranges.after.push({ start: next, end: next + change.count - 1, declaration: false });
			ranges.before.push({ start: old, end: old, declaration: false });
			next += change.count;
		} else {
			old += change.count;
			next += change.count;
		}
	}
	if (ranges.before.length + ranges.after.length > REVIEW_CONTEXT_LIMITS.sections * 2)
		throw new Error("too-many-change-regions");
	return ranges;
}
async function focusedSide(
	file: string,
	text: string | null,
	ranges: LineRange[],
	signal: AbortSignal,
): Promise<ReviewSide> {
	if (text === null || !text) return fullSide(text);
	const lines = reviewSourceLines(text);
	const declarations = await reviewDeclarations(file, text, signal);
	const selected = ranges
		.map(range => {
			const start = Math.max(1, Math.min(lines.length, range.start));
			const end = Math.max(start, Math.min(lines.length, range.end));
			const unit = declarations
				.filter(m => m.startLine <= start && m.endLine >= end)
				.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
			if (
				unit &&
				Buffer.byteLength(lines.slice(unit.startLine - 1, unit.endLine).join("")) <=
					REVIEW_CONTEXT_LIMITS.sectionBytes
			)
				return { start: unit.startLine, end: unit.endLine, declaration: true };
			return { start: Math.max(1, start - 6), end: Math.min(lines.length, end + 6), declaration: false };
		})
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: LineRange[] = [];
	for (const range of selected) {
		const previous = merged.at(-1);
		if (previous && range.start <= previous.end + 1) {
			previous.end = Math.max(previous.end, range.end);
			previous.declaration = previous.declaration && range.declaration;
		} else merged.push({ ...range });
	}
	if (merged.length > REVIEW_CONTEXT_LIMITS.sections) throw new Error("too-many-change-regions");
	const sections: ReviewSection[] = merged.map(range => ({
		startLine: range.start,
		endLine: range.end,
		kind: range.declaration ? "declaration" : "context",
		text: lines.slice(range.start - 1, range.end).join(""),
	}));
	return {
		exists: true,
		lines: lines.length,
		digest: stateDigest([text]),
		complete: merged.length === 1 && merged[0].start === 1 && merged[0].end === lines.length,
		sections,
	};
}
export async function prepareReviewChange(change: ReviewChange, signal: AbortSignal): Promise<ReviewEvidenceChange> {
	signal.throwIfAborted();
	if (
		Buffer.byteLength(change.before ?? "") + Buffer.byteLength(change.after ?? "") <=
		REVIEW_CONTEXT_LIMITS.fullPairBytes
	)
		return {
			path: change.path,
			coverage: "full-file",
			before: fullSide(change.before),
			after: fullSide(change.after),
		};
	const ranges = changedRanges(change.before ?? "", change.after ?? "");
	const before = await focusedSide(change.path, change.before, ranges.before, signal);
	const after = await focusedSide(change.path, change.after, ranges.after, signal);
	const coverage =
		before.complete && after.complete
			? "full-file"
			: [...before.sections, ...after.sections].every(s => s.kind === "declaration")
				? "changed-units"
				: "changed-lines";
	return { path: change.path, coverage, before, after };
}
export async function prepareSupportingSide(
	file: string,
	text: string,
	names: string[],
	signal: AbortSignal,
): Promise<ReviewSide | undefined> {
	if (Buffer.byteLength(text) <= REVIEW_CONTEXT_LIMITS.sectionBytes) return fullSide(text);
	const declarations = (await reviewDeclarations(file, text, signal)).filter(m =>
		names.includes(m.metaVariables?.NAME ?? ""),
	);
	if (!declarations.length) return;
	const side = await focusedSide(
		file,
		text,
		declarations.map(m => ({ start: m.startLine, end: m.endLine, declaration: true })),
		signal,
	);
	if (Buffer.byteLength(JSON.stringify(side)) > REVIEW_CONTEXT_LIMITS.supportBytes) return;
	return side;
}
