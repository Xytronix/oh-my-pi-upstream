import { expect, test } from "bun:test";
import { buildSkillCatalogueSnapshot, retrieveSkillCandidatesWithContext } from "../../src/decision/inputs/skills";
import { buildSkillTaskContext } from "../../src/decision/skill-task-context";
import { taskRoutingCases, taskRoutingSkills } from "./task-routing-cases";
const snapshot = buildSkillCatalogueSnapshot(taskRoutingSkills);
for (const item of taskRoutingCases)
	test(`task routing replay: ${item.id}`, () => {
		const candidates = retrieveSkillCandidatesWithContext(
			snapshot,
			item.request,
			buildSkillTaskContext(item.request, { messages: item.history }),
		).map(skill => skill.id);
		expect(candidates.length).toBeLessThanOrEqual(64);
		if (item.expected.length) for (const id of item.expected) expect(candidates).toContain(id);
		else expect(candidates).toEqual([]);
	});
