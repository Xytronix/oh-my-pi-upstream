import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { runStatsCommand } from "../src/cli/stats-cli";

import { useStatsSandbox } from "./helpers/Ucodingagen29";

useStatsSandbox(closeDb);

it("prints unpriced subscription usage as N/A, not a zero-dollar charge", async () => {
	const cwd = "/tmp/summary-with-hyphens";
	const dir = path.join(getSessionsDir(), "--tmp--summary--");
	await fs.mkdir(dir, { recursive: true });
	const timestamp = Date.now() - 60_000;
	const header = {
		type: "session",
		version: 3,
		id: "7b43c89e-0b26-4ef9-a87b-41ad557ad5c8",
		timestamp: new Date(timestamp - 1_000).toISOString(),
		cwd,
	};
	const entry = {
		type: "message",
		id: "supergrok-1",
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			api: "openai-responses",
			provider: "xai-oauth",
			model: "test-supergrok-without-reference-price",
			stopReason: "stop",
			content: [],
			timestamp,
			usage: {
				input: 10,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 30,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	};
	await Bun.write(path.join(dir, "session.jsonl"), `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);

	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	});
	const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		await runStatsCommand({ port: 0, host: "127.0.0.1", json: false, summary: true });
	} finally {
		log.mockRestore();
		stderr.mockRestore();
	}

	const output = Bun.stripANSI(lines.join("\n"));
	expect(output).toContain("API-equivalent estimate: N/A");
	expect(output).toContain("omp: 1 reqs, 30 known tokens, N/A, 0 priced / 1 unpriced reqs");
	expect(output).toContain("test-supergrok-without-reference-price: 1 reqs, N/A,");
	expect(output).toContain(`${cwd}: 1 reqs, N/A`);
});
