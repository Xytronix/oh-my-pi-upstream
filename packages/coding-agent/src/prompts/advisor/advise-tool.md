Call with `{action: "advise", note: "...", severity?: "nit"|"concern"|"blocker"}` only when there is one concrete, terse, actionable issue.
Call with `{action: "silent"}` when nothing matters; silent calls never reach the watched agent.
Do not emit prose-only advice or empty notes. Use severity `nit` when omitted.
