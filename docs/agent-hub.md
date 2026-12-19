# Agent Hub

Agent Hub is the interactive TUI for watching and controlling workers associated with the current session. Native subagents and session-owned Supervisor jobs share transcript focus, the composer, and capability-aware controls. The main agent is not listed because its conversation is the ambient session view.

The Hub also discovers parked subagents from the current session's persisted artifacts when a session is resumed. Advisor transcript files appear as read-only rows.

## Open the Hub

| Input          | Behavior                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `Alt+A`        | Open or close Agent Hub through `app.agents.hub`. This opens the roster even when it is empty. |
| `Ctrl+S`       | Open or close the same Hub through the legacy `app.session.observe` action.                    |
| Double-tap `←` | Open the Hub from an empty main-session editor when the current session has an agent to show.  |

Run `/hotkeys` to see the active chords. Remap either action in `~/.omp/agent/keybindings.yml`:

```yaml
app.agents.hub: Alt+A
app.session.observe: Ctrl+S
```

The double-`←` gesture is not a keybinding action. While focused on a subagent, double-`←` returns to the main session instead of opening the Hub.

## Roster and inspector

The roster updates from the session's agent registry and progress events. Its responsive rows show:

- observed status (`running`, `idle`, `parked`, or `aborted`), readable agent name, parent, and unread IRC count;
- independently observed session title when available, model role, resolved model, and age since last activity;
- assigned task or observed current activity, not an invented completion percentage;
- cost, active time or elapsed span (including elapsed minutes), request count, tool-call count, and tokens.

An owned Supervisor job uses that same shape. Its launch/display name is a short agent name — a backend title when that title is already a name, otherwise a deterministic CamelCase name such as `SleepHaiku`. Its independently observed OMP session title is separate. The raw `sub_` id stays in the inspector; names and titles never become routing addresses. The route tag is `SUPERVISOR`, with resolved model and effort only when observed.

Running Supervisor time advances from an observed backend elapsed span or execution start. Native runtime uses the current run's observed start/progress, not registry age after revival. Terminal durations freeze at their confirmed observation; missing timing stays unknown. A terminal backend job is not shown as executing merely because transcript capture or result delivery is still draining. Tool rows show a short argument preview, not raw JSON.

The completion card uses the same readable name, then the worker's report, with route, host, and job id as secondary identity. `remote` spawn renders as an agent card; other operations stay compact. The `machines` block shows configured launch targets, while `list` shows session IDs, machine aliases, and reported host identities. An optional spawn `name` is display-only. Job-scoped status, result, steer, cancel, schedule, and events operations use the exact `sub_` id.

The header aggregates status and usage across measured agents. The roster opens **By parent**, grouping children under their parents. Press `t` to switch to the stable, operationally ordered flat roster or back; selection is preserved, and the choice is not persisted across Hub openings. Press `/` to search by agent id, display name, or task summary. For rows without a task, the filter searches the displayed activity instead.

Press `f` to cycle **All**, **Running**, and **History**. History includes retained idle, parked, aborted, and terminal agents; completed/failed outcomes are shown when known. The running badge is not a count of all retained history. Native history remains attached to its original session; this filter does not recreate discarded ephemeral records.

On a wide terminal, the selected agent's inspector appears beside the roster. On a narrow terminal, press `Tab` to replace the roster with it. The inspector adds:

- the current tool and arguments, last intent, and retry state;
- context-window use when available;
- parent and child lineage;
- output and patch paths, plus isolated-worktree branch metadata when present.

Metrics depend on the progress or persisted usage data available for that agent. Missing data appears as `usage —` rather than an estimate.

### Roster controls

| Key or input                | Action                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `j` / `k`, `↑` / `↓`, wheel | Select an agent.                                                                         |
| `Enter` or click            | Open the selected agent.                                                                 |
| `t`                         | Toggle flat and parent/child views.                                                      |
| `/`                         | Filter agents by id, display name, or task summary.                                      |
| `f`                         | Cycle All, Running, and History status filters.                                          |
| `1` / `2`                   | Switch between Agents and Activity sections.                                             |
| `Tab`                       | Toggle the inspector on narrow terminals.                                                |
| `PageUp` / `PageDown`       | Scroll an open inspector.                                                                |
| `r`                         | Revive a parked or killed native agent or resume an eligible ended Supervisor job.       |
| `x`                         | Kill and release a native agent, or cancel an owned Supervisor execution.                |
| `Esc`                       | Clear an active filter first, then close the narrow inspector or the Hub.                |

Native revival applies to parked and killed (`aborted`) agents; explicit revival reloads their retained history. Supervisor resume requires confirmed session, machine, model, and effort metadata; it creates and focuses a new owned execution while retaining the old result. Repeating resume without text opens that successor. A subsequent text submission to the old execution is rejected with its draft retained; select the successor to send it. `x` is immediate: native workers are tombstoned, while Supervisor workers receive a backend cancellation request. It is not a turn-interrupt action.

## Supervisor jobs

With `supervisor.mcpUrl` configured, Supervisor jobs launched from this session appear in the Agents roster beside native subagents. Jobs owned by other sessions are not listed.

Host discovery is separate from this session-owned roster:

- `remote({op:"machines"})` shows the Supervisor host and every configured launch alias, including hosts with no registered sessions. Descriptions, hostname/platform/architecture, known working directories, and declared launch capabilities help choose placement. Pass the exact returned `id` as `spawn.machine`; omitting it selects the Supervisor host. Inventory is not proof that a host is online or reachable.
- `remote({op:"list"})` shows registered OMP sessions and running steerable Supervisor children with their `agent_id`, machine alias, and optional reported host identity. Grok webhook peers are excluded unless explicitly requested with `includeGrok:true`; included peers are configured/unobserved, not running or steerable sessions. For placement, use the inventory `id` rather than a session ID or a hostname inferred from metadata. Listing a foreign session does not adopt it into the Hub, and an empty list does not imply an empty host inventory.

Both operations call Supervisor directly, without a Bifrost orchestration dependency. They do not probe hosts, register sessions, or launch work.

Open a session-owned job with a live, steerable RPC connection to use its shared worker composer. Parent control can steer the current run; an explicit follow-up waits until the agent would otherwise finish/yield, not merely its next tool iteration. Both recheck ownership and backend availability before delivery. Ordinary peer IRC uses non-interrupting aside delivery instead. Use the roster to inspect or explicitly resume an owned ended Supervisor child. Failed sends retain the worker's draft, including newer text typed while delivery was pending.

## Activity log

Press `2` for the combined activity log; `1` returns to the roster. The log includes responses, tool calls, IRC messages, and lifecycle activity. `Enter` opens the selected entry's agent transcript at that entry when an anchor is available.

- `f` cycles All, Errors, Responses, and Tools filters.
- `s` cycles the scope between all agents, the selected agent, and its subtree.
- `/` searches the activity log.
- `Space` toggles following the newest entry; manual selection pauses following.
- `Esc` clears the search first, then closes the Hub.

## Read and steer a subagent

For a normal native subagent or owned Supervisor child, `Enter` or click focuses the main TUI on that worker and closes the Hub. Opening a parked or ended worker only inspects its history; it does not revive or launch work. The transcript, status line, and editor then belong to that worker:

1. Read its live transcript, partial replies, and tool activity.
2. Type a message and press `Enter` to steer a running turn or prompt an idle native agent. An explicit send can revive a parked native agent or resume an eligible ended Supervisor job when its capabilities allow it.
3. Use `app.message.followUp` (normally `Ctrl+Q` or `Ctrl+Enter`) to queue work for when the agent would otherwise finish/yield. `app.retry` (normally `F5` or `Alt+R`) resumes the focused worker when available. For native workers, `.` and `c` activate that worker and resume its unanswered last message without adding a synthetic continue prompt; remote-worker resume uses its own backend capability.
4. For a live native agent, change its model or thinking level with `Alt+P`, `/switch`, `Ctrl+P`, `Shift+Tab`, or `/effort`. These switches are session-only and leave the main session alone. `/model` and `Alt+M` open the same session-only picker, because role assignments configure the main session. Historical and Supervisor views remain capability-dependent.
5. Press `Esc` with an empty editor, or double-tap `←`, to return to Main. Each view retains its own draft; navigation preserves Main's pending work.

`Ctrl+C` first clears a nonempty draft. With an empty composer it interrupts a live native turn without killing the worker. Supervisor turn interruption is unavailable and explains that termination is through Hub `x`; it never silently becomes cancellation. The shared double-`Ctrl+C` exit and shutdown recovery behavior remain available.

Unavailable actions explain their capability restriction. Supervisor workers do not accept images or expose the local editable message queue, and commands must not fall through to Main. A native scout's filesystem read-only permission does not prevent steering, revival, or termination. Advisor transcripts remain read-only.

Agent-attributed IRC and other internal inputs use distinct, expandable transcript cards rather than human prompt bubbles. Sender/body metadata drives the IRC presentation, with optional readable name, observed title, and route beside the stable sender ID. Those labels never change addressing or reply matching. Authoritative agent source metadata supplies provenance; human prompts remain human, and literal user XML does not grant agent provenance. `Ctrl+O` exposes original protocol text. Trusted system wrappers and assistant reasoning wrappers have display-specific presentation while stored history and model-facing text remain unchanged.

Contexts without local worker focus use the Hub's full-screen transcript viewer instead, including collab guests and advisor rows. The viewer incrementally tails file-backed transcripts and provides input only when messaging is allowed.

## Completion cards and recovery

Worker results use agent-style cards with readable names, honest terminal outcomes, and secondary Supervisor/host/job identity. Confirmed execution duration is frozen at termination; unknown duration is omitted rather than replaced with the job's age. An exit code alone is not proof of a timeout. Tool results and artifact errors remain available in live and replayed transcripts.

If a live context accepts a completion but its durable consumed acknowledgement fails, acknowledgement retries do not inject that completion again. Saved terminal results can be delivered while the Supervisor is offline; genuinely unpersisted delivery remains recoverable in a new context.

## Pinned jump list and click to focus

While subagents run, a pinned `Subagents` block above the editor lists every live agent — sync task calls and detached background spawns alike.

The list stays short: it shows a few rows plus an expander (`display.pinnedAgents: collapsed`, the default), lists everything (`full`), or hides entirely (`off`). Clicking the expander toggles between the two while `tui.mouse` is on.

Set `display.subagentLivePreview: true` to add a second line under each row showing what that agent is doing: its current tool call (or, between calls, the most recent one) with a one-line detail, plus the elapsed time once a call runs longer than five seconds. Off by default.

Enable `tui.mouse` to click live subagent cards and jump-list rows directly in the main session, without opening the Hub first. A click focuses that card's most recent worker (a jump-list row focuses its exact worker), without reviving a parked agent. Hovering a live target lights it up first, so you can see what a click will open.

Only rows currently in the live viewport are clickable — retired transcript rows live in terminal scrollback, where clicks cannot map back to content. Enabling capture changes terminal gestures while on: text selection becomes Shift+drag, and the terminal reports wheel ticks to omp instead of scrolling, so plain wheel scrolling stops; scroll with the terminal's keyboard scrollback keys or turn capture off. Off by default.

## Persisted agents and advisors

Opening the Hub for a persisted session scans that session's artifact tree. Historical subagent JSONL files become parked rows; a killed agent's tombstone keeps it aborted until it is revived, which removes the tombstone. Nested subagents retain their parent/child lineage. Output and patch artifacts are attached to the corresponding inspector row.

Advisor transcript files (`__advisor*.jsonl`) appear as `advisor`-kind rows under their owning session. They are observability records, not peers:

- their transcripts can be opened and followed;
- they cannot be messaged;
- they cannot be revived;
- they cannot be killed.

Collab does not replicate advisor rows or serve their transcripts to guests; the host also rejects advisor chat, revive, and kill requests by id.

## Related surfaces

Agent Hub is the human-facing live session view. Adjacent commands and internal URLs serve narrower purposes:

`/agents` is a separate agent-definition/settings hub, not the live roster. It manages discovered agents, enable/disable state, model overrides, prewalk, and advisor selection.

- `/jobs` prints a snapshot of running and recently settled asynchronous tool jobs. It does not replace the per-agent transcript or control view. `/jobs kill <id>|all` cancels running jobs from the command line.
- `history://<id>` gives the coding agent a concise transcript for a live/parked subagent or a retained on-disk transcript.
- `agent://<id>` resolves a subagent's saved final output artifact; it is not the live transcript. Before that artifact exists, a registered agent resolves to its status, the `yield` payloads it has submitted so far, and its latest assistant text.
- `write agent://<id>` steers or follows up with a normal subagent; `agent://all` broadcasts to visible live peers (main agent only; a subagent's broadcast is refused). Messaging a parked or killed subagent revives it. `read history://` lists registered agents and retained on-disk transcripts, refreshing the caller root's persisted roster first, the same as `history://<id>` lookups.
- `read proc://` lists background jobs and project services; `read proc://<id>` inspects status/output without consuming delivery.

Advisor rows are intentionally excluded from the agent-facing peer roster, `history://` index, and `agent://` messaging workflows.

See also [Task Agent Discovery and Selection](./task-agent-discovery.md), [Collaboration](./collab.md), and [Advisor, WATCHDOG.md, and WATCHDOG.yml](./advisor-watchdog.md).
