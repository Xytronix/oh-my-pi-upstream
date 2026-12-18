import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { stateDigest } from "../decision/cache";
import { parseReviewRubric, readReviewFile, RULE_REVIEW_RUBRIC } from "./rule-review-evidence";

export interface RuleSourceDiagnostic {
	ruleId: string;
	source: string;
	status: "valid" | "moved" | "ambiguous" | "changed-or-missing" | "source-missing";
	startLine?: number;
	endLine?: number;
}
export interface ReviewRubricValidation {
	status: "valid" | "needs-update" | "invalid" | "missing";
	rubricDigest?: string;
	sourceDigests: Record<string, string>;
	diagnostics: RuleSourceDiagnostic[];
	error?: string;
}
export async function validateReviewRubric(root: string, signal: AbortSignal): Promise<ReviewRubricValidation> {
	root = await fs.realpath(root);
	const result: ReviewRubricValidation = { status: "missing", sourceDigests: {}, diagnostics: [] };
	try {
		const raw = await readReviewFile(root, RULE_REVIEW_RUBRIC, signal);
		if (raw === null) return result;
		result.rubricDigest = stateDigest(raw);
		const rules = parseReviewRubric(raw);
		for (const rule of rules) {
			signal.throwIfAborted();
			const source = await readReviewFile(root, rule.source.path, signal);
			if (source === null) {
				result.diagnostics.push({ ruleId: rule.id, source: rule.source.path, status: "source-missing" });
				continue;
			}
			result.sourceDigests[rule.source.path] = stateDigest(source);
			const lines = source.split(/\r?\n/u);
			const quote = rule.source.quote.trim();
			const exact = lines
				.slice(rule.source.startLine - 1, rule.source.endLine)
				.join("\n")
				.trim();
			if (exact === quote) {
				result.diagnostics.push({
					ruleId: rule.id,
					source: rule.source.path,
					status: "valid",
					startLine: rule.source.startLine,
					endLine: rule.source.endLine,
				});
				continue;
			}
			const count = quote.split(/\r?\n/u).length;
			const matches: number[] = [];
			for (let i = 0; i <= lines.length - count; i++)
				if (
					lines
						.slice(i, i + count)
						.join("\n")
						.trim() === quote
				)
					matches.push(i + 1);
			result.diagnostics.push({
				ruleId: rule.id,
				source: rule.source.path,
				status: matches.length === 1 ? "moved" : matches.length > 1 ? "ambiguous" : "changed-or-missing",
				...(matches.length === 1 ? { startLine: matches[0], endLine: matches[0] + count - 1 } : {}),
			});
		}
		result.status = result.diagnostics.some(d => d.status !== "valid" && d.status !== "moved")
			? "invalid"
			: result.diagnostics.some(d => d.status === "moved")
				? "needs-update"
				: "valid";
	} catch (error) {
		signal.throwIfAborted();
		result.status = "invalid";
		result.error = error instanceof Error ? error.message : "invalid-rubric";
	}
	return result;
}

export async function applyReviewLineRepairs(
	root: string,
	proposal: ReviewRubricValidation,
	signal: AbortSignal,
): Promise<ReviewRubricValidation> {
	root = await fs.realpath(root);
	if (proposal.status !== "needs-update") throw new Error("No safe line-only repairs to apply");
	const current = await validateReviewRubric(root, signal);
	if (current.status !== "needs-update" || JSON.stringify(current) !== JSON.stringify(proposal))
		throw new Error("Rubric or instruction sources changed; validate again");
	const original = await readReviewFile(root, RULE_REVIEW_RUBRIC, signal);
	if (original === null || stateDigest(original) !== proposal.rubricDigest)
		throw new Error("Rubric changed; validate again");
	const parsed: unknown = JSON.parse(original);
	if (!isRecord(parsed) || !Array.isArray(parsed.rules)) throw new Error("Invalid rubric");
	for (const item of parsed.rules) {
		if (!isRecord(item) || !isRecord(item.source)) throw new Error("Invalid rubric");
		const repair = current.diagnostics.find(d => d.ruleId === item.id && d.status === "moved");
		if (repair) {
			item.source.startLine = repair.startLine;
			item.source.endLine = repair.endLine;
		}
	}
	const destination = path.join(root, RULE_REVIEW_RUBRIC);
	const stat = await fs.lstat(destination);
	const temporary = destination + "." + crypto.randomUUID() + ".tmp";
	const handle = await fs.open(
		temporary,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		stat.mode & 0o777,
	);
	try {
		await handle.writeFile(JSON.stringify(parsed, null, 2) + "\n");
		await handle.sync();
		const latest = await validateReviewRubric(root, signal);
		if (JSON.stringify(latest) !== JSON.stringify(current))
			throw new Error("Concurrent rule change; no repairs applied");
		signal.throwIfAborted();
		await fs.rename(temporary, destination);
	} finally {
		await handle.close();
		await fs.unlink(temporary).catch(error => {
			if (!isRecord(error) || error.code !== "ENOENT") throw error;
		});
	}
	return validateReviewRubric(root, signal);
}
