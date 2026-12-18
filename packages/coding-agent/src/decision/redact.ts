/**
 * Outbound secret redaction for decision state (report §5.9 rule 1).
 *
 * Every string that can leave the host passes `redactMemorySecrets` *and* the
 * shared `CREDENTIAL_PATTERNS` list before serialization, and the dropped
 * field PATHS (never the values) are recorded in `DecisionState.redactedFields`.
 *
 * Paths, repo names and commit messages are deliberately NOT redacted: this
 * host runs the layer with `decision.privacy.mode: full-context`, so the only
 * hard rule is "no credentials". A privacy mode below `full-context` drops
 * whole field classes instead, which is a separate decision (see `resolve.ts`).
 */

import { redactMemorySecrets } from "../memory-backend/redact";
import { CREDENTIAL_PATTERNS } from "../secrets/patterns";

const REDACTED = "[REDACTED]";

// Compiled once: `CREDENTIAL_PATTERNS` is a static table, and each entry needs
// the global flag so `String.replace` sweeps every occurrence.
const CREDENTIAL_REGEXES: RegExp[] = CREDENTIAL_PATTERNS.map(pattern => {
	const flags = pattern.flags ?? "";
	return new RegExp(pattern.source, flags.includes("g") ? flags : `${flags}g`);
});

/**
 * Redact credential-shaped substrings from one string.
 *
 * Returns the input itself when nothing matched, so a clean payload allocates
 * nothing.
 */
export function redactDecisionText(input: string): string {
	let out = redactMemorySecrets(input);
	for (const regex of CREDENTIAL_REGEXES) {
		regex.lastIndex = 0;
		out = out.replace(regex, REDACTED);
	}
	return out;
}

export interface RedactionResult<T> {
	value: T;
	/** Dot/bracket paths of fields whose value was rewritten. Never values. */
	redactedFields: string[];
}

function walk(value: unknown, path: string, redactedFields: string[]): unknown {
	if (typeof value === "string") {
		const clean = redactDecisionText(value);
		if (clean !== value) redactedFields.push(path === "" ? "$" : path);
		return clean;
	}
	if (Array.isArray(value)) {
		let changed = false;
		const out = value.map((item, index) => {
			const next = walk(item, `${path}[${index}]`, redactedFields);
			if (next !== item) changed = true;
			return next;
		});
		return changed ? out : value;
	}
	if (!value || typeof value !== "object") return value;
	const source = value as Record<string, unknown>;
	let out: Record<string, unknown> | undefined;
	for (const [key, item] of Object.entries(source)) {
		const next = walk(item, path === "" ? key : `${path}.${key}`, redactedFields);
		if (next === item) continue;
		out ??= { ...source };
		out[key] = next;
	}
	return out ?? value;
}

/**
 * Redact a whole state payload, recording the paths that changed.
 *
 * The payload is returned unchanged (same reference) when it carried no
 * credential, which is the normal case and must stay allocation-free.
 */
export function redactDecisionPayload<T>(payload: T): RedactionResult<T> {
	const redactedFields: string[] = [];
	const value = walk(payload, "", redactedFields) as T;
	return { value, redactedFields };
}
