Discover configured Supervisor hosts, spawn and steer jobs on them, reach registered agent sessions, and read saved conversations. Spawned jobs become tracked children of this session. Prefer `task` for local work; `remote` is for work that must run on another machine or outlive this process. OMP is the default; use a Grok webhook peer only when the user explicitly picks Grok.

Supervisor addresses jobs (`sub_` ids, launched by `spawn`: inspectable, steerable, cancellable, extendable, queueable) and registered agents (`agt_` ids from `list`: other people's enrolled sessions — show and prompt only, never launch/cancel/resume).

Ops: `machines` `models` `spawn` `status` `result` `cancel` `extend` `steer` `message` `schedule` `events` `jobs` `link` `list` `agent` `prompt` `sessions` `session`. `to`/`message` carry the target id and text. Per-op fields and paging: `help://remote/jobs`, `help://remote/agents`, `help://remote/sessions`.

- `machines` and `list` call Supervisor directly; neither needs Bifrost. Use the exact returned host alias and `sub_`/`agt_` ids — never assume `local` or that an agent id is a `spawn.machine`.
- `steer`/`message` reach a RUNNING `sub_` job; `prompt` reaches an `agt_` agent. Mixing them fails.
- A spawn receipt is not completion; results auto-deliver. NEVER poll `status`/`result`;{% if endTurn %} end your turn.{% else %} once nothing else is left, call `wait`: it blocks until a child settles.{% endif %}
- `model` takes the task tool's selectors; they resolve here, under this session's model policy, before a job is launched. Steering a finished job you own continues it as a new job on the same session where its machine can resume; elsewhere spawn a new one. Destination `cwd` resolves on the destination.
- `fallback:"none"` pins the resolved model, including for a role. A rate-limited job can wait until its deadline; extend or cancel it if needed.
