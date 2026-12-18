import { tmpdir } from "node:os";
import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { commands } from "../../src/cli-commands";
import { runRuleReviewCommand } from "../../src/cli/rule-review-cli";
const dirs: TempDir[] = [];
afterEach(() => {
	dirs.splice(0).forEach(d => d.removeSync());
});
it("routes rule-review maintenance as a command instead of an LLM prompt", async () => {
	const command = commands.find(row => row.name === "rule-review");
	expect(command).toBeDefined();
	expect((await command!.load()).name).toBe("RuleReview");
});
it("empty list and statistics are read-only and do not create a feedback database", async () => {
	const dir = TempDir.createSync(path.join(tmpdir(), "review-cli-"));
	dirs.push(dir);
	const environment = { cwd: dir.absolute(), databasePath: path.join(dir.path(), "absent.db") };
	expect(await runRuleReviewCommand("list", {}, environment)).toEqual([]);
	expect(await runRuleReviewCommand("stats", {}, environment)).toEqual([]);
	expect(fs.existsSync(environment.databasePath)).toBe(false);
	await expect(
		runRuleReviewCommand("feedback", { id: "missing", rule: "rule-a", label: "correct" }, environment),
	).rejects.toThrow();
	expect(fs.existsSync(environment.databasePath)).toBe(false);
});
it("validation does not create rules or records and refuses write flags on read-only actions", async () => {
	const dir = TempDir.createSync(path.join(tmpdir(), "review-cli-"));
	dirs.push(dir);
	const environment = { cwd: dir.absolute(), databasePath: path.join(dir.path(), "absent.db") };
	expect(await runRuleReviewCommand("validate", {}, environment)).toMatchObject({ status: "missing" });
	await expect(runRuleReviewCommand("stats", { fixLines: true }, environment)).rejects.toThrow();
	expect(fs.readdirSync(dir.path())).toEqual([]);
});
