# decide

> Evaluate one bounded advisory Choice, Score, Noul, or native Box question without executing the selected action.

## Source

- Entry: `packages/coding-agent/src/tools/decide.ts` (`DecideTool`)
- Shared manual decision path: `packages/coding-agent/src/decision/eval-bridge.ts`
- Decision safeguards: `packages/coding-agent/src/decision/index.ts`
- Registration: `packages/coding-agent/src/tools/index.ts`

## Registration / Visibility

- Requires `decision.tool.enabled = true`; the tool is hidden by default. Restart the session after changing tool availability.
- Evaluation also requires a non-`off` `decision.backend` and a non-`off` `decision.manual.mode`. Both default to `off`. `decision.manual.backend` defaults to `inherit` and can select a backend when the global backend is enabled.
- `decision.manual.mode = suggest` returns advisory answers; `automatic` still does not execute or approve anything through this tool. `shadow` evaluates in the background and returns a foreground abstention.
- `decision.eval.enabled` independently gates the eval `decide()` and `rank()` helpers; it does not enable or disable this tool.
- Metadata: `strict = true`, approval category `read`.

## Inputs

`EntryType` below means a string, JSON object, JSON array, or `null`; nested JSON may also contain finite numbers and booleans. Existing text rubrics remain valid. Structured instructions retain their content when combined with `question`.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `question` | `string` | Yes | Nonempty bounded question. |
| `options` | `array` | Yes | Strings or candidate objects with optional string `id`, string `label`, and `text: EntryType`. Use an empty array for Box, or when supplying Noul criteria or explicit Score levels. |
| `state` | `string`, `object`, or `array` | Yes | Evidence to evaluate. Supply relevant facts, not permissions or executable instructions. |
| `kind` | `choice`, `score`, `noul`, or `box` | Yes | Answer contract. Box is native and advisory only. |
| `instructions` | `EntryType` | Yes | Evaluation rubric, combined with the question without flattening structured content to text. |
| `criteria` | `{ true: EntryType, false: EntryType }` | No | Optional Noul support/non-support descriptions. Omit for Box; Box rejects criteria. |
| `levels` | `EntryType[]` | No | Score rubric, ordered low to high; otherwise derived from options. Requires 2–10 levels. Omit for Box. |
| `assets` | reference-to-image map | No | Base64 images `{ type?: "image", format: "png" \| "jpg" \| "jpeg", data_base64: string }`. Each reference must appear in state, instructions, or criteria, not only as an object key. |
| `headers` | `Record<string, string>` | No | Explicit per-request native headers, overriding model/default headers case-insensitively without overriding selected authentication or framing. |
| `deadlineMs` | positive `number` | No | Per-call deadline, capped by `decision.manual.deadlineMs`; cannot extend the configured deadline. |

Choice requires 1–255 candidates. String candidates receive zero-based string IDs and labels (`"0"`, `"1"`, …). Candidate objects default `id` to that index, `label` to the ID, and `text` to the label or ID. IDs and labels must each be unique.

Box requires `options: []`, no criteria/levels, and an image visible in state or its instructions. Select the `typesafe` decision backend and a compatible native judge-role model; that backend name does not require a provider named TypeSafe. Pass `headers: { "TypeSafe-Danger-Zone-Images": "true" }` deliberately. [Vendor documentation](https://docs.typesafe.ai/images.md) supports images on JEV 1.13/1.14 and Box on JEV 1.14; compatible third-party SystemOne routes may also support them. Images and Box are experimental, not production-ready.

`TypeSafe-Danger-Zone-Long-Context: true` is a separate explicit header opt-in: the documented 64k-total/32k-per-question context becomes 262k for both. Neither danger-zone header is enabled automatically, and native-only inputs never fall back to completion or deterministic coercion.

## Outputs

Text contains `Authority: advisory`, `Selection never confers permission or approval.`, `Applied: []`, a reason, and the JSON result under `Scores:`. Structured details contain `authority: "advisory"`, `applied: []`, and `result`.

- Choice: `choice` is the selected local candidate ID, not necessarily its text or label.
- Score: `score` is in `[0, levelCount - 1]` and may be fractional; a returned `legend` preserves its structured entries.
- Noul: `noul` is in `[0, 1]` and carries no confidence value. It measures support against the supplied criteria, not permission or a calibrated probability of correctness.
- Box: `box` contains finite normalized `top`, `bottom`, `left`, and `right` coordinates, with strict `top < bottom` and `left < right`. Its finite `[0, 1]` confidence has `confidenceKind: "native"` and no probability map; it is not completion self-report confidence.
- Choice and Score may include `probabilities` and `confidence` when supplied by the backend. Missing confidence is not treated as certainty.
- Results include `abstained`, a machine-readable `reason`, and backend `provenance` when available. Abstentions additionally include `abstainReason`, omit a usable answer, and mark the tool result `isError: true`.
- Invalid input or thrown errors return advisory details with `error` instead of `result`, also with `isError: true`.

## Flow and Side Effects

1. Validate candidate and state shapes.
2. Check the tool enable flag and build one uncached manual decision question.
3. Apply the shared backend, mode, privacy, state-size, recursion, deadline, concurrency, spend, and result-validation safeguards.
4. Return the advisory answer or explicit abstention; no selected action is executed.

Depending on configuration, evaluation can call a completion backend or the native judge-role/SystemOne backend and record decision metadata. Assets and headers retain the same enable, privacy, state-size, recursion, deadline, concurrency, spend, and provenance gates. Image evidence is tier 3 and counts against the existing byte budget; encoded image bytes are not passed through text redaction. Box is restricted to the manual recommend-policy path, even when another feature is automatic. Project settings cannot raise a decision mode above its global value or widen trusted-global privacy settings.

## Limits and Errors

Disabled/off backends, shadow mode, unsupported or oversized catalogues, privacy restrictions, excessive state, recursion guards, exhausted budgets, timeouts, cancellation, malformed or incomplete answers, and stale snapshots can abstain. Callers must handle abstention rather than treating it as approval or silently inventing an answer.

Selection never confers tool permission, user consent, correctness certification, or approval. Ordinary eligibility checks, tool approval, and independent verification remain required. See [Decision Layer](../../packages/coding-agent/docs/decision-layer.md) for configuration and backend policy.
