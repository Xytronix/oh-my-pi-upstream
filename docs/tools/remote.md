# remote

> Discover configured Supervisor hosts, spawn and steer jobs on them, reach registered agent sessions, and read saved conversations. Spawned jobs become tracked children of the session.

## Source

- Entry: `packages/coding-agent/src/tools/remote.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/remote.md`
- Per-op references (served as `help://remote/<topic>`):
   - `packages/coding-agent/src/prompts/tools/remote-jobs.md`: hosts, models, spawn, schedule and job control.
   - `packages/coding-agent/src/prompts/tools/remote-agents.md`: registered `agt_` sessions.
   - `packages/coding-agent/src/prompts/tools/remote-sessions.md`: saved conversations.

## Availability and approval

- Offered only when `supervisor.mcpUrl` points at a Supervisor's streamable-HTTP `/mcp` endpoint; without it the tool is absent and a call reports that Supervisor is not configured.
- Read approval. Use `task` for local work; `remote` is for work that must run on another machine or outlive the current process.
- `supervisor.refuseFailedRespawn` (default on) refuses a spawn that repeats a job this agent spawned that failed, was canceled or timed out since the user's last message.

## Operations

`op` selects one of `machines`, `models`, `spawn`, `status`, `result`, `cancel`, `extend`, `steer`, `message`, `schedule`, `events`, `jobs`, `link`, `list`, `agent`, `prompt`, `sessions` or `session`. `to` and `message` carry the target id and text.

- `machines` lists launch targets; a row's `id` is the exact `spawn.machine` selector. `list` lists registered sessions and running steerable jobs.
- Jobs (`sub_` ids, from `spawn`) can be inspected, steered, cancelled, extended and queued. Registered agents (`agt_` ids, from `list`) can only be shown (`agent`) and prompted (`prompt`).
- `steer`/`message` reach a running `sub_` job; `prompt` reaches an `agt_` agent.
- `model` takes the task tool's selectors and resolves under the session's model policy before launch; `fallback: "none"` pins the resolved model.
- `workerResult` applies to `spawn` only.

## Outputs

Spawn and schedule return a receipt, not a completion: results of tracked jobs are delivered to the session automatically, so the model ends its turn or calls `wait` instead of polling `status`/`result`.

## Errors

- No `supervisor.mcpUrl`: the call fails and no local substitute is launched.
- `workerResult` on any op but `spawn`.
- Mixing `steer`/`message` with an `agt_` id or `prompt` with a `sub_` id.
- Supervisor errors are returned as ordinary tool errors.
