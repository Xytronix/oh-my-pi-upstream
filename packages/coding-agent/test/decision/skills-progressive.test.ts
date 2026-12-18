import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import {
	buildSkillPromptProjection,
	resolveSessionSkillProjection,
	type SkillPromptProjection,
} from "../../src/decision/skill-projection";
import { loadSkillsFromDir, type Skill } from "../../src/extensibility/skills";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { SkillProtocolHandler } from "../../src/internal-urls/skill-protocol";
import { computeNonMessageBreakdown, estimateSkillsTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { SessionManager } from "../../src/session/session-manager";
import { buildSystemPrompt } from "../../src/system-prompt";
import { type ToolSession } from "../../src/tools";
import { ReadTool } from "../../src/tools/read";

function skill(name: string, extra: Partial<Skill> = {}): Skill {
	return {
		name,
		description: `Workflow for ${name}.`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "test",
		...extra,
	};
}
const progressive = { variant: "progressive", mode: "suggest", hasSkillReader: true, listRoster: true } as const;
const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});
async function directory(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skills-progressive-"));
	dirs.push(dir);
	return dir;
}

describe("progressive skill projection", () => {
	it("renders only mandatory summaries and dependency closure with a complete discovery escape in both templates", async () => {
		const skills = [
			skill("policy", { alwaysApply: true, requiresSkills: ["dependency"] }),
			skill("dependency", { hide: true }),
			skill("optional"),
		];
		const projection = buildSkillPromptProjection(skills, progressive);
		expect(projection.variant).toBe("progressive");
		expect(projection.skills.map(item => item.name)).toEqual(["policy", "dependency"]);
		expect(projection.mandatorySkills.map(item => item.name)).toEqual(["policy", "dependency"]);
		const cwd = await directory();
		for (const resolvedCustomPrompt of [undefined, "Custom instructions"]) {
			const result = await buildSystemPrompt({
				cwd,
				resolvedCustomPrompt,
				contextFiles: [],
				skills,
				skillProjection: projection,
				rules: [],
				toolNames: ["read"],
				workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			});
			const rendered = result.systemPrompt.join("\n");
			expect(rendered).toContain("Workflow for policy.");
			expect(rendered).toContain("Workflow for dependency.");
			expect(rendered).not.toContain("Workflow for optional.");
			expect(rendered).toContain("skill://?q=<query>");
			expect(rendered).toContain("nextCursor");
		}
		expect(skills.map(item => item.name)).toEqual(["policy", "dependency", "optional"]);
	});

	it("never lists a hidden, disable-model-invocation or manual-only skill as an alwaysApply root", () => {
		const skills = [
			skill("policy", { alwaysApply: true }),
			skill("manual-only", { alwaysApply: true, hide: true, requiresSkills: ["manual-helper"] }),
			skill("manual-helper"),
		];
		const projection = buildSkillPromptProjection(skills, progressive);
		expect(projection.variant).toBe("progressive");
		expect(projection.skills.map(item => item.name)).toEqual(["policy"]);
		expect(projection.mandatorySkills.map(item => item.name)).toEqual(["policy"]);
	});

	it("refuses suppression for missing dependencies, cycles, malformed declarations and a missing reader", () => {
		const cases: Skill[][] = [
			[skill("policy", { alwaysApply: true, requiresSkills: ["disabled"] })],
			[skill("a", { requiresSkills: ["b"] }), skill("b", { requiresSkills: ["a"] })],
			[skill("bad", { requiresSkills: "other" as unknown as string[] })],
			[skill("bad", { requiresSkills: [3] as unknown as string[] })],
			[skill("bad", { alwaysApply: "true" as unknown as boolean })],
		];
		for (const skills of cases) {
			const projection = buildSkillPromptProjection(skills, progressive);
			expect(projection.variant).toBe("roster");
			expect(projection.skills).toEqual(skills);
			expect(projection.diagnostics.length).toBeGreaterThan(0);
		}
		const noReader = buildSkillPromptProjection([skill("policy", { alwaysApply: true })], {
			...progressive,
			hasSkillReader: false,
		});
		expect(noReader.variant).toBe("roster");
		expect(noReader.diagnostics.length).toBeGreaterThan(0);
	});

	it("leaves off, shadow and roster visibility unchanged", () => {
		const skills = [skill("visible"), skill("hidden", { hide: true })];
		for (const options of [
			{ ...progressive, mode: "off" as const },
			{ ...progressive, mode: "shadow" as const },
			{ ...progressive, variant: "roster" as const },
		]) {
			const projection = buildSkillPromptProjection(skills, options);
			expect(projection.variant).toBe("roster");
			expect(projection.skills.map(item => item.name)).toEqual(["visible"]);
			expect(projection.discoveryInstruction).toBeUndefined();
		}
	});

	it("reduces estimated summary tokens without changing the projection for optional catalogue edits", () => {
		const skills = [
			skill("policy", { alwaysApply: true }),
			...Array.from({ length: 365 }, (_, i) =>
				skill(`optional-${i}`, { description: "Long domain-specific instructions and procedures. ".repeat(12) }),
			),
		];
		const projection = buildSkillPromptProjection(skills, progressive);
		const tokenizer = new Tokenizer();
		const projected =
			estimateSkillsTokens(projection.skills, tokenizer) +
			tokenizer.countTokens(projection.discoveryInstruction ?? "");
		expect(projected).toBeLessThan(estimateSkillsTokens(skills, tokenizer) / 10);
		const optionalEdit = buildSkillPromptProjection([...skills, skill("added")], progressive);
		expect(optionalEdit.skillProjectionDigest).toBe(projection.skillProjectionDigest);
		const mandatoryEdit = buildSkillPromptProjection(
			[{ ...skills[0], description: "Changed mandatory policy" }, ...skills.slice(1)],
			progressive,
		);
		expect(mandatoryEdit.skillProjectionDigest).not.toBe(projection.skillProjectionDigest);
	});

	it("accounts only for the progressive summaries and discovery instruction", async () => {
		const skills = [
			skill("policy", { alwaysApply: true }),
			skill("optional", { description: "Optional catalogue material. ".repeat(100) }),
		];
		const cwd = await directory();
		const build = (skillProjection: SkillPromptProjection) =>
			buildSystemPrompt({
				cwd,
				contextFiles: [],
				skills,
				skillProjection,
				rules: [],
				toolNames: ["read"],
				workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			});
		const skillProjection = buildSkillPromptProjection(skills, progressive);
		const projected = await build(skillProjection);
		const tokenizer = new Tokenizer();
		const source = { systemPrompt: projected.systemPrompt, systemPromptSources: projected.sources };
		const skillSources = projected.sources?.sources.filter(item => item.kind === "skills") ?? [];
		// Only the projected summaries are attributed to Skills; the optional catalogue is not in the prompt.
		expect(skillSources.map(item => item.label)).toEqual(["policy"]);
		const result = computeNonMessageBreakdown(source, tokenizer);
		const expected = skillSources.reduce(
			(sum, item) => sum + tokenizer.countTokens(projected.systemPrompt[item.block].slice(item.start, item.end)),
			0,
		);
		expect(result.skillsTokens).toBe(expected);
		expect(result.skillsTokens).toBeGreaterThan(0);
		// The discovery instruction ships in the prompt and stays in its block's (non-skill) count.
		expect(skillProjection.discoveryInstruction).toContain("nextCursor");
		expect(projected.systemPrompt.join("\n")).toContain("nextCursor");
		for (const item of skillSources) {
			expect(projected.systemPrompt[item.block].slice(item.start, item.end)).not.toContain("nextCursor");
		}

		const roster = await build(buildSkillPromptProjection(skills, { ...progressive, variant: "roster" }));
		source.systemPrompt = roster.systemPrompt;
		source.systemPromptSources = roster.sources;
		// The accounting cache must not retain the old prompt's skill attribution.
		const rosterSkills = computeNonMessageBreakdown(source, tokenizer).skillsTokens;
		expect(rosterSkills).toBeGreaterThan(result.skillsTokens);
		expect(result.skillsTokens).toBeLessThan(estimateSkillsTokens(skills, tokenizer));
	});

	it("maps runtime metadata from loaded frontmatter without discarding malformed declarations", async () => {
		const dir = await directory();
		await fs.mkdir(path.join(dir, "policy"));
		await fs.writeFile(
			path.join(dir, "policy", "SKILL.md"),
			"---\nname: policy\ndescription: Policy\nalwaysApply: true\nrequiresSkills: [dependency]\ncategories: [safety]\n---\nPolicy body\n",
		);
		const loaded = await loadSkillsFromDir({ dir, source: "test:user" });
		expect(loaded.skills[0]).toMatchObject({
			alwaysApply: true,
			requiresSkills: ["dependency"],
			categories: ["safety"],
		});
		expect(buildSkillPromptProjection(loaded.skills, progressive).variant).toBe("roster");
	});

	it("freezes the session variant across setting changes, applies new sessions and preserves resumed state", async () => {
		const manager = SessionManager.inMemory();
		const skills = [skill("optional")];
		expect(resolveSessionSkillProjection(manager, skills, progressive).variant).toBe("progressive");
		expect(
			resolveSessionSkillProjection(manager, skills, { ...progressive, mode: "off", variant: "roster" }).variant,
		).toBe("progressive");
		const saved = manager
			.getBranch()
			.find(entry => entry.type === "custom" && entry.customType === "decision-skill-projection");
		expect(saved?.type).toBe("custom");
		const restored = SessionManager.inMemory();
		if (saved?.type === "custom") restored.appendCustomEntry(saved.customType, saved.data);
		expect(resolveSessionSkillProjection(restored, skills, { ...progressive, mode: "off" }).variant).toBe(
			"progressive",
		);
		await manager.newSession();
		expect(resolveSessionSkillProjection(manager, skills, { ...progressive, mode: "off" }).variant).toBe("roster");
		expect(resolveSessionSkillProjection(manager, skills, progressive).variant).toBe("roster");
		await manager.newSession();
		expect(resolveSessionSkillProjection(manager, skills, progressive).variant).toBe("progressive");
	});

	it("re-derives a legacy session without a projection record on resume", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Existing conversation", timestamp: Date.now() });
		expect(resolveSessionSkillProjection(manager, [skill("optional")], progressive).variant).toBe("progressive");
	});

	it("keeps progressive discovery with skillful off and hides only the roster", () => {
		const skills = [skill("policy", { alwaysApply: true }), skill("optional")];
		const projection = buildSkillPromptProjection(skills, { ...progressive, listRoster: false });
		expect(projection.variant).toBe("progressive");
		expect(projection.skills.map(item => item.name)).toEqual(["policy"]);
		expect(projection.discoveryInstruction).toBeDefined();
		const roster = buildSkillPromptProjection(skills, { ...progressive, variant: "roster", listRoster: false });
		expect(roster.skills).toEqual([]);
	});

	it("re-derives a resumed empty roster but keeps a roster that listed skills", () => {
		const skills = [skill("optional")];
		const roster = { ...progressive, variant: "roster" } as const;
		const resume = (listRoster: boolean) => {
			const manager = SessionManager.inMemory();
			resolveSessionSkillProjection(manager, skills, { ...roster, listRoster });
			const restored = SessionManager.inMemory();
			for (const entry of manager.getBranch()) {
				if (entry.type === "custom") restored.appendCustomEntry(entry.customType, entry.data);
			}
			return resolveSessionSkillProjection(restored, skills, progressive);
		};
		expect(resume(false).variant).toBe("progressive");
		const bound = resume(true);
		expect(bound.variant).toBe("roster");
		expect(bound.skills).toEqual(skills);
		const legacyRoster = SessionManager.inMemory();
		legacyRoster.appendCustomEntry("decision-skill-projection", { version: 1, variant: "roster" });
		expect(resolveSessionSkillProjection(legacyRoster, skills, progressive).variant).toBe("progressive");
	});
});

describe("skill catalogue discovery", () => {
	const readCatalogue = async (url: string, skills: readonly Skill[]) => {
		const session: ToolSession = {
			cwd: os.tmpdir(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			// No edit tool, so the catalogue JSON is the read text rather than numbered lines.
			hasEditTool: false,
			skills,
		};
		const result = await new ReadTool(session).execute("read-catalogue", { path: url });
		const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		return JSON.parse(text);
	};

	it("pages the full non-hidden catalogue, searches it and rejects cursors from another epoch or query", async () => {
		const skills = [
			skill("zebra"),
			skill("alpha"),
			skill("database", { description: "PostgreSQL recovery" }),
			skill("secret", { hide: true }),
		];
		const page = (url: string, current = skills) => readCatalogue(url, current);
		const first = await page("skill://?limit=2");
		expect(first.skills.map((item: Skill) => item.name)).toEqual(["alpha", "database"]);
		expect(first.coverageComplete).toBe(false);
		const last = await page(`skill://?limit=2&cursor=${first.nextCursor}`);
		expect(last.skills.map((item: Skill) => item.name)).toEqual(["zebra"]);
		expect(last.coverageComplete).toBe(true);
		expect(last.nextCursor).toBeNull();
		expect((await page("skill://?q=PostgreSQL")).skills.map((item: Skill) => item.name)).toEqual(["database"]);
		expect((await page("skill://?q=nooverlapword")).skills).toEqual([]);
		expect((await page("skill://?q=secret")).skills).toEqual([]);
		await expect(page(`skill://?q=zebra&cursor=${first.nextCursor}`)).rejects.toThrow("cursor");
		await expect(page(`skill://?cursor=${first.nextCursor}`, [...skills, skill("new")])).rejects.toThrow("cursor");
		const refreshed = await page("skill://", [...skills, skill("new")]);
		expect(refreshed.skillCatalogueDigest).not.toBe(first.skillCatalogueDigest);
		expect(refreshed.skills.map((item: Skill) => item.name)).toEqual(["alpha", "database", "new", "zebra"]);
	});

	it("keeps hidden and omitted skill bodies explicitly readable", async () => {
		const dir = await directory();
		const filePath = path.join(dir, "SKILL.md");
		await fs.writeFile(filePath, "Hidden instructions remain available");
		const hidden = skill("secret", { hide: true, filePath, baseDir: dir });
		const handler = new SkillProtocolHandler();
		expect((await readCatalogue("skill://", [hidden])).skills).toEqual([]);
		const explicit = await handler.resolve(parseInternalUrl("skill://secret"), { skills: [hidden] });
		expect(explicit.content).toBe("Hidden instructions remain available");
	});
});

it("bounds an unknown-skill error instead of dumping a large catalog into context", async () => {
	const handler = new SkillProtocolHandler();
	const skills = Array.from({ length: 380 }, (_, index) => skill(`catalog-entry-${index}`));
	skills.push(skill("private-skill-name", { hide: true }));
	const result = await handler.resolve(parseInternalUrl("skill://typo"), { skills }).then(
		() => "unexpected success",
		error => String(error),
	);
	expect(result).toContain("Unknown skill: typo");
	expect(result).toContain("catalog-entry-0");
	expect(result).not.toContain("catalog-entry-379");
	expect(result).not.toContain("private-skill-name");
	expect(result).toContain("370 more");
	expect(result).toContain("skill://?q=");
	expect(result.length).toBeLessThan(700);
});
