import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

const CONFIG = `modelRoles:
  default: anthropic/claude-opus-5-5:high
modelPolicy:
  mode: enforce
  cli: agent-children
  guide:
    default: the session default
  models:
    anthropic/claude-opus-5-5: [medium, high]
`;

async function runPrint(env: Record<string, string>): Promise<{ exitCode: number; stderr: string }> {
	using dir = TempDir.createSync("@omp-cli-model-policy-");
	fs.mkdirSync(dir.join("agent"), { recursive: true });
	fs.writeFileSync(dir.join("agent", "config.yml"), CONFIG);
	const proc = Bun.spawn(
		[
			process.execPath,
			cliEntry,
			"--no-session",
			"-p",
			"hello",
			"--model",
			"openai-codex/gpt-6-luna",
			"--thinking",
			"low",
		],
		{
			cwd: dir.path(),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PI_CODING_AGENT_DIR: dir.join("agent"), PI_TOOL_CALL_ID: "", ...env },
		},
	);
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	return { exitCode, stderr };
}

describe("omp -p under modelPolicy", () => {
	it("exits 3 with the menu for an ungranted model when an agent's bash tool runs it", async () => {
		const { exitCode, stderr } = await runPrint({ PI_TOOL_CALL_ID: "call-1" });
		expect(exitCode).toBe(3);
		expect(stderr).toContain(
			"omp: model openai-codex/gpt-6-luna (openai-codex/gpt-6-luna:low) refused by modelPolicy: openai-codex/gpt-6-luna is not in modelPolicy.models",
		);
		expect(stderr).toContain("Allowed by modelPolicy:");
		expect(stderr).toContain("`anthropic/claude-opus-5-5` (medium|high)");
	}, 60_000);

	it("exits 3 under OMP_MODEL_POLICY=enforce without PI_TOOL_CALL_ID", async () => {
		const { exitCode, stderr } = await runPrint({ OMP_MODEL_POLICY: "enforce" });
		expect(exitCode).toBe(3);
		expect(stderr).toContain("refused by modelPolicy");
	}, 60_000);
});
