/**
 * Shrinks the Supervisor job journal older omp versions wrote. Those versions journaled one
 * checkpoint per one-second poll even when the poll only advanced the cursor, so a long remote job
 * left tens of thousands of entries that each repeat the job's whole progress and execution state.
 * Restore applies checkpoints in order and every such field is overwritten by the next checkpoint,
 * so a run of cursor-only checkpoints restores exactly like its last one chained from the first's
 * cursor. Current omp keeps cursor-only advances in memory and never writes such runs.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileEntry } from "./session-entries";
import { SUPERVISOR_JOB_TYPE } from "./session-persistence";

type Checkpoint = Record<string, unknown> & { fromCursor: number; cursor: number };

/** A checkpoint that carries no transcript and does not rebase it: only its cursor and replaced state matter. */
function cursorOnlyCheckpoint(entry: FileEntry): Checkpoint | undefined {
	if (entry.type !== "custom" || entry.customType !== SUPERVISOR_JOB_TYPE || !isRecord(entry.data)) return undefined;
	if (entry.data.action !== "checkpoint") return undefined;
	const checkpoint = entry.data.checkpoint;
	if (
		!isRecord(checkpoint) ||
		checkpoint.reset !== false ||
		checkpoint.linesRef !== undefined ||
		!Array.isArray(checkpoint.lines) ||
		checkpoint.lines.length > 0 ||
		typeof checkpoint.fromCursor !== "number" ||
		typeof checkpoint.cursor !== "number"
	)
		return undefined;
	return checkpoint as Checkpoint;
}

/**
 * Whether restoring `later` right after `earlier` leaves the same job state as restoring `later`
 * alone from `earlier`'s starting cursor: the chain is contiguous, the transcript generation is
 * the same, and nothing `earlier` adds survives `later` (a capture error accumulates, a lost
 * capture is sticky; everything else is replaced).
 */
function absorbs(later: Checkpoint, earlier: Checkpoint): boolean {
	return (
		earlier.cursor === later.fromCursor &&
		earlier.transcriptBase === later.transcriptBase &&
		(earlier.captureError === undefined || earlier.captureError === later.captureError) &&
		(earlier.captureLost !== true || later.captureLost === true)
	);
}

/** Every id an entry names besides its own and its parent, so a referenced entry is never removed. */
function collectReferencedIds(entry: FileEntry, ids: ReadonlySet<string>, into: Set<string>): void {
	for (const [key, value] of Object.entries(entry)) {
		if (key === "id" || key === "parentId") continue;
		if (typeof value === "string") {
			if (ids.has(value)) into.add(value);
		} else if (isRecord(value)) {
			for (const nested of Object.values(value)) if (typeof nested === "string" && ids.has(nested)) into.add(nested);
		}
	}
}

/**
 * Remove the cursor-only Supervisor checkpoints a later checkpoint of the same job absorbs, in
 * place: the kept checkpoint starts from the first removed one's cursor, and the child of a removed
 * entry is chained onto its parent. An entry another entry names, a branch point, and the last
 * entry (it marks the active branch) are kept. Returns how many entries were removed.
 */
export function collapseSupervisorCursorRuns(entries: FileEntry[]): number {
	const runs = new Map<string, FileEntry[]>();
	const closed: FileEntry[][] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SUPERVISOR_JOB_TYPE || !isRecord(entry.data)) continue;
		const key = `${String(entry.data.rootSessionId)}:${String(entry.data.endpointId)}:${String(entry.data.jobId)}`;
		const run = runs.get(key);
		const checkpoint = cursorOnlyCheckpoint(entry);
		const last = run?.at(-1);
		const previous = last && cursorOnlyCheckpoint(last);
		if (run && checkpoint && previous && absorbs(checkpoint, previous)) {
			run.push(entry);
			continue;
		}
		// Any other record of this job ends its run.
		if (run && run.length > 1) closed.push(run);
		if (checkpoint) runs.set(key, [entry]);
		else runs.delete(key);
	}
	for (const run of runs.values()) if (run.length > 1) closed.push(run);
	if (closed.length === 0) return 0;

	const candidates = new Set<string>();
	for (const run of closed)
		for (const entry of run.slice(0, -1)) if (entry.type !== "session") candidates.add(entry.id);
	const children = new Map<string, FileEntry[]>();
	const referenced = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "session") continue;
		if (entry.parentId !== null && candidates.has(entry.parentId)) {
			const list = children.get(entry.parentId);
			if (list) list.push(entry);
			else children.set(entry.parentId, [entry]);
		}
		if (!candidates.has(entry.id)) collectReferencedIds(entry, candidates, referenced);
	}
	const lastEntry = entries.at(-1);

	/** Removed entry id → its parent id. A removed entry has at most one child, which takes that parent. */
	const removedParents = new Map<string, string | null>();
	for (const run of closed) {
		let from = (cursorOnlyCheckpoint(run[0]!) as Checkpoint).fromCursor;
		for (let index = 0; index < run.length; index++) {
			const entry = run[index]!;
			if (entry.type === "session") continue;
			const checkpoint = cursorOnlyCheckpoint(entry) as Checkpoint;
			const kids = children.get(entry.id)?.length ?? 0;
			if (index < run.length - 1 && entry !== lastEntry && kids <= 1 && !referenced.has(entry.id)) {
				removedParents.set(entry.id, entry.parentId);
				continue;
			}
			if (checkpoint.fromCursor !== from && entry.type === "custom" && isRecord(entry.data)) {
				entry.data = { ...entry.data, checkpoint: { ...checkpoint, fromCursor: from } };
			}
			from = checkpoint.cursor;
		}
	}
	if (removedParents.size === 0) return 0;
	let write = 0;
	for (const entry of entries) {
		if (entry.type !== "session") {
			if (removedParents.has(entry.id)) continue;
			let parentId = entry.parentId;
			while (parentId !== null && removedParents.has(parentId)) parentId = removedParents.get(parentId)!;
			entry.parentId = parentId;
		}
		entries[write++] = entry;
	}
	entries.length = write;
	return removedParents.size;
}
