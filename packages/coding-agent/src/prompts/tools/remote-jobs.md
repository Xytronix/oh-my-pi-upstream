# remote: hosts and jobs

## Hosts

- `op:"machines"`: configured launch targets, including the Supervisor host
  and remote aliases even with no registered sessions. Returns `machines` and
  `count`; each row's `id` is the exact `spawn.machine` selector. Descriptions,
  host identity, `default_cwd`, and declared launch/session capabilities help
  placement. Inventory is configuration, not proof of reachability.
- `op:"models"`: optional `machine` (omitted = the default launch target),
  `query`, `limit`: that host's `@role` selectors, the fallback chain each role
  walks when its model fails, and with `query` its model ids with the thinking
  levels each supports. Ids differ per host; these are valid only there.
- Agent backends: a row whose `capabilities.launch.transport` is a vendor kind
  (e.g. `devin`) runs jobs on that vendor's cloud agent, not omp. Its `model`
  is a vendor mode, not the task menu (`claude-code` excepted: it takes the
  menu's Anthropic models), checked by Supervisor against your model policy
  through its `policy.model_ids` mapping; `op:"machines"` with that `machine`
  lists the modes and inventory kinds, and with `inventory` one inventory
  (`sessions`, `playbooks`, `knowledge`, `secrets` as metadata, `snapshots`,
  `platform`; `query`/`limit` filter). `spawn` takes vendor settings in
  `options` (devin: `repos`, `playbook_id`, `knowledge_ids`, `secret_ids`,
  `secret_env` names of Supervisor host variables, `max_acu_limit`,
  `platform`, `structured_output_schema`); `sessionId` messages an existing
  vendor session. status/result add `usage` (devin: ACUs), `url`, and PR
  links; steering a finished job sends a follow-up to the same session;
  cancel terminates and archives it.

## Jobs

- `op:"spawn"`: `message` carries the task. Optional `name` (a short display
  name such as `SleepHaiku`; a phrase is turned into one). Optional `machine`
  (exact `id` from `machines`; omitted = the default launch target, not
  necessarily the Supervisor host), `cwd`, `model`, `thinking`, `maxTime`
  (an integer with `ms`, `s`, `m` or `h`, e.g. `90m`; default `6h`),
  `sessionId` to resume, `tools` (omp tool names the job may use) and
  `maxCost` (USD budget, e.g. `"2.50"`). `model`: the task tool's menu, resolved
  here before the call exactly as a task pick is: a role to its configured
  model, then checked against this session's model policy (report runs and
  logs, enforce refuses) and sent as the exact `provider/id:level`. Omitted =
  the task tool's default worker model (`task.agentModelOverrides.task`, else
  `@task`, else your own model); with `sessionId` the resumed session keeps its
  model. On `claude-code` it must be an `anthropic/claude-*` model and runs at
  that model's default effort. `thinking`: one level the model allows. Returns
  the `sub_` job id. That id is the address for status, steer, and cancel.
  `name` is display-only.
  For OMP jobs, `fallback:"none"` pins the resolved model even for `@task` or
  another role. After normal retries, an eligible quota reset can resume the same
  job at most twice. Its deadline and cost limit still apply.
  Omit `fallback` to inherit the caller's chain, use `"chain"` for the host's
  chain, or supply only approved alternatives as a comma-separated list.
  Optional `wave`: spawn a wave's jobs back to back with the same `wave` name;
  their results then arrive together as one message once the last one settles
  (a failed or cancelled job counts as settled). A job spawned under that name
  after the wave was delivered starts a new wave.
  Optional `workerResult` (`"status"` or `"lean4"`, omp hosts only; refused on
  an agent backend and on every other op): the child is told to end with one
  standalone JSON object (`status` of `completed`, `blocked`, `retryable` or
  `needs_parent`, `summary`, `evidence`, `requestedActions`; `lean4` adds a
  `leanProof` that is checked in isolation, required on `completed`). Its
  delivered result and an owned `result` lead with a `Worker report` line:
  `valid` with the worker's status, `invalid` with the reason, or `none` when
  the run itself did not complete. That status is the worker's own account,
  separate from the job's run status, and authorizes nothing: no retry,
  permission or action follows from it. A job continued by `steer` keeps the
  contract; a replayed job launched elsewhere is not checked here.
- `op:"steer"`: `to` + `message`: inject input into a RUNNING job. Optional
  `mode`: `steer` (default) interrupts and changes what it is doing, `aside`
  lands without aborting the current turn, `follow_up` waits until that turn
  ends. A finished job this session owns continues as a new job on the same
  session (the reply names its id) when its machine lists the `resume` mode;
  otherwise spawn a new job.
- `op:"message"`: the Supervisor's alias of `steer`; same arguments.
- `op:"schedule"`: `to` + `message`: queue a prompt that starts as a new child
  after `to` finishes. Canceling the target cancels pending follow-ups too.
  A missing session never starts a fresh assignment. Accepts `model` (resolved like a spawn's;
  omitted = the target's model), `thinking`, `maxTime`, `cwd`.
- `spawn`/`schedule` durability options (refused, never sent unkeyed, when the
  Supervisor's `capabilities` do not report them):
  - `idempotencyKey`: a key unique per launch. Repeating it with the same
    arguments returns the original job or schedule (`replayed`) instead of
    launching again; different arguments are refused. A replayed job is never
    tracked twice: an ended one's result is not delivered again (read it with
    `result`), and one launched elsewhere is read with `status`/`result`.
  - `notifyOnCompletion: true` + `parentAgentId`: one durable completion
    callback (at least once; deduplicate on the job id) to an exact registered
    agent or session id from `list` (needs the `prompt` op) or a configured
    webhook id. The spawn's own lineage and result delivery are unchanged.
- `op:"status"` / `op:"result"`: `to` is the exact `sub_` job id. Both report
  `requested` (selector and effort asked for), the model and effort that ran,
  and `fallback from <selector> (<reason>)` when a turn ran on another model.
- `op:"cancel"`: `to` kills a running job; `scheduleId` instead drops a queued
  follow-up without touching the job that is running.
- `op:"extend"`: `to` + exactly one of `maxTime` (new total limit measured
  from the job's start, e.g. `8h`) or `add` (time added to its current
  deadline, e.g. `2h`). Units are required (`ms`, `s`, `m`, `h`); the total
  stays within 1s to 24h and the new deadline must be in the future. Only a
  RUNNING job; returns its new `max_time` and `deadline` (UTC). A shortened
  limit still ends the job as `timed_out` when it is reached.
- `op:"events"`: durable event log for `to`; `after` resumes past a sequence
  number, `limit` caps rows. A page past ~16k characters is cut at whole frames
  with a notice naming the `after` to resume from. Use to inspect progress
  without consuming a result.
- `op:"jobs"`: every job the Supervisor retains, finished ones included, newest
  first. `limit` sizes the page; `offset` continues from the returned
  `next_offset`. Read-only: listing a job never adopts it.
- `op:"link"`: `to` + `parents` (root session ids) adds secondary parents to a
  job this session owns. Linked sessions discover it in `jobs`, observe it,
  receive its result, and may steer/message/cancel/extend; `ack_capture` stays
  owner-only.
