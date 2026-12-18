import * as path from "node:path";
import { expect, test } from "bun:test";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const WAIT_MS = 5_000;
/** Mirrors the fixture's registered secret. */
const POLICY_SECRET = "policy-fixture-secret-0123456789";
const POLICY_STOP = { type: "refusal", category: "provider_policy" };

type Frame = Record<string, unknown>;

function assistantOf(value: unknown): Frame | undefined {
	return isRecord(value) && value.role === "assistant" ? value : undefined;
}

test("real RPC delivers a redacted provider-policy denial as terminal, with its stop details and no recovery", async () => {
	await using dir = await TempDir.create("omp-rpc-provider-policy-");
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "provider-policy-rpc-agent.ts")], {
		cwd: dir.path(),
		env: { ...Bun.env, PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const frames: Frame[] = [];
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const until = (description: string, done: () => boolean, timeoutMs = WAIT_MS) =>
		withTimeout(
			(async () => {
				while (!done()) {
					const next = await reader.next();
					if (next.done) throw new Error(`RPC output ended while waiting for ${description}`);
					if (isRecord(next.value)) frames.push(next.value);
				}
			})(),
			timeoutMs,
			`RPC timed out waiting for ${description}`,
		);
	try {
		await until("ready", () => frames.some(frame => frame.type === "ready"), 20_000);
		child.stdin.write(`${JSON.stringify({ type: "prompt", id: "p1", message: "Do the flagged thing" })}\n`);
		await child.stdin.flush();
		await until("prompt_result", () => frames.some(frame => frame.type === "prompt_result" && frame.id === "p1"));
		// Anything a retry or fallback would write lands before the session settles.
		await until("session settle", () =>
			frames.some(
				frame =>
					frame.type === "session_settled" ||
					(frame.type === "prompt_result" && frame.id === "p1" && frame.sessionSettled === true),
			),
		);
		child.stdin.end();
		await withTimeout(
			(async () => {
				for (let next = await reader.next(); !next.done; next = await reader.next()) {
					if (isRecord(next.value)) frames.push(next.value);
				}
			})(),
			WAIT_MS,
			"RPC stdout did not close",
		);

		const ends = frames
			.filter(frame => frame.type === "message_end")
			.flatMap<Frame>(frame => assistantOf(frame.message) ?? []);
		expect(ends).toHaveLength(1);
		expect(ends[0]).toMatchObject({ stopReason: "error", stopDetails: POLICY_STOP, errorStatus: 502 });
		expect(String(ends[0]?.errorMessage)).toContain("flagged as potentially violating our usage policy");

		const terminal = frames.filter(frame => frame.type === "agent_end" && frame.isTerminal === true);
		expect(terminal).toHaveLength(1);
		const runMessages = Array.isArray(terminal[0]?.messages) ? terminal[0].messages : [];
		expect(runMessages.flatMap(message => assistantOf(message) ?? []).at(-1)).toMatchObject({
			stopReason: "error",
			stopDetails: POLICY_STOP,
		});

		expect(frames.find(frame => frame.type === "prompt_result" && frame.id === "p1")).toMatchObject({
			status: "error",
			error: { retryable: false, httpStatus: 502 },
		});
		for (const type of ["auto_retry_start", "auto_retry_end", "retry_fallback_applied"]) {
			expect(frames.filter(frame => frame.type === type)).toEqual([]);
		}
		// Redaction reached every frame, and nothing was resent.
		const wire = JSON.stringify(frames);
		expect(wire).not.toContain(POLICY_SECRET);
		expect(wire).not.toContain('"resent"');
	} finally {
		child.kill("SIGKILL");
		await withTimeout(child.exited, WAIT_MS, "RPC fixture did not stop");
	}
});
