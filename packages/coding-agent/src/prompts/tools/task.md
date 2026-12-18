{% if batchEnabled %}
Spawn `tasks[]` concurrently; IDs return immediately.
{% else %}
Spawn one agent; ID returns immediately.
{% endif %}
{% if hasBlockingAgents %}
BLOCKING agents return inline.
{% endif %}
{% if structured or hasStructuredAgents %}

# Results
{{ "`outputSchema`" if structured else "STRUCTURED agents'" }} parsed payload, even invalid: agent://<id> (field /<field>, nested /reports/0/data); invalid preview inline.
{% endif %}

{{ asyncGuidance }}

# Inputs
- `agent`: most specific{% if batchEnabled %}, inside each `tasks[]` item, NEVER at the top level{% endif %}.
  - Omit only for the default (`{{ defaultAgent }}`); NEVER name it.
{% if scoutAvailable %}
  - Read-only research MUST use `scout` only when files unknown.
{% endif %}
  - Prefer one agent to investigate + edit.
{% if batchEnabled %}
- `context`: shared (`# Goal`, `# Contract` interfaces); NEVER repeat per task.
- `wake`: `"each"` (default) delivers results as they land; `"all"` holds each briefly for its siblings (a slow one never holds the rest), then delivers them as one follow-up, and `wait` returns the batch.
  - `"each"`: each result actionable alone (integrate a slice while others run; act on the first finisher).
  - `"all"`: you act only on the set (merge {% if scoutAvailable %}scout or {% endif %}reviewer findings, compare designs, verify slices at the join). One result alone would get only "noted, waiting on the others" → `"all"`.
  - Top level: call default; a `tasks[]` item's `wake` overrides it (e.g. `"each"` for the result that unblocks you).
{% endif %}
{% if idleDelivery %}
- `deliver`: `"now"` (default) wakes you for each result (or batch); `"idle"` never wakes you: results ride along your next turn (the user's next prompt, another wake), or `wait` returns them. Use `"idle"` for work nobody needs before the user is back.
{% endif %}
{% if steps %}
- `steps`: ordered stages for one agent; each is sent only after it finishes the previous one. Earlier stages' reports arrive as progress messages; the last stage's result is returned.
  - First step carries `# Target` files/non-goals{% if batchEnabled %} beyond `context`{% endif %}.
  - Each step: one `# Change` stage.
  - Last step adds `# Acceptance` observable result.
  - Ordinary children start blank;{% if ircEnabled %} parent IRC steers immediately;{% endif %} large payloads via local://<path>, NEVER inline.
  - Independent work → separate tasks.
{% else %}
- `task`: self-contained (`# Target` files/non-goals, `# Change` steps/APIs, `# Acceptance` observable result).
  - Ordinary children start blank;{% if ircEnabled %} parent IRC steers immediately;{% endif %} large payloads via local://<path>, NEVER inline.
{% endif %}
- `name`: CamelCase ≤32, auto-generated if omitted; address agent by name.{% if structured %} `outputSchema` overrides agent/session schemas.{% endif %}
- `solutionSpace`: how open-ended the child's problem is: fix or design given, or which causes or designs remain open.
  - Volume of work does not widen it; NEVER mention sibling agents or coordination.
  - Examples: `one fix: rename, names given`; `one fix: slice end in paginate`; `single-flight cache load; races easy to miss`;
    `several retry API shapes; error classes to choose`; `deadlock cause open, no repro`
- `images`: optional image locator array{% if batchEnabled %}, per `tasks[]` item{% endif %}: exact readable paths/URLs or `attachment://N` for the parent's attachments, snapshotted into the child's initial prompt; omission forwards none. Children do NOT inherit conversation or tool results — include the locator here and explain the image task in `task`; do not `@`-mention the same image. Invalid/denied locators or image-incapable models fail before dispatch.
{% if evalToolsEnabled %}
- `tools`: eval-defined, run in your kernel.
{% endif %}
- `fallback`: `"none"` pins the worker to the resolved primary, including for a role. Do not combine with multiple model selectors. Rate limits may delay the worker; the parent receives retry notices.
{% if perCallModelEnabled %}
- `model`: one selector or an ordered array of them (first available wins), for this spawn only{% if batchEnabled %}; per `tasks[]` item{% endif %}. Omit unless needed; with it, context promotion and prewalk stay off. An agent's `task.agentModelOverrides` entry or user-chosen effort conflicts with `model`.
{{ modelMenu }}
{% endif %}
{% if structured %}
- `schemaMode`: default {% if strictSchemaDefault %}strict fails after retries; permissive warns{% else %}permissive warns after retries; strict fails{% endif %}.
{% endif %}
- `workerResult`: opt-in typed report{% if batchEnabled %}, per `tasks[]` item{% endif %}. `"status"`: the child yields `{status: "completed"|"blocked"|"retryable"|"needs_parent", summary, evidence[], requestedActions[]}`; `"lean4"` adds `leanProof`, required and checked on `completed`.{% if structured %} Excludes `outputSchema` and permissive `schemaMode`.{% endif %} The worker's assessment is separate from the run status and never authorizes action.
{% if isolationEnabled %}
{% if applyIsolatedChanges %}
- `isolated`: worktree; successful changes apply to parent.
{% else %}
- `isolated`: worktree; changes retained, not applied.
{% endif %}
{% endif %}

Shared edits need one integration owner; give each task its files{% if not batchEnabled %} and interfaces{% endif %}.
Tasks NEVER run full builds or whole test suites mid-flight; you run those once at the join. A check scoped to the task's own files that finishes in seconds is fine.

# Available Agents
{% if spawningDisabled %}Agent spawning is currently disabled.
{% else %}{% if hasModelMentions %}`m<N>` = user-tagged model (`<MDL id="<N>" agent="m<N>" name="…"/>`), not specialist; spawn only when user names it.
{% endif %}{% for agent in agents %}- `{{ agent.name }}`{% if agent.models %} (configured models: {% if agent.modelRole %}`{{ agent.modelRole }}` = {% endif %}{{ agent.models | join("`, else `") | wrap("`", "`") }}; {% if agent.pinned %}spawn fails if it is unusable{% else %}your model if none is usable{% endif %}){% endif %}{% if agent.readOnly %} (read-only, no edits){% endif %}{% if agent.tools %} (tools: {{ agent.tools | join(", ") }}){% endif %}{% if agent.blocking %} (BLOCKING; inline result){% endif %}{% if agent.structured %} (STRUCTURED; schema result){% endif %}: {{ agent.description }}
{% endfor %}{% endif %}
