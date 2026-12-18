/**
 * Fork-only settings (not in upstream). Kept out of upstream's per-domain
 * `settings.ts` modules so upstream merges never conflict on them; registered
 * as their own domain in `./all-settings`. Each `ui.tab`/`ui.group` still places
 * the setting next to its upstream siblings in the settings panel.
 * Fork edits to upstream-owned settings stay in upstream's modules.
 */
import { register } from "./registry";

// ── session ──

export const cfgModelEffortChangeWarning = register({
	id: "model.effortChangeWarning",
	type: "enum",
	values: ["auto", "always", "off"] as const,
	default: "auto",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Warn On Effort Change",
		description:
			"Confirm before a model switch lands on a different thinking effort than the one in use. `auto` only asks when the target model cannot change effort without re-reading the cached prompt prefix; `always` asks for every tier change; `off` switches silently.",
		options: [
			{ value: "auto", label: "When it costs reprocessing" },
			{ value: "always", label: "Every tier change" },
			{ value: "off", label: "Never" },
		],
	},
});

export const cfgModelPersistQuickSwitch = register({
	id: "model.persistQuickSwitch",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Persist Quick Switch",
		description:
			"Save the quick picker's pick (alt+p, /switch) to the 'default' role as well, so the next session starts on the model you last picked. Off keeps quick switches session-only.",
	},
});

export const cfgModelHandbackOnSwitch = register({
	id: "model.handbackOnSwitch",
	type: "enum",
	values: ["ask", "always", "never"] as const,
	default: "ask",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Hand Back On Switch",
		description:
			"After a quick switch (alt+p, /switch) while the last turn was interrupted (failed, refused, aborted, or stopped mid-tools), continue that work on the new model — like /handback. Ask shows a dialog, Always continues without asking, Never only switches.",
		options: [
			{ value: "ask", label: "Ask", description: "Offer to continue the interrupted turn on the new model." },
			{ value: "always", label: "Always", description: "Continue the interrupted turn automatically." },
			{ value: "never", label: "Never", description: "Only switch; type a prompt to continue." },
		],
	},
});

export const cfgModelsRefreshIntervalMinutes = register({
	id: "models.refreshIntervalMinutes",
	type: "number",
	default: 30,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Model Refresh Interval",
		description:
			"Re-check provider catalogs this often while a session runs, so newly published or withdrawn models appear without `omp models refresh` and a restart. Each check queries the providers directly, exactly like the refresh command. 0 refreshes once at startup only.",
		options: [
			{ value: "0", label: "Startup only" },
			{ value: "15", label: "Every 15 minutes" },
			{ value: "30", label: "Every 30 minutes" },
			{ value: "60", label: "Hourly" },
			{ value: "240", label: "Every 4 hours" },
		],
	},
});

export const cfgProvidersClientVersionChannel = register({
	id: "providers.clientVersionChannel",
	type: "enum",
	values: ["newest", "stable", "pinned"] as const,
	default: "pinned",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Vendor Client Version",
		description:
			"Which published vendor CLI version omp reports to the backends that gate model availability on it — Codex, Anthropic, Gemini CLI, Antigravity, and Cursor. `newest` follows the highest version the vendor has published, pre-release trains included, where new models land first; `stable` follows the vendor's stable channel; `pinned` uses the versions compiled into this build and makes no lookup at all.",
		options: [
			{ value: "newest", label: "Newest published (incl. pre-release)" },
			{ value: "stable", label: "Latest stable" },
			{ value: "pinned", label: "Pinned in this build" },
		],
	},
});

export const cfgRetryTransientFallbackAfter = register({
	id: "retry.transientFallbackAfter",
	type: "number",
	default: 2,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Transient Retries Before Fallback",
		description:
			"Same-model retries a transient failure (dropped socket, stream abort, 5xx, short throttle) gets before the fallback chain is consulted. Quota, billing and authentication failures still fail over immediately. 0 restores switching on the first error.",
		options: [
			{ value: "0", label: "Switch immediately" },
			{ value: "1", label: "After 1 retry" },
			{ value: "2", label: "After 2 retries" },
			{ value: "4", label: "After 4 retries" },
		],
	},
});

export const cfgRetryCacheHoldMaxMs = register({
	id: "retry.cacheHoldMaxMs",
	type: "number",
	default: 60_000,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Cache Hold Before Fallback",
		description:
			"Pay-per-token models only (not subscription logins): when the failing model's prompt cache is still warm and the provider's retry window is at most this long, wait on the same model instead of falling back, so the retry is billed at cache-read prices. Holds end inside the provider's documented cache lifetime (Anthropic 5 min or 1 h, OpenAI GPT-5.6+ 30 min, otherwise 5 min) and never outlast the retry budget. 0 disables.",
		options: [
			{ value: "0", label: "Never hold" },
			{ value: "30000", label: "30 seconds" },
			{ value: "60000", label: "60 seconds" },
			{ value: "120000", label: "2 minutes" },
		],
	},
});

// ── session/context-settings ──

export const cfgCompactionCoverageCheck = register({
	id: "compaction.coverageCheck",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Coverage Check",
		description:
			"After compaction or handoff, check missing user requirements against later instructions and completion evidence; append bounded advisory quotes. Uses the shared judgment privacy and authentication controls.",
	},
});

export const cfgCompactionImageJudge = register({
	id: "compaction.imageJudge",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Judge Image Retention",
		description:
			"When a request carries more images than the provider allows, ask the judge which older images the current task still needs and drop the rest, instead of dropping the oldest. Images of the current turn are never dropped, and pasted images get a protection bias. Any judge failure or timeout drops the oldest as before.",
	},
});

export const cfgCompactionImageJudgeDeadlineMs = register({
	id: "compaction.imageJudgeDeadlineMs",
	type: "number",
	default: 3500,
});

export const cfgSnapcompactFrameJudge = register({
	id: "snapcompact.frameJudge",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Judge Snapcompact Frames",
		description:
			"With Snapcompact Tool Results on, ask the judge whether the current task needs each new tool result's exact text: results it does stay text, so low-relevance results become frames first. Any judge failure or timeout keeps the deterministic choice.",
	},
});

export const cfgSnapcompactFrameJudgeDeadlineMs = register({
	id: "snapcompact.frameJudgeDeadlineMs",
	type: "number",
	default: 3500,
});

// ── advisor ──

export const cfgAdvisorDisabled = register({
	id: "advisor.disabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Disable All Advisors",
		description:
			"Hard opt-out for main and child advisors, including explicit flags, commands, and agent definitions. A global opt-out cannot be lowered by project settings.",
	},
});

// ── task ──

export const cfgTaskRoutingConservativeProfile = register({
	id: "task.routingConservativeProfile",
	type: "string",
	default: "",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Conservative Routing Profile",
		description:
			"Explicit host role profile used when classification is disabled, unavailable, or abstains. The mapped role must be configured; no registry-first fallback is used.",
	},
});

export const cfgTaskRoutingProfiles = register({
	id: "task.routingProfiles",
	type: "record",
	default: {} as Record<string, string>,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Routing Profiles",
		description:
			"Explicit task-category to configured-role roster. Generated hints are independently classified; only the role primary and explicit fallback chain can execute.",
	},
});

// ── tools ──

export const cfgAsyncCompletionGraceMs = register({
	id: "async.completionGraceMs",
	type: "number",
	default: 250,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Background Completion Grace",
		description:
			"Hold the next model request this long at a tool boundary when a background job is running, so a job about to finish rides that request instead of costing a separate turn. 0 disables the wait.",
		options: [
			{ value: "0", label: "Never wait" },
			{ value: "250", label: "250 ms" },
			{ value: "500", label: "500 ms" },
			{ value: "1000", label: "1 second" },
		],
	},
});

export const cfgDeepResearchEnabled = register({
	id: "deep_research.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Deep Research",
		description: "Enable the deep_research tool for multi-source research reports",
	},
});

export const cfgSupervisorMcpUrl = register({
	id: "supervisor.mcpUrl",
	type: "string",
	default: "",
	ui: {
		tab: "tasks",
		group: "Supervisor",
		label: "Supervisor MCP URL",
		description:
			"Streamable-HTTP endpoint of a Supervisor sidecar (its /mcp URL). When set, hub send to unknown agt_*/sub_* ids falls back to Supervisor prompt instead of failing. Empty disables the fallback.",
	},
});

export const cfgSupervisorCallerTokenFile = register({
	id: "supervisor.callerTokenFile",
	type: "string",
	default: "",
	ui: {
		tab: "tasks",
		group: "Supervisor",
		label: "Supervisor Caller Token File",
		description:
			"File holding this host's Supervisor caller token, sent as X-Supervisor-Caller-Token on every Supervisor call so the Supervisor's policy.json can identify the caller. SUPERVISOR_CALLER_TOKEN overrides it; empty falls back to caller_token in supervisor-connection.json.",
	},
});

export const cfgSupervisorRouteNames = register({
	id: "supervisor.routeNames",
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Supervisor",
		label: "Route Any Miss via Supervisor",
		description:
			"Also route non-agt_/sub_ misses to Supervisor (it resolves session names and job IDs too). Off by default so local typos fail fast instead of landing on a remote system.",
	},
});

export const cfgSupervisorRefuseFailedRespawn = register({
	id: "supervisor.refuseFailedRespawn",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Supervisor",
		label: "Refuse Respawning Failed Jobs",
		description:
			"Refuse a remote spawn whose name, session or task repeats a job this agent spawned that ended in error, was canceled or timed out since the user's last message. The agent reports the failure instead of retrying on its own; once the user asks again, the spawn runs.",
	},
});

// ── stats ──

export const cfgStatsJournaledGatewayClients = register({
	id: "stats.journaledGatewayClients",
	type: "string",
	default: "",
	env: { name: "PI_STATS_JOURNALED_GATEWAY_CLIENTS", parse: raw => raw },
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Journaled Gateway Clients",
		description:
			"Comma-separated gateway client directives: a client name includes it, !name opts it out. Other clients use automatic journal detection. PI_STATS_JOURNALED_GATEWAY_CLIENTS overrides this setting, including when empty.",
	},
});
