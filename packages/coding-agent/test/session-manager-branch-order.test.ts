// Regression: a duplicated `branch.reverse()` once returned branches leaf→root, so getLastModelChangeRole()
// (which scans from the end) picked the OLDEST role and broke role cycling and model restore.
import { describe, expect, it } from "bun:test";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { activeSelectionTier, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

function managerWithChanges(...roles: string[]) {
	const manager = SessionManager.inMemory();
	const ids = roles.map((role, i) => manager.appendModelChange(`m/${i}`, role));
	return { manager, ids };
}

describe("SessionManager branch ordering", () => {
	it("getBranch() returns entries root→leaf with each parent preceding its child", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const branch = manager.getBranch();
		expect(branch.map(entry => entry.id).slice(-2)).toEqual(ids);
		for (let i = 1; i < branch.length; i++) expect(branch[i].parentId).toBe(branch[i - 1].id);
	});

	it("getLastModelChangeRole() returns the newest model_change role on the branch", () => {
		const { manager } = managerWithChanges("default", "slow");
		expect(manager.getLastModelChangeRole()).toBe("slow");
		// A role distinct from both earlier ones keeps the check asymmetric under a reversed branch.
		manager.appendModelChange("m/2", "smol");
		expect(manager.getLastModelChangeRole()).toBe("smol");
	});

	it("miss-path results do not alias the branch cache", () => {
		const { manager } = managerWithChanges("default", "slow");
		const first = manager.getBranch();
		const ids = first.map(entry => entry.id);
		first.reverse();
		first.splice(0, 1);
		expect(manager.getBranch().map(entry => entry.id)).toEqual(ids);
	});

	it("stops a corrupt cyclic parent chain at the first repeated id", () => {
		const { manager, ids } = managerWithChanges("default", "slow", "smol");
		const leaf = ids[1];
		const leafEntry = manager.getBranch().find(entry => entry.id === leaf)!;
		const savedParent = leafEntry.parentId;
		leafEntry.parentId = leaf;
		try {
			expect(manager.getBranch(leaf).map(entry => entry.id)).toEqual([leaf]);
		} finally {
			leafEntry.parentId = savedParent;
		}
	});

	it("getActiveModelRole() isolates same-model roles and ignores retry fallbacks", () => {
		const manager = SessionManager.inMemory();
		const sharedModel = "anthropic/claude-sonnet-4-6";
		manager.appendModelChange(sharedModel, "default");
		manager.appendModelChange(sharedModel, "customrole");
		expect(manager.getActiveModelRole()).toBe("customrole");

		manager.appendModelChange("anthropic/claude-haiku-4-5", EPHEMERAL_MODEL_CHANGE_ROLE, {
			resolvedModelIsFallback: true,
		});
		expect(manager.getActiveModelRole()).toBe("customrole");
		manager.appendModelChange("anthropic/claude-opus-4-8", "default", { resolvedModelIsFallback: true });
		expect(manager.getActiveModelRole()).toBe("customrole");

		manager.appendModelChange(sharedModel, "default");
		expect(manager.getActiveModelRole()).toBe("default");
	});

	it("activeSelectionTier() ends at a selected model and survives borrowed ones", () => {
		const manager = SessionManager.inMemory();
		const tier = () => activeSelectionTier(manager.getBranch(), "routed");
		expect(tier()).toBe("routed");
		manager.appendModelChange("p/a");
		manager.appendSessionInit({ systemPrompt: ["s"], task: "t", tools: [], selectionTier: "agent-override" });
		for (const role of ["subagent:Worker", "fallback", "prewalk"]) manager.appendModelChange("p/b", role);
		expect(tier()).toBe("agent-override");
		manager.appendModelChange("p/c", "temporary");
		expect(tier()).toBeUndefined();
	});

	it.each(["customrole", "plaintext"])("keeps %s active while an internal subagent role owns retry routing", role => {
		const manager = SessionManager.inMemory();
		const model = "anthropic/claude-sonnet-4-6";
		manager.appendModelChange(model, role);
		manager.appendModelChange(model, "subagent:Worker");
		expect(manager.getLastModelChangeRole()).toBe("subagent:Worker");
		expect(manager.getActiveModelRole()).toBe(role);

		manager.appendModelChange("anthropic/claude-haiku-4-5", EPHEMERAL_MODEL_CHANGE_ROLE, {
			resolvedModelIsFallback: true,
		});
		expect(manager.getActiveModelRole()).toBe(role);
		manager.appendModelChange(model, "default");
		expect(manager.getActiveModelRole()).toBe("default");
	});

	it("uses a legacy session contract's semantic role behind an internal retry role", () => {
		const manager = SessionManager.inMemory();
		const model = "anthropic/claude-sonnet-4-6";
		manager.appendSessionInit({
			systemPrompt: [],
			task: "Resume the selected role.",
			tools: [],
			modelRole: "customrole",
			resolvedModel: model,
		});
		manager.appendModelChange(model, "subagent:Worker");
		expect(manager.getLastModelChangeRole()).toBe("subagent:Worker");
		expect(manager.getActiveModelRole()).toBe("customrole");
	});

	it("an append that keeps the current leaf leaves an issued branch view unchanged", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const view = manager.getBranchView();
		const viewIds = view.map(entry => entry.id);
		manager.appendMessageToBranch({ role: "user", content: "background", timestamp: 0 }, ids[1]);

		expect(manager.getBranch().map(entry => entry.id)).toEqual(viewIds);
		expect(view.map(entry => entry.id)).toEqual(viewIds);
	});
});
