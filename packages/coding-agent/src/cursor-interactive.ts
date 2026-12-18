import { normalizePlanTitle, planFileUrlForSlug } from "./plan-mode/approved-plan";

/** Completed and cancelled values of `agent.v1.TodoStatus`. */
const TODO_COMPLETED = 3;
const TODO_CANCELLED = 4;

export interface CursorInteractivePlan {
	name: string;
	overview: string;
	plan: string;
	todos: { content: string; status: number }[];
}

/**
 * Interactive-only answers for Cursor's plan and mode queries.
 * Print and RPC sessions never install one, so those frames stay rejected.
 */
export interface CursorInteractiveHost {
	switchMode(targetModeId: "agent" | "plan"): Promise<{ approved: true } | { rejected: string }>;
	createPlan(args: CursorInteractivePlan): Promise<{ planUri: string } | { error: string }>;
}

/** `local://<slug>-plan.md`, the path plan mode already tells the agent to write. */
export function cursorPlanFileUrl(name: string): { planUri: string } | { error: string } {
	const raw = name.trim() || "plan";
	try {
		const { title } = normalizePlanTitle(raw);
		const slug = title.replace(/-plan$/i, "") || title;
		return { planUri: planFileUrlForSlug(slug) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : "Plan name is not a usable file name" };
	}
}

/** Markdown body for the plan file. Empty when the request carried no text. */
export function renderCursorPlanMarkdown(args: CursorInteractivePlan): string {
	const title = args.name.trim() || "Plan";
	const overview = args.overview.trim();
	const plan = args.plan.trim();
	const todos = args.todos.filter(todo => todo.content.trim());
	if (!plan && !overview && todos.length === 0) return "";
	const sections: string[] = [];
	if (plan) sections.push(plan.startsWith("#") ? plan : `# ${title}\n\n${plan}`);
	else sections.push(`# ${title}`);
	if (overview && !plan.includes(overview)) sections.push(overview);
	if (todos.length > 0) {
		const items = todos.map(todo => {
			const box = todo.status === TODO_COMPLETED ? "x" : todo.status === TODO_CANCELLED ? "-" : " ";
			return `- [${box}] ${todo.content.trim()}`;
		});
		sections.push(["## Todos", ...items].join("\n"));
	}
	const text = sections.join("\n\n").trim();
	return `${text}\n`;
}
