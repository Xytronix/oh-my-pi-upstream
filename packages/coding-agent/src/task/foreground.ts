import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";

const FOREGROUND_TASK_EXECUTION: unique symbol = Symbol("foreground task execution");

export function foregroundTaskContext(context: AgentToolContext | undefined): AgentToolContext {
	return Object.assign({}, context, { [FOREGROUND_TASK_EXECUTION]: true }) as AgentToolContext;
}

export function isForegroundTaskExecution(context: AgentToolContext | undefined): boolean {
	return (
		(context as (AgentToolContext & { [FOREGROUND_TASK_EXECUTION]?: boolean }) | undefined)?.[
			FOREGROUND_TASK_EXECUTION
		] === true
	);
}
