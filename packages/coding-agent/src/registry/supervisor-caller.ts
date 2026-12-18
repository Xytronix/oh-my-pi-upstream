/**
 * Caller identity a session presents to a Supervisor. The Supervisor matches
 * the caller token (by SHA-256) against `~/.omp/supervisor/policy.json`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { cfgSupervisorCallerTokenFile } from "../config/fork-settings";
import type { Settings } from "../config/settings";

/** HTTP header carrying the caller token on every Supervisor MCP call. */
export const SUPERVISOR_CALLER_TOKEN_HEADER = "X-Supervisor-Caller-Token";
/** Environment override for the caller token, shared with the public Supervisor extension. */
export const SUPERVISOR_CALLER_TOKEN_ENV = "SUPERVISOR_CALLER_TOKEN";

function readTrimmed(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/** `caller_token` in the public extension's `supervisor-connection.json`, so one file serves both clients. */
function connectionCallerToken(): string | undefined {
	const raw = readTrimmed(path.join(getAgentDir(), "supervisor-connection.json"));
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && "caller_token" in parsed && typeof parsed.caller_token === "string")
			return parsed.caller_token.trim() || undefined;
	} catch {}
	return undefined;
}

/**
 * The caller token: `SUPERVISOR_CALLER_TOKEN`, else the file named by `supervisor.callerTokenFile`,
 * else `caller_token` in `<agent dir>/supervisor-connection.json`. `undefined` sends no header.
 */
export function supervisorCallerToken(
	settings: Settings | undefined,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const fromEnv = env[SUPERVISOR_CALLER_TOKEN_ENV]?.trim();
	if (fromEnv) return fromEnv;
	const file = settings ? cfgSupervisorCallerTokenFile.get(settings)?.trim() : "";
	if (file) return readTrimmed(path.resolve(expandTilde(file)));
	return connectionCallerToken();
}
