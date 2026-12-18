import { expect, it } from "bun:test";
import { commands } from "../src/cli-commands";
it("registers judgment maintenance as a real command, never a coding prompt", async () => {
	const command = commands.find(row => row.name === "judgment");
	expect(command).toBeDefined();
	if (!command) return;
	expect(command.help?.description).toContain("judgment");
	expect((await command.load()).name).toBe("Judgment");
});
