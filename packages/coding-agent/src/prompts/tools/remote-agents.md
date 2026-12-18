# remote: registered agents

- `op:"list"`: live OMP sessions: registered agents plus running steerable jobs,
  not launch targets. Optional `machineFilter` (a machine alias), `query`
  (substring of id, name, host, session, cwd, model or title), `limit`. Only
  explicit `includeGrok:true` adds configured Grok webhook peers; configuration
  is not live execution. An empty roster does not mean there are no configured
  hosts. Agent IDs are not `spawn.machine` selectors.
- `op:"agent"`: `to` is an agent id from `list`: its state, queued and
  delivered prompt counts with short previews. `includeQueue` / `includeHistory`
  return the full queued and delivered prompt lists with their replies. For a
  `grok-*` peer, `requestId` returns one ask with its full answer.
- `op:"prompt"`: `to` + `message`: deliver a prompt into a registered agent.
  `mode` defaults to `aside` (non-aborting, as `write agent://<id>` does);
  `steer` interrupts, `follow_up` waits for its current turn. `waitFor`:
  `delivered` (default) waits for the agent to pick it up, `ack` waits for its
  reply, `none` returns at once; `waitSeconds` bounds the wait (default 10,
  120 for a `grok-*` peer, at most 300).
  A prompt left queued lands on the agent's next inbox poll; `agent` shows when.
  A `grok-*` ask without an answer yet stays open: the result carries its
  `request_id`; read the answer later with `agent` + `requestId`, never resend.
  Address a `sub_` job with `steer` or `message` instead.

## Rules

- `write` to `agent://<sub_id>` is the message path for a running child; `steer`
  is the explicit equivalent and reports delivery. `write` to `agent://<agt_id>`
  likewise reaches a registered agent; `prompt` is the explicit equivalent with
  mode and wait control.
- Jobs this session did not spawn are inspected read-only and are never adopted.
- Explicit Grok messages use the existing `write agent://<id>` path with one
  exact endpoint: `grok-chief-of-staff`, `grok-coding`, `grok-infra`,
  `grok-calendar`, `grok-email`, or `grok-research`. Generic labels such as
  `coding` or `cos` are not Grok addresses.
