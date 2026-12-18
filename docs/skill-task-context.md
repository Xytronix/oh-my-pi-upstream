# Task-aware skill suggestions

For referential follow-ups, the skill selector can use a bounded extract of the current session branch. It does not replace the user's message or construct new authorization.

## When context is used

The preparation boundary recognizes short follow-ups such as `Continue`, `Do that`, `Fix those too`, `Go ahead`, and supported German equivalents. Standalone requests and greetings retain their previous behavior. This is a deterministic set of supported forms, not a semantic guarantee that every reference is understood.

At most 64 historical messages are inspected. Up to four text quotations are retained, each capped at 1,500 characters. The latest normal assistant reply is marked `unverified-assistant`. Actual user text is marked `historical-user`; synthetic, custom, agent-attributed, tool-result, and thinking content is excluded. A user anchor is required. Traversal stops at the latest substantive user request, with short continuations permitting access to the preceding anchor. Quotes carry source indices and timestamps for the current snapshot. Credential-shaped text is redacted before retrieval. Long quotes retain both ends and mark omitted text.

These quotations are relevance evidence only. They are not a complete obligation ledger, a permission check, or a substitute for the main agent's conversation. Explicit references are extracted exclusively from the current request. Historical mentions cannot grant explicit access to hidden skills or revive previously granted permissions. The selector may still need manual discovery after compaction or an ambiguous reference.

## Candidate selection and model input

Current-request and historical-context candidate lists use the same existing lexical ranker. They are interleaved, with current-request candidates first, deduplicated, and kept within the 64-candidate bound. Mandatory skills, current explicit requests, and their dependencies retain the separate deterministic path.

Both Jev stages receive the unchanged request and a separately labeled context object when available. Context contributes to state identity, byte budgets, and the existing privacy/cancellation checks. The stable system prompt is not rewritten. There is no additional judge call and no change to the three ordinary recommendation cap. This can add some relevant tokens to a follow-up's judgment call; it is a quality change, not a claim that every request becomes smaller.

## Evaluation

Run:

```sh
bun scripts/eval-skill-task-context.ts
bun test packages/coding-agent/test/decision/skill-task-context.test.ts packages/coding-agent/test/decision/skill-task-replay.test.ts packages/coding-agent/test/decision/skills-panels.test.ts
```

The 28-case replay covers follow-ups, standalone tasks, topic changes, and no-skill inputs against a synthetic catalog with distractors. It measures whether expected candidates survive retrieval and whether the cap holds. It does not measure Jev semantic accuracy, completed engineering tasks, calibrated probabilities, or billed tokens. Keep those outcome evaluations separate from these regression tests.

## Related quality controls

Rule compliance after edits is distinct from skill selection. A potential turn-end reviewer should use source-linked, file-scoped rules, deterministic lint checks where possible, complete change evidence, explicit abstention, and labeled positive/negative examples. It should begin advisory, not automatically block work or rewrite code. No Abide hooks, semantic rule-enforcement service, semantic retrieval backend, or compaction-coverage setting is installed or enabled by this change.
