/**
 * Display helpers for unified sessions and canonical projects.
 */

import type { UnifiedSessionProject, UnifiedSessionSummary } from "../types";
import type { Tone } from "../ui/Badge";

/** Project display name: recorded name, then checkout basename, then the identity; never guessed. */
export function projectLabel(project: UnifiedSessionProject): string {
	if (project.name) return project.name;
	const path = project.gitRoot ?? project.cwd;
	const base = path
		?.replace(/[\\/]+$/u, "")
		.split(/[\\/]/u)
		.pop();
	return base || project.id || "Unknown project";
}

/** Agent product plus its named role when it differs (`omp · scout`). */
export function sessionAgentLabel(session: Pick<UnifiedSessionSummary, "agent" | "agentName">): string {
	return session.agentName && session.agentName !== session.agent
		? `${session.agent} · ${session.agentName}`
		: session.agent;
}

/** Badge tone for an AgentsView health grade (A best, F worst). */
export function healthTone(grade: string): Tone {
	const letter = grade.trim().charAt(0).toUpperCase();
	if (letter === "A" || letter === "B") return "ok";
	if (letter === "C") return "warn";
	if (letter === "D" || letter === "E" || letter === "F") return "bad";
	return "neutral";
}

/** Short form of a session ID for subtitles (`01a0eb9d…`). */
export function shortSessionId(id: string): string {
	const bare = id.replace(/^(?:agentsview|gateway|supervisor):/u, "");
	return bare.length > 12 ? `${bare.slice(0, 8)}…` : bare;
}
