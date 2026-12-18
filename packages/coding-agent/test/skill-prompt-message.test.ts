import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { RichTextAtom } from "@oh-my-pi/pi-wire";

const header = "---\nname: reviewer\ndescription: Review code\n---";
async function skillFile(dir: TempDir, content: string): Promise<Skill> {
	const filePath = dir.join("SKILL.md");
	await Bun.write(filePath, content);
	return { name: "reviewer", description: "Review code", filePath, baseDir: dir.path(), source: "test" };
}

describe("buildSkillPromptMessage", () => {
	test("renders default user guidance without leaking the raw slash command to the model", async () => {
		await using dir = await TempDir.create("omp-skill-prompt-");
		const skill = await skillFile(dir, `${header}\n\nReview code carefully.`);
		const args = "focus on risks";
		const prompt = `/skill:reviewer ${args}`;
		const built = await buildSkillPromptMessage(skill, { args, prompt });
		expect(built.message).toContain("Review code carefully.");
		expect(built.message).toContain(`[Skill directory: ${dir.path()}]`);
		expect(built.message).toContain(args);
		expect(built.message).not.toContain("/skill:reviewer");
		expect(built.details).toMatchObject({ path: skill.filePath, args, prompt, lineCount: 1 });
	});

	test("enforces the automatic loading byte budget before rendering", async () => {
		await using dir = await TempDir.create("@omp-skill-prompt-");
		const skill = await skillFile(dir, `${header}\n\nReview within the automatic loading budget.\n`);
		const maxBytes = Bun.file(skill.filePath).size;
		await expect(
			buildSkillPromptMessage(skill, { args: "" }, "autoload", { maxBytes: maxBytes - 1 }),
		).rejects.toThrow("Skill exceeds the automatic loading budget");
		const built = await buildSkillPromptMessage(skill, { args: "" }, "autoload", { maxBytes });
		expect(built.message).toContain("Review within the automatic loading budget.");
	});

	test("retains the automatic loading budget when rediscovering a stale skill", async () => {
		await using originalDir = await TempDir.create("@omp-skill-prompt-");
		await using replacementDir = await TempDir.create("@omp-skill-prompt-");
		// Plugin skills are contained in their (realpath-resolved) install root.
		const contained = async (dir: TempDir, body: string): Promise<Skill> => {
			const root = await fs.realpath(dir.path());
			const skill = await skillFile(dir, `${header}\n\n${body}\n`);
			return { ...skill, filePath: path.join(root, "SKILL.md"), baseDir: root, containRoot: root };
		};
		const original = await contained(originalDir, "Old instructions.");
		const replacement = await contained(replacementDir, "New instructions after the plugin upgrade.");
		await fs.unlink(original.filePath);
		const source = {
			skillRediscoveryHost: () => ({ skills: [original], refreshSkills: async () => [replacement] }),
		};
		const maxBytes = Bun.file(replacement.filePath).size;
		await expect(
			buildSkillPromptMessage(original, { args: "" }, "autoload", { ...source, maxBytes: maxBytes - 1 }),
		).rejects.toThrow("Skill exceeds the automatic loading budget");
		const built = await buildSkillPromptMessage(original, { args: "" }, "autoload", { ...source, maxBytes });
		expect(built.message).toContain("New instructions after the plugin upgrade.");
		expect(built.details.path).toBe(replacement.filePath);
		expect(built.message).not.toContain("Old instructions.");
	});

	test.each(["user", "autoload"] as const)(
		"strips CRLF frontmatter but retains body comments in %s mode",
		async mode => {
			await using dir = await TempDir.create("omp-skill-prompt-");
			const body = "Review code carefully.\n<!-- Never skip tests. -->";
			const skill = await skillFile(dir, `${header}\n\n${body}\n`.replaceAll("\n", "\r\n"));
			const built = await buildSkillPromptMessage(skill, { args: "" }, mode);
			expect(built.message).toContain(body);
			expect(built.message).not.toContain("description: Review code");
			expect(built.message).not.toContain("name: reviewer");
			if (mode === "autoload") {
				expect(built.message).toContain(`Skill: ${skill.filePath}`);
				expect(built.message).not.toContain("The user has invoked");
				expect(built.message).not.toContain("[Skill directory:");
			}
		},
	);

	test.each([
		[header, "", 0],
		["Plain skill body.\n", "Plain skill body.\n\n---\n", 1],
	] as const)("accepts frontmatter-only and frontmatter-free input", async (raw, prefix, lines) => {
		await using dir = await TempDir.create("omp-skill-prompt-");
		const built = await buildSkillPromptMessage(await skillFile(dir, raw), { args: "" }, "autoload");
		expect(built.message).not.toContain("name: reviewer");
		if (prefix) expect(built.message.startsWith(prefix)).toBe(true);
		expect(built.details.lineCount).toBe(lines);
	});
});
