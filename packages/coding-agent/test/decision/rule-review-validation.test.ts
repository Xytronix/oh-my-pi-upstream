import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { validateReviewRubric, applyReviewLineRepairs } from "../../src/session/rule-review-validation";
import { loadReviewRules } from "../../src/session/rule-review-evidence";
const dirs: TempDir[] = [];
afterEach(() => {
	dirs.splice(0).forEach(d => d.removeSync());
});
async function setup(source = "Header\nPreserve the public API.\n") {
	const dir = TempDir.createSync("review-validation-");
	dirs.push(dir);
	const root = await fs.realpath(dir.path());
	await fs.mkdir(path.join(root, ".omp"));
	await Bun.write(path.join(root, "AGENTS.md"), source);
	await Bun.write(
		path.join(root, ".omp/rule-review.json"),
		JSON.stringify({
			version: 1,
			rules: [
				{
					id: "api",
					source: { path: "AGENTS.md", startLine: 1, endLine: 1, quote: "Preserve the public API." },
					scope: ["src/**/*.ts"],
				},
			],
		}),
	);
	return root;
}
it("proposes unique moved quotations without editing until explicitly applied", async () => {
	const root = await setup();
	const file = path.join(root, ".omp/rule-review.json");
	const before = await Bun.file(file).text();
	const result = await validateReviewRubric(root, AbortSignal.timeout(2000));
	expect(result.error).toBeUndefined();
	expect(result.status).toBe("needs-update");
	expect(result.diagnostics[0]).toMatchObject({ ruleId: "api", status: "moved", startLine: 2, endLine: 2 });
	expect(await Bun.file(file).text()).toBe(before);
	await applyReviewLineRepairs(root, result, AbortSignal.timeout(2000));
	const rules = await loadReviewRules(root, AbortSignal.timeout(2000));
	expect(rules?.rules[0].source).toMatchObject({ startLine: 2, endLine: 2, quote: "Preserve the public API." });
});
it("rejects ambiguous or changed quotations instead of inventing rule text", async () => {
	for (const source of [
		"Header\nPreserve the public API.\nPreserve the public API.\n",
		"Now change the public API.\n",
	]) {
		const root = await setup(source);
		const file = path.join(root, ".omp/rule-review.json");
		const original = await Bun.file(file).text();
		const result = await validateReviewRubric(root, AbortSignal.timeout(2000));
		expect(result.status).toBe("invalid");
		await expect(applyReviewLineRepairs(root, result, AbortSignal.timeout(2000))).rejects.toThrow();
		expect(await Bun.file(file).text()).toBe(original);
	}
});
it("refuses stale line repairs when instructions change after validation", async () => {
	const root = await setup();
	const result = await validateReviewRubric(root, AbortSignal.timeout(2000));
	const before = await Bun.file(path.join(root, ".omp/rule-review.json")).text();
	await Bun.write(path.join(root, "AGENTS.md"), "Other header\nPreserve the public API.\n");
	await expect(applyReviewLineRepairs(root, result, AbortSignal.timeout(2000))).rejects.toThrow();
	expect(await Bun.file(path.join(root, ".omp/rule-review.json")).text()).toBe(before);
});
it("does not create a rubric during read-only validation", async () => {
	const root = await setup();
	await fs.unlink(path.join(root, ".omp/rule-review.json"));
	expect((await validateReviewRubric(root, AbortSignal.timeout(2000))).status).toBe("missing");
	expect(await Bun.file(path.join(root, ".omp/rule-review.json")).exists()).toBe(false);
});
