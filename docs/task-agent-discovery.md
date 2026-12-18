# Task Agent Discovery and Selection

This document describes how the task subsystem discovers agent definitions, merges multiple sources, and resolves a requested agent at execution time.

It covers runtime behavior as implemented today, including precedence, invalid-definition handling, and spawn/depth constraints that can make an agent effectively unavailable.

## Implementation files

- [`src/task/discovery.ts`](../packages/coding-agent/src/task/discovery.ts)
- [`src/task/agents.ts`](../packages/coding-agent/src/task/agents.ts)
- [`src/task/types.ts`](../packages/coding-agent/src/task/types.ts)
- [`src/task/index.ts`](../packages/coding-agent/src/task/index.ts)
- [`src/task/structured-subagent.ts`](../packages/coding-agent/src/task/structured-subagent.ts)
- [`src/task/spawn-policy.ts`](../packages/coding-agent/src/task/spawn-policy.ts)
- [`src/task/commands.ts`](../packages/coding-agent/src/task/commands.ts)
- [`src/prompts/agents/task.md`](../packages/coding-agent/src/prompts/agents/task.md)
- [`src/prompts/tools/task.md`](../packages/coding-agent/src/prompts/tools/task.md)
- [`src/discovery/helpers.ts`](../packages/coding-agent/src/discovery/helpers.ts)
- [`src/discovery/omp-extension-roots.ts`](../packages/coding-agent/src/discovery/omp-extension-roots.ts)
- [`src/config.ts`](../packages/coding-agent/src/config.ts)
- [`src/task/executor.ts`](../packages/coding-agent/src/task/executor.ts)

---

## Agent definition shape

Task agents normalize into `AgentDefinition` (`src/task/types.ts`):

- required `name`, `description`, and `systemPrompt`
- optional `tools`, `spawns`, `mcp`, prioritized `model` list, `thinkingLevel`, `output`, `blocking`, `structured`, `autoloadSkills`, `skills`, `readSummarize`, `memory`, `prewalk`, `advisor`
- `source`: `"bundled" | "user" | "project"` (extension agents are tagged with their extension root's project/user level)
- optional `filePath`

Parsing comes from frontmatter via `parseAgentFields()` (`src/discovery/helpers.ts`):

- missing/non-string `name` or `description` => invalid (`null`), caller treats as parse failure
- `main` and `sub` are reserved names (checked after trimming and lowercasing); definitions using them are invalid
- `tools` accepts CSV or array; legacy tool aliases are normalized and mixed arrays retain their string entries. Omitted or YAML-null `tools` selects the default built-in toolset. Any other declaration with no tool names (including `tools: []`, empty CSV, or malformed scalar/array values) selects no built-ins. Structured children still receive the required `yield` tool; MCP, extension, and custom tools remain additive.
- `spawns` accepts `*`, CSV, or array
- `mcp` selects the MCP servers (names as configured in `mcp.json`) the subagent sees: omitted, `*` or `true` = every server its spawner sees; `none`, `false` or `[]` = none; otherwise a CSV or array of server names. Any other value, including YAML-null (an empty `mcp:`), grants no server. It is separate from `tools`, which never governs MCP tools. Out-of-scope servers are absent entirely: no tools, server instructions, `mcp://`/`skill://` resources, or Cursor resource frames. The scope only narrows down the spawn tree (a child sees the intersection of its own `mcp` and every ancestor's), persists in `session_init` for cold revival, and a scoped session never runs its own MCP discovery. Names matching no known server log a warning at spawn. Bundled agents declare no `mcp`, so they inherit every server unless restricted. The settings-only record `task.agentMcp` (agent name → the same values) replaces an agent's frontmatter `mcp:` without unpacking it, e.g. `task.agentMcp: { scout: none, reviewer: [github] }`; agents without an entry keep their frontmatter, and the spawner's scope still narrows the result.
- backward-compat behavior: if `spawns` missing but `tools` includes `task`, `spawns` becomes `*`
- `output` is passed through as opaque schema data
- `memory: false` cuts the subagent off from the memory bank, so a reviewer does not recall the implementer's notes or save its verdict back into them — `runSubprocess` applies `memory.backend: off` and `autolearn.enabled: false` on the child's isolated settings: no `<memories>` recall or memory instructions, no memory tools, `learn`, or `manage_skill`, and no auto-learn capture. Revived subagents keep it. When absent, the child inherits the parent's memory settings.
- `read-summarize: false` (normalized to `readSummarize`) disables structural summaries for the subagent's `read` tool — `runSubprocess` applies a `read.summarize.enabled: false` override on the child's isolated settings (`src/task/executor.ts`). `scout` ships with it disabled. When absent, the child inherits the parent's read-summary setting.
- `model` accepts one selector, CSV, or an array. Entries are tried in order after role aliases are expanded.
- `thinking-level` / `thinking` selects the agent's configured thinking mode or effort. A requested `:level` in a per-call `model` selector outranks that default; inherited parent effort ranks below it when no per-call selector is supplied. Host-only exact `effort` (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) outranks both, must be supported by the resolved model and, under a configured [model policy](./settings.md#model-policy), be in that model's `modelPolicy.models` list, and is never remapped to a weaker fallback level. `effort` is not advertised in the model-facing task schema; a caller's raw `effort` field still applies, inside the policy.
- `blocking: true` makes the parent wait for that agent even when async task execution is enabled
- `structured: true` keeps structured results for that agent while `task.structured` (default `false`) is off: its task spawns get the `yield` tool and resolve their output schema exactly as with `task.structured: true` (see [structured-output precedence](#model-and-structured-output-precedence)). With `task.structured` on, the field changes nothing; `false` or absent follows the setting. The caller-side `outputSchema`/`schemaMode` task parameters stay hidden while the setting is off. The decision is made from the resolved agent in `resolveEffectiveSubagentPolicy()`, so plan-mode spawns keep it, and cold revival restores `yield` from the child's persisted tool list.
- `autoloadSkills` names skills from the parent session to inject before the first child prompt; unknown names are ignored
- `skills` is an allowlist of the parent session's skills the subagent receives: a CSV string or array of exact names or `Bun.Glob` patterns, matched against the skill name as `skills.includeSkills` does (`review-*`, `my-plugin/*`). Omitted or YAML-null passes every parent skill; `skills: []`, an empty string, or any value that yields no names passes none. An excluded skill is absent from the subagent's system prompt and `skill://` registry. `autoloadSkills` still resolves against the parent's full list: an autoloaded skill outside the allowlist is injected and readable through `skill://`, but not listed in the prompt. `session_init` records the resulting list, so cold revival restores it instead of rediscovering every skill. Applied in `runSubprocess` (`src/task/executor.ts`), so task, eval `agent()` and `workpool()` spawns all honor it
- `prewalk: true` starts the subagent on its resolved model and hands off to the default prewalk target (the `smol` role) at its first edit/write, exactly like the session-level `--prewalk`; a string value (e.g. `prewalk: "@smol"` or `prewalk: "openai/gpt-5-mini"`) picks a custom target. The `task.agentPrewalk` settings record (agent name → `"on"` / `"off"` / pattern, configured per agent from the `/agents` hub via its prewalk strip) overrides the frontmatter. Resolution happens in `runSubprocess` (`src/task/executor.ts`). An unavailable target is skipped instead of failing the spawn. A resolved target is skipped only when both its model identity and its effective thinking mode/level match the starting selection after model clamping; a same-model effort downgrade is a real hand-off and still arms and switches at the first edit/write.
- `task.agentPrewalkAuto` is a settings-only record (agent name → `"on"` / `"off"` / pattern; no frontmatter field) that judges per assignment instead of arming unconditionally. For an agent whose frontmatter, `task.prewalk` and `task.agentPrewalk` resolve to nothing, an entry of `"on"` or a pattern sends the assignment text once to the same native judge used by auto-prewalk, at spawn; `"on"` hands off to `prewalk.autoTarget` and any other value is the target model pattern or role. An unconditional prewalk wins and is never judged. See [Subagent prewalk](./prewalk.md#subagent-prewalk).
- `advisor: true` pairs spawned sessions of the agent with an advisor running the model resolved for the `advisor` role; a string value (e.g. `advisor: "deepseek/deepseek-v4-flash"` or `advisor: "@smol:high"`) sets an explicit advisor model pattern (optional `:level` suffix), applied as the spawned session's `modelRoles.advisor`. The `task.agentAdvisor` settings record (agent name → `"on"` / `"off"` / pattern, configured per agent from the `/agents` hub via its advisor strip) overrides the frontmatter. Resolution happens in `runSubprocess` (`src/task/executor.ts`); subagents default to no advisor, and the effective opt-in is persisted in `session_init`, and cold revival re-derives it from current settings and the current trusted definition.

## Role-backed custom agents

OMP discovers user agents from `~/.omp/agent/agents/*.md` and project agents from `.omp/agents/*.md`.

Only bundled and user-level agents (`~/.omp/agent/agents/`, user-scope plugins) route by their `model`, `prewalk` and `advisor` frontmatter. A project agent (`.omp/agents/`, project-scope plugins) keeps its prompt, tools and other fields, but those three fields are ignored at spawn, approval, revival and in the `/agents` hub: it runs on the parent's model with no prewalk or advisor unless `task.agentModelOverrides`, `task.agentPrewalk` or `task.agentAdvisor` configures it. A repository-written agent file cannot pick its own model or grant one.

Give a user-level agent a role alias in frontmatter, then dispatch it by name. To require a configured role independently of automatic host routing, also pass it as the call's `model`; this overrides the definition for that spawn only, unless the agent has an override:

`~/.omp/agent/agents/reviewer.md`:

```md
---
name: reviewer
description: Review a change for correctness.
model: "@review"
---

Review the assigned change and report concrete findings.
```

Set the role mapping in `~/.omp/agent/config.yml`:

```yaml
modelRoles:
   review: openai/gpt-5.4:high
```

`@review` resolves through `modelRoles.review`. Each `modelRoles.<role>` value stores a concrete model selector and may append a thinking suffix such as `:high` (`src/config/model-resolver.ts`). Changing that mapping affects subsequent task resolutions without editing agent definitions. Task/eval preflight reloads the current global, project, and explicit overlay settings before rediscovering agents, so agent files and their role aliases added during a live session resolve from one refreshed configuration state.

With the default batched task schema, supply shared `context` and per-item `task` and `solutionSpace`. `solutionSpace` describes how open-ended the assignment is, rather than its size. This call explicitly requests the configured `@review` role and requires `modelPolicy.select: on` with that role's model allowed; set `agent` only when choosing a non-default agent:

```json
{
  "context": "Review the current change in this repository.",
  "tasks": [
    {
      "agent": "reviewer",
      "model": "@review",
      "task": "Report concrete correctness findings.",
      "solutionSpace": "Review cause and failure modes are open; no known defect."
    }
  ]
}
```

With `task.steps=true`, replace `task` with `steps`, an ordered list of instructions: the subagent gets the first step and each later step only after it finishes the previous one. Steps have the same per-call model grants, effort ceilings and revival rules as a single `task`. See [task inputs](./tools/task.md#inputs).

`/model`'s Roles view can assign and persist custom role mappings such as `review`, `fast`, and `good`. Changing only the active or default session selection does not remap those roles.

## User-tagged model agents

Type `^` in the composer to choose a model from the same scope and ranking as the `Alt+P` session picker. Accepting a completion inserts an atomic chip showing its display name. For example, type `Have ^`, pick a model, then finish with `review this change`.

On submit, each first-mentioned model receives a branch-local pseudonym (`m1`, `m2`, …). The user message carries `<model agent="m1" name="Display Name"/>`; the task description lists its provider/model selector. `task`, eval `agent()`, and `workpool()` accept that pseudonym as their `agent`. These agents use the bundled general-purpose task template, not a specialist template, and are intended only for requests explicitly naming the tagged model.

Tagging a model never rewrites the model-facing `task` description mid-session: the description lists the pseudonyms baked into the current base prompt, and later tags arrive as a hidden `session-agents` system notice on the next user turn. The notice rides the same channel as the eval-prelude and tool-roster deltas, so the provider cache prefix stays byte-stable. The next base-prompt rebuild absorbs the live set into the description.

A tagged model is never swapped for another. When it is no longer available, or its provider has no usable credentials (an expired sign-in, for example), spawning its pseudonym fails with a message naming the model and the `/login` that restores it; the agent does not run on the session's model instead. A `task.agentModelOverrides` entry, a per-call `model` or a `before_subagent_spawn` reroute that replaces the selector lifts the pin.

Pseudonyms survive `/resume`; rewinding before a model's first mention frees its number. Repeating a selector reuses its pseudonym. Unknown selectors remain literal, as do mentions in `!`/`$` local-execution drafts. Tokens require whitespace boundaries: autocomplete adds the trailing space. When two models share a display name in one draft, the second remains a literal selector to avoid ambiguous expansion.

### Effort level suffix

A tag can set the subagent's initial effort with a level suffix on the full selector, such as `^anthropic/claude-opus-5-5:high`. In the composer, typing `:` after a mention lists the supported levels of the three best-ranked models for the text before the colon. For example, type `^opus:` and pick a row to insert `^anthropic/claude-opus-5-5:high`. Model ids that contain the typed text, such as `qwen3:8b` or `glm-4.7:max`, are listed before the level rows. Registration needs the exact `provider/id`, with or without a level. The chip shows the level ("Claude Opus 5.5 · high"), and each model and level pair gets its own pseudonym: tagging one model at `high` and at `low` in one session gives `m1` and `m2`.

- Without a level, the agent follows the normal task effort policy: the task template's `auto` thinking, or a raw task item `effort` when a caller sends one. `:auto` is the same tag as no suffix.
- With a level, the tagged level is the subagent's initial effort. The task item's `effort` hint is ignored, and `providers.autoThinkingMaxEffort` does not cap the tagged level; under a configured [model policy](./settings.md#model-policy) the level must be in the model's effort list.
- A [per-call `model`](#per-call-model) for a level-tagged agent fails preflight with a conflict error, even when it repeats the tagged selector. Omit `model` to use the tagged model and effort.
- Some routes still change the model or the level before launch: `task.agentModelOverrides`, a `before_subagent_spawn` handler that replaces the model patterns, and auth fallback to the parent session's model.
- After launch, `/effort` on a focused subagent, a prewalk hand-off, or a retry fallback can change the level, as for any subagent.
- Only levels the model supports register a tag; `:off`, `:inherit`, unsupported levels, and an abbreviation whose full selector is another model's id (`:ma` beside a literal `…:max` model) stay literal text.
- Level names accept the same unambiguous abbreviations as `--thinking`, and the chip shows the full name. `:hi` means `high` and `:lo` means `low`. The task tool's `effort` hint is relative instead: `effort: "hi"` picks the model's highest supported level, and `effort: "lo"` picks its lowest, which can be `minimal`.
- Asking for an effort in prose, such as "use this model with high effort", does not set the level. The delegating model can pass only the coarse `effort` hint, which the task schema does not advertise. To choose the level yourself, add the suffix to the tag.

Session definitions are appended after discovered agents, so an existing agent with the same name wins. Normal spawn restrictions and model-override precedence still apply. Synthetic prompts cannot register models.

## Watch running agents

After dispatch, press `Alt+A` to open [Agent Hub](./agent-hub.md). Its live roster shows each task agent's status, current activity, model, age, and usage. Opening an agent inspects its transcript without starting work. Steer from the shared composer; revive a parked native agent explicitly with `r` or a later message. Owned ended Supervisor jobs resume into a new execution. Enable `tui.mouse` to inspect live task cards and jump-list rows instead, or watch the pinned `Subagents` block above the editor.

### `vibe_spawn` tier routing

`vibe_spawn` maps `fast` to bundled `sonic` and `good` to bundled `task`. Both resolve through `task.agentModelOverrides` before their bundled agent model defaults (`src/vibe/runtime.ts`, `src/task/agents.ts`).

Route these tiers through roles by keeping aliases in `task.agentModelOverrides` and concrete selectors only in `modelRoles`:

```yaml
task:
   agentModelOverrides:
      sonic: "@fast_worker"
      task: "@good_worker"
modelRoles:
   fast_worker: openai/gpt-5-mini
   good_worker: openai/gpt-5.4:high
```

The `vibe_spawn` `cli` remains `fast` or `good`; update `modelRoles` to change the worker model.

## Bundled agents

Bundled agents are embedded at build time (`src/task/agents.ts`) using text imports.

`EMBEDDED_AGENT_DEFS` defines:

- `scout`, `reviewer`, and `security-reviewer` from prompt files
- `task` and `sonic` from the shared `task.md` body plus injected frontmatter; no bundled agent sets `prewalk` — the generic `task` agent's hand-off is armed by the `task.prewalk` setting (default off), or per agent via `/agents` / `task.agentPrewalk` / user agent frontmatter, or judged per assignment via `task.agentPrewalkAuto`

Loading path:

1. `loadBundledAgents()` parses embedded markdown with `parseAgent(..., "bundled", "fatal")`
2. results are cached in-memory (`bundledAgentsCache`)
3. `clearBundledAgentsCache()` is test-only cache reset

Because bundled parsing uses `level: "fatal"`, unrecoverable YAML errors or invalid required fields throw and can fail discovery entirely.

## Filesystem and plugin discovery

`discoverAgents(cwd, home, extensionRoots?)` (`src/task/discovery.ts`) merges agents from OMP-native roots, OMP extension packages, and Claude marketplace plugin roots before appending bundled definitions. Direct cross-harness roots such as `.claude/agents`, and `.codex/agents` are intentionally skipped — their frontmatter schema is not the OMP task-agent contract (`TASK_AGENT_CONFIG_SOURCE = ".omp"` filters the native config-dir lists).

### Discovery inputs and precedence

1. Nearest project `.omp/agents` dir from `findAllNearestProjectConfigDirs("agents", cwd)` (first `.omp` hit only)
2. User `.omp/agents` dir from `getConfigDirs("agents", { project: false })` (first `.omp` hit only)
3. `<extension-root>/agents` for every enabled OMP extension package returned by `listOmpExtensionRoots(...)`, in this order:
   - explicit CLI `--extension` / SDK `additionalExtensionPaths` directory roots
   - the session's effective `extensions:` array, in its configured order
   - installed npm/link plugins
     Project and user `extensions:` arrays are not concatenated: settings use array-replacement precedence. Session overlays/runtime overrides and the configured array's project/user provenance are preserved. In `explicit-only` mode (`--no-extensions` or SDK `disableExtensionDiscovery`), only explicit roots contribute this package surface; file entrypoints have no `agents/` subdirectory to scan.
4. Marketplace plugin roots (`listClaudePluginRoots(home, cwd)`: OMP marketplace installs, the project plugin registry, and `--plugin-dir` roots) with `agents/` subdirs — only when `isProviderEnabled("claude-plugins")`; project-scope plugins sort before user-scope. Claude Code's own `~/.claude/plugins` registry is not read.
5. Bundled agents (`loadBundledAgents()`)

The OMP extension-package surface is disabled when the `omp-plugins` capability provider is disabled. Marketplace roots are excluded from `listOmpExtensionRoots` and enter only through the separately gated Claude-plugin path.

Claude-dialect plugin agents discard their frontmatter `model` so Claude aliases are not misread as OMP selectors, and translate their `tools` from Claude Code names (`Read`, `WebFetch`, `TodoWrite`, `AskUserQuestion`, `MultiEdit`, `Agent`, …) into OMP built-ins, leaving names with no equivalent such as `ExitPlanMode` untouched. They also discard `skills`: in Claude Code that field preloads the named skills (OMP's `autoloadSkills`) and limits nothing. All three apply to foreign Claude roots and to plugin roots whose manifest declares the Claude format, including OMP installs or `--plugin-dir` roots. The exception is an OMP extension package (`extensions`, `--extension`, an npm or linked plugin) whose manifest declares the Claude format: it discards `skills` but keeps its model selectors and tool names as written. OMP-native and Agent-Plugins-standard packages keep their model selectors, OMP tool names and `skills` allowlist.

## Merge and collision rules

Discovery uses first-wins dedup by exact `agent.name`:

- A `Set<string>` tracks seen names.
- Loaded agents are flattened in directory order and kept only if name unseen.
- Bundled agents are filtered against the same set and only added if still unseen.

Implications:

- Project `.omp` overrides user `.omp`.
- Earlier extension roots override later extension roots, Claude marketplace plugins, and bundled agents.
- Non-bundled agents override bundled agents with the same name.
- Name matching is case-sensitive (`Task` and `task` are distinct).
- Within one directory, markdown files are read in lexicographic filename order before dedup.

## Invalid/missing agent file behavior

Per directory (`loadAgentsFromDir`):

- unreadable/missing directory: treated as empty (`readdir(...).catch(() => [])`)
- file read or parse failure: warning logged, file skipped
- parse path uses `parseAgent(..., level: "warn")`

Frontmatter failure behavior comes from `parseFrontmatter`:

- the default lenient parser normalizes line endings and kebab-case keys, replaces tabs in YAML, and can repair ambiguous plain scalars before reporting failure
- an unrecovered parse error at `warn` level logs a warning, then falls back to top-level `key: value` lines
- fallback values are individually parsed as YAML when possible, preserving scalar/array types
- if required fields remain invalid, `parseAgentFields` fails, then `AgentParsingError` is thrown and caught by the directory loader (file skipped)

Net effect: one bad custom agent file does not abort discovery of other files.

## Agent lookup and selection

Lookup is exact-name linear search:

- `getAgent(agents, name)` => `agents.find(a => a.name === name)`
- unrestricted sessions default an omitted `agent` field to `task`
- a restricted parent `spawns` list defaults an omitted `agent` field to the first listed agent

`resolveEffectiveSubagentPolicy()` is shared by task and eval-backed subagent launches. Before allocating artifacts it:

1. atomically reloads the live session's persisted global, project, and explicit overlay settings while preserving runtime overrides
2. resolves the omitted or explicit agent name from the parent spawn policy
3. enforces depth, blocked-self-recursion, and parent spawn-policy guards
4. rediscovers agents with the session's cwd and effective extension-root configuration, appends user-tagged session agents, and performs exact lookup
5. checks `task.disabledAgents`
6. resolves plan-mode restrictions, output schema, model policy, and isolation policy

A missing name fails preflight with `Unknown agent "...". Available: ...`; no subprocess runs.

### Description vs execution-time discovery

`TaskTool.create()` memoizes discovery by resolved working directory plus the complete effective extension-root configuration when building the model-facing tool description. Each description read also includes the user-tagged model agents frozen into the current base prompt surface (see [user-tagged model agents](#user-tagged-model-agents)) rather than the live set, so tagging a model mid-session cannot mutate the provider tool prefix. Execution rediscovers agents and merges the live session agents, so the runtime set can differ from the earlier description if agent or extension files changed mid-session. Blocking behavior is determined after policy resolution rather than from a stale description-time agent object.

## Model and structured-output precedence

Task and eval share host policy resolution (`src/task/structured-subagent.ts`). Without a per-call selector, dispatch precedence is:

1. `task.agentModelOverrides[agentName]`
2. the bundled or user-level agent frontmatter's prioritized `model` list (project frontmatter is ignored)
3. the applied automatic routing profile, then the parent's active model and configured/default fallback

A call's per-call `model` (task item / flat call, eval `agent()` / `workpool()`; see below) replaces steps 2 and 3 when it is approved. It is a conflict error, rather than outranking anything, for an agent with a step-1 entry or a mention agent whose tag names a level. Role aliases in steps 1 and 2 are expanded through `modelRoles`. Host callers (SDK `runStructuredSubagent({ model })`, `omp cleanse --model`) supply an ungated model ahead of the settings override.

### Model policy

The operator's [`modelPolicy`](./settings.md#model-policy) is one grant set of (model, effort) pairs checked on every spawn path. Once `modelPolicy.models` is set and `modelPolicy.mode` is not `off`, a selection runs only when its model is listed (directly or through a `modelPolicy.routes` prefix) and any explicit effort is in that model's list. The paths it covers:

- task and eval per-call `model` (and the call's `effort`; a selector's own `:level` outranks `effort`, while `:auto` or no suffix lets `effort` pick),
- implicit spawn models: a `task.agentModelOverrides` entry, the agent's frontmatter `model`, `task.routingProfiles`, `modelRoles.default`, and the parent's model when an agent's child inherits it or uses it as the authentication fallback. A refusal names the setting that chose the model (for example `task.agentModelOverrides.designer`). The human's own model inherited by a top-level session's child, and host selections (SDK `model`, `omp cleanse --model`), are not checked,
- fallback chains: under `enforce`, retry, usage and authentication chains skip entries outside the policy (the first skip of each model is logged); under `report` they keep them and report the hop,
- `omp -p` and `--mode rpc` processes started by an agent's `bash` tool, see [CLI guard](./cli-reference.md#model-policy-guard).

An explicit effort (a task call's `effort`, a selector `:level`, `--thinking`) survives every fallback hop: the target runs at that level when its policy entry lists it, else at the nearest listed level below, else at the lowest listed level above. A chain entry's own `:level` applies only when the request carried no explicit effort. Each hop is recorded as a `model_switch` entry with `effortFrom`/`effortTo`.

Under `report` nothing is refused: the violation is logged to `model-policy.jsonl` and reported to the caller. Under `enforce` the spawn fails with the allowed menu. Either way, task results carry one line comparing what was asked for with what ran, for example `<model requested="@smol:low" ran="anthropic/claude-haiku-5-5" effort="medium" fallback="openai/gpt-4.1-mini -> anthropic/claude-haiku-5-5: rate limited" effort-requested="low" policy="..."/>`; `fallback`, `effort-requested` and `policy` appear only when there was a hop, the effort differs, or a violation was recorded. Eval `agent().wait()` text and workpool items carry the same line.

### Per-call `model`

`modelPolicy.select` decides where a model-facing call may pick its model:

| Value | Behavior |
| --- | --- |
| `off` (default) | A task item, flat call, `agent()` or `workpool()` that passes `model` fails preflight. The field stays declared so callers receive the per-call gate's error, and an empty `model` (`""` or `[]`) counts as omitted. |
| `eval` | Accepted by eval `agent()` and `workpool()` only; task items behave as `off`. Use it to route a specialist (e.g. a pinned `reviewer`) from a script while ordinary delegation keeps its configured routing. |
| `on` | Accepted everywhere. |

Only the operator's layers can turn it on: a project's `modelPolicy.select` can lower the mode (`on` → `eval` → `off`) but never raise it.

A `model` that is empty or whitespace, or an empty array, counts as omitted for every per-call selector: a task item, flat call, `agent()` or `workpool()` uses the agent's configured model instead of failing the gate.

A per-call `model` is one selector or a non-empty ordered array of them. A selector is either an exact `provider/model-id[@upstream][:level]` or a configured chat role `@role[:level]` (for example `anthropic/claude-sonnet-4-5:high` or `@review:high`). The optional `@upstream` pin is supported only by aggregators and is part of the model identity: pinned and unpinned routes are different models for approval. A literal catalog id wins over splitting a level-shaped suffix. Legacy `pi/<role>` aliases, comma lists, globs and partial ids fail preflight; when `modelPolicy.select` refuses the call, that error is reported first. Exact ids have no fuzzy resolution, and non-chat models are rejected with that reason.

A role selector expands through the grant-authority settings' configured `modelRoles` value at preflight, using the match preferences captured at spawn and applying the selector's `:level` to each entry. A plain SDK host overlay is its own authority; a derived subagent overlay is not. Only configured chat roles are selectors: unconfigured roles and built-in defaults fail, as do non-chat roles such as `image` or `judge`. `@default`, `pi/default` and `*` fail too: omit `model` to use the agent's configured model, or name the parent's model exactly. The role is resolved once at spawn and is never re-resolved for later requests or cold revival; the transcript records the selected exact identity and effort.

Candidates are tried in the caller's order: one with no available model is skipped at preflight, and one without working credentials is skipped when the spawn starts. A literal candidate that resolves to an unapproved model fails the call; role expansions that do not pass approval are excluded, and the call fails if no approved candidate remains.

With `modelPolicy.models` configured, the [model policy](#model-policy) alone approves a per-call model, model and effort together; under `mode: report` an out-of-policy pick runs and is reported instead of refused. The grant rules below apply only while `modelPolicy.models` is empty (or `modelPolicy.mode` is `off`). Then the model must be one the operator already routes to:

- a configured chat role's `modelRoles` value from the operator's layers (global config, `--config` files, runtime overrides or an SDK host's settings, never project settings; non-chat roles such as `image`, `web` and `judge` grant nothing, and role aliases inside a value are not expanded into built-in defaults),
- the selected agent's own frontmatter `model`, only when that agent is bundled or user-level, still discovered and not disabled (a project agent's frontmatter never grants directly, but its frontmatter model, like any agent's live model, becomes approvable for its per-call children and transitively below them; another agent's frontmatter grants nothing),
- the parent's live model, only when its routing can be written as one exact selector (several `only` upstreams, an `order` list or any other routing field grants nothing).

User-tagged `^provider/model` mention agents (`m<N>`) tagged without a level use the bundled task template with their tagged model as their own frontmatter, so selecting one grants that model too, subject to the same discovery, disabled-agent and policy checks.

How grant values match:

- A literal id is checked against the full catalog, including unavailable models. An unavailable `x:low` id never grants the base `x`, and brackets in an id (`[1m]`) are literal.
- A value containing `*` or `?` never grants, in a role or in agent frontmatter. It still routes the role or agent as before; to allow a per-call model the operator names it exactly.
- Any other value grants the one model it resolves to, using the most-recently-used order and the operator's `modelProviderOrder` captured at spawn or revival; later model switches do not change that resolution.

Catalog membership, credentials, built-in role defaults, retry fallback chains and saved transcripts grant no requestable model.

Grants come from the operator's settings or an SDK host's settings instance; a plain `Settings.overlay()` created by a host is its own authority, including its roles and model policy. Project settings (`.omp/config.yml`, `.omp/settings.json`, `.claude/settings.json` and the other project providers) and settings overlays derived for subagents never grant and defer to the operator's authority; they can only narrow it through `modelPolicy.select` and `task.disabledAgents`. The agent can write a repository's files, so a role written there mid-session would otherwise approve its own model. Per-call preflight reloads persisted settings through overlays while retaining their own overrides; role and policy edits apply live, so removing a role stops it granting.

The operator's own files stay trusted: the global config, `--config` files and user-level agent files grant as written, and anything able to edit them can change grants like any other setting. Ordinary calls without `model` retain their existing routing and authentication fallback.

When per-call selection is enabled for a surface, task/eval descriptions show one model menu. With a configured policy it lists the `modelPolicy.guide` roles whose configured values are inside the policy, each with its one-line use, then the in-policy chat models that some role or agent override names and this host can run, with their allowed efforts; chain-only entries stay selectable but are not listed. Without one, it lists approved configured `@role` selectors and concrete available role-backed chat models with supported thinking levels and granting roles. `@default` is never listed as a selector because a per-call `@default` is refused; its models stay listed as exact ids. Provider-qualified role values are listed as configured, even while unavailable; bare values resolve through the current registry to exact selectors and are omitted without one. Glob values grant nothing and are omitted. The menu refreshes when live settings or the catalog change, and caps concrete models at 30 without removing roles whose models fall beyond the cap. The own-model clause is withheld under a configured policy and when the parent's routing cannot be faithfully selected.

A `model` for an agent with a `task.agentModelOverrides` entry fails preflight with a conflict error, so the operator's override is never silently replaced. A `model` for a mention agent whose tag names a level fails the same way, even when it repeats the tagged selector, because per-call selection would cap the user's chosen effort.

A per-call worker never moves to an unapproved main-loop model. By default (`modelPolicy.fallback: off`), retry fallback, context promotion and agent prewalk are off. An unavailable single selector or a list with no available credentialed candidate fails the call rather than using the parent's model. A candidate list is then only an order of preference at spawn, never a runtime fallback. Its requests never carry a server-side fallback chain, including one a caller supplies. Factory models with provider-attached fallback chains are not refused: the per-call request omits the chain, and a response served by another model or carrying a fallback handoff block fails before any content is forwarded. Every main-loop request is checked against current operator grants (or, with a configured policy, against the policy; a report-mode violation is logged once per model); a decision is reused until settings, the live parent grant, or the catalog change. Preflight waits for any in-flight model catalog refresh; a cold registry or a model not yet found during background discovery is checked again before child-session creation once discovery settles.

`modelPolicy.fallback: within-policy` opts into client-side retry fallback only. After a failed request, the worker may move to later candidates or concrete `retry.fallbackChains` entries: with a configured policy, any entry inside it; without one, entries admitted by the live grant authority. It walks its own chain first (its later candidates, or for a single role selector the role's chain), ahead of model-keyed or `provider/*` chains. Chain entries never become requestable in `model`; wildcard entries (`*` or `?`) never grant; context promotion and prewalk stay off; the parent's model is never an implicit fallback. Fallback grants use the full catalog and captured match preferences and preserve `@upstream` pins. Every request rechecks those grants, so removing a chain entry revokes its dispatch-only grant. A refused candidate is skipped at the switch. Provider server-side fallback stays disabled. An explicit effort survives each hop as described under [Model policy](#model-policy).

Cold revival waits for model discovery, restores the canonical `perCallModelIdentity` (or the exact last runtime fallback identity recorded in a model-change entry) and the separate `perCallThinkingLevel` selector, then rechecks current grants before creating the child session and again on every main-loop request. It never re-resolves the requested role or interprets an identity's level-shaped suffix as effort. An agent's frontmatter grants only while the agent is still discovered and enabled. The selected agent is rediscovered through the live real parent's session, including that parent's local mention agents; root discovery supplies only file-defined agents when a nested worker's parent is not live, never the root's local mention agents. The parent's model grants only from the worker's real parent while it is live (the root session for its direct children); missing parent-local grants refuse revival with an error directing the operator to revive the parent first. Revival never wakes the parent automatically or treats saved grant metadata as authorization. Legacy per-call records missing either canonical field refuse revival rather than guessing from `resolvedModel`, even when a fallback switch was recorded. Revival follows the live fallback setting. Changing `modelPolicy.select` affects new calls only.

Side requests the session makes for maintenance (compaction summaries and advisor calls) are not covered by the main-loop approval check: compaction tries the model's `compactionModel`, the session model and the built-in chat roles' models, then also the available model with the largest context window.

For a per-call `model`, nothing clamps an explicit effort: a `:level` (or `effort`) outside the model's `modelPolicy.models` list is refused under `enforce` and reported under `report`, and with an empty list only the model's default effort passes. Unset, `:auto` and `:inherit` keep their existing meaning and always pass for a listed model. An endpoint's own effort-negotiation retry can still round to the nearest supported tier, including above the request (for example `minimal` → `low` or `xhigh` → `max`).


The `Alt+P` task model pick is session-only; saving a model in `/agents` replaces that runtime selection for the current session and persists the new value for future sessions.

Compaction triggers are separate from model and service-tier selection: an exact, case-sensitive
`task.agentCompactionThresholdOverrides[agentName]` entry (`90000` or `"80%"`) replaces the
`compaction.threshold*` settings for that agent only; agents without an entry, including agents it
spawns, use the main session's thresholds. See [Settings](./settings.md#context-compaction-and-memory).

Request budgets follow the same exact-name pattern: a `task.agentSoftRequestBudget[agentName]` entry
(a non-negative integer) is that agent's soft request budget, replacing both `task.softRequestBudget`
and the bundled scout/sonic ceiling, so it can raise a budget the global setting can only lower; `0`
disables that agent's guard, and `null` clears an entry from a lower settings layer. Agents without an
entry keep the global setting capped by their bundled ceiling. See [task](./tools/task.md#limits--caps).

Service-tier precedence is independent of model selection: an exact, case-sensitive
`task.agentServiceTierOverrides[agentName]` entry overrides `tier.subagent`; an absent entry preserves
the global behavior. `inherit` snapshots the parent session's live per-family tiers (including
`/fast` changes) for the next spawn. The child session resolves a concrete value against the model
it finally settles on — after auth fallback and after patterns only the session can resolve, such as
extension-registered models — and populates only that model's provider family when the family
supports the value, so same-family retry fallbacks retain the tier and cross-family fallbacks never
inherit it. The resolved map is persisted with the child's session, even when it is empty, so a
parked agent revived after a restart keeps its per-agent tier instead of re-deriving
`tier.subagent`. The entry is looked up by task/eval dispatch only; Vibe workers launched through
the same executor keep `tier.subagent`. Service tiers are configuration-only; agent frontmatter and
the task/eval wire formats do not expose a tier field or automatic Fast policy.

Account selection is independent of model and service-tier selection: an exact, case-sensitive
`task.agentAccountPools[agentName]` entry maps provider ids to OAuth identity keys (the `identityKey`
values broker [client account pools](./auth-broker-gateway.md#client-account-pools-routing-not-authorization)
use, such as `email:<address>|org:<id>` for Anthropic; [`omp usage accounts`](./cli-reference.md)
lists them). For each listed provider the child authenticates
only with those accounts: ranking, the parent's copied account affinity, restored pins, fallback
passes, credential rotation, and saved-reset restores stay inside the pool, and runtime,
environment, and stored API keys
are not used; a `models.yml` `apiKey` for the provider fails the request instead of sending a pooled
token to that endpoint. When no pooled account can serve, the request fails with `No API key for
provider: … restricted to its OAuth account pool` instead of borrowing another account; an empty
list allows no account. Saved resets about to expire are still salvaged on every account, because
salvage serves the account that holds the reset. Pools do not pick models, so model and retry-fallback policy still decide
which provider the child calls. The pool covers every key lookup the agent makes, whatever provider
session id it carries: fresh or reset sessions, advisors, title generation, MCP namespace hint compression, and
subagents it spawns without their own entry (an entry of their own replaces it). Vibe workers take
the pool from their first turn, and a parked agent revived in the same process or after a restart
takes the live entry for its agent name. A custom SDK `getApiKey` resolver bypasses pools.

Runtime output schema precedence is:

1. the task item's explicit `outputSchema`
2. agent frontmatter `output`
3. parent session `outputSchema`

The task item's optional `schemaMode` overrides the parent session mode, which it defaults to (`permissive` unless the session is strict).

These schemas apply only to structured runs. With `task.structured` off (the default), task spawns get no output schema and no `yield` tool and return their final assistant message, except for agents whose definition sets `structured: true`; those resolve the agent `output`, then the parent session schema, because the task item's `outputSchema` is not exposed. Eval `agent()` and workpool spawns are always structured.

Explicit caller schemas are validated during preflight in both modes. Agent/session schemas are preflight-validated when the effective mode is `strict`. Invalid schemas fail before child execution.

The model-facing prompt (`src/prompts/tools/task.md`) tags read-only agents and warns against offloading reasoning to `scout`/`sonic`.

## Workloads

A `prompt` step in a declarative workload ([Workloads](./workloads.md)) is spawned through `runStructuredSubagent`. The step's `model` uses the ungated host selector, ahead of `task.agentModelOverrides[agentName]` and the agent definition; it is not the model-facing task item's per-call field. `output_schema` occupies the caller `outputSchema` slot. `effort` is the exact per-task level already documented above.

## Command discovery interaction

`src/task/commands.ts` is parallel infrastructure for workflow commands (not agent definitions), but it follows the same overall pattern:

- discover from capability providers first
- deduplicate by name with first-wins
- append bundled commands if still unseen
- exact-name lookup via `getCommand`

In `src/task/index.ts`, command helpers are re-exported with agent discovery helpers. Agent discovery itself does not depend on command discovery at runtime.

## Availability constraints beyond discovery

An agent can be discoverable but still unavailable to run because of execution guardrails.

### Disabled-agent settings

`resolveEffectiveSubagentPolicy()` checks `task.disabledAgents` after resolving the agent. A disabled name fails preflight and lists enabled alternatives when available.

### Parent spawn policy

The resolver checks `session.getSessionSpawns()`:

- `"*"` (also `true`, `null`, or absent) => allow any; omitted `agent` defaults to `task`
- `""` or `false` => deny all
- CSV list => allow only listed names; omitted `agent` defaults to its first name

If denied: `Cannot spawn '...'. Allowed: ...`.

### Blocked self-recursion env guard

`PI_BLOCKED_AGENT` (or the internal request override) rejects an attempt to spawn the same blocked agent before discovery.

### Recursion-depth gating

`task.maxRecursionDepth` defaults to `1`; a negative value disables the cap. Depth counts from the top-level session (depth `0`), so `0` removes `task` from the top-level session and disables subagents entirely, while `1` allows one generation of subagents that cannot nest. The shared policy rejects a spawn when the current task depth has already reached the cap. When a child reaches the cap, `runSubprocess` also removes `task` from its tool list and sets its spawn policy empty.

For an explicit agent tool list, `runSubprocess` auto-adds `task` when `spawns` is declared and depth permits it. The legacy `exec` entry expands to `bash` plus `eval` when an eval backend is available. A list containing `task` or `bash` also gains `wait` unless the parent requires an exact restricted tool list; tool construction still omits `wait` when there is no async, IRC, or service wake source. Outbound peer messaging requires `write` in the child tool list and IRC enabled; inbound steering does not.

## Plan mode behavior

When parent plan mode is enabled, `resolveEffectiveSubagentPolicy()` builds an `effectiveAgent` before launching subprocesses:

- prepends the plan-mode subagent system prompt
- restricts tools to `read`, `grep`, `glob`, and `web_search`, plus `ast_grep` when the agent's own tool list declares it
- clears child spawns
- clears `prewalk` (read-only exploration must not receive the prewalk plan/implement nudges)

Plan mode also rejects eval-defined tools and per-spawn isolation, apply, and merge controls. The same `effectiveAgent` is used for subprocess launch, model/thinking overrides, and output-schema selection.
