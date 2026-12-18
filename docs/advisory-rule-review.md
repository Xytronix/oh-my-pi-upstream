# Advisory turn-end rule review

The reviewer is opt-in and advisory. It reuses the existing TypeSafe decision backend, authentication, privacy restrictions, estimated spend controls, circuit breaker and journal. It does not install Abide, change permissions, block edits, modify source, or start another coding turn.

## Rules and activation

Enable `decision.ruleReview.mode: suggest` in trusted global configuration. The default remains off; a repository cannot elevate a disabled global mode. Full-context judgment privacy and an effective TypeSafe backend are required. Rules are explicit in `.omp/rule-review.json` at the Git worktree root. No rubric means no automatic review.

Each rule has an ID, repository-relative scope globs, an exact quotation from AGENTS.md/CLAUDE.md/RULES.md, and its start/end line numbers. Nested instruction files cannot govern files outside their directory. Quotation, rubric and source hashes are verified before and after review. No model invents or rewrites rules.

An optional `evidence` field declares what a rule needs:

- `changed-code`: a judgment about the supplied changed regions.
- `whole-file` (default): partial sections cannot produce a clean result.
- `repository`: a bounded local search cannot establish repository-wide absence; a model's clean result is downgraded to insufficient. Demonstrated violations can still be reported.

The two real OMP rules remain: reuse existing utilities (repository evidence), and sanitize tool-renderer output (whole-file evidence). Their source quotations and file scopes have not changed.

## Evidence and large files

Before a user turn, native VCS helpers capture HEAD and relevant pre-existing dirty/untracked contents without staging or changing the index. At terminal completion, changes are compared against that actual baseline, including commits made during the turn, new non-ignored files and deletions. An unchanged pre-existing defect is not considered new. The snapshot does not prove which process authored changes in a shared worktree.

Small files are supplied whole. For larger files, native line differences identify every changed region. Supported TypeScript/JavaScript function and method shapes are expanded to complete matched declarations when they fit; otherwise the changed lines and surrounding context are retained. Every section carries its original line range. Side metadata includes existence, line count, completeness and a content digest. No changed region is silently omitted: if the complete selected evidence exceeds budget, the review is skipped.

Coverage is explicitly `full-file`, `changed-units` or `changed-lines`. This is not a general parser or complete call graph: uncommon syntax, other languages or oversized declarations use labeled line-context fallback. Whole-file and repository rules cannot be cleared from partial evidence.

The local source-read ceiling is 1 MiB per file, with an 8 MiB raw baseline/change-content budget. Transmitted changed-file evidence remains bounded to 80,000 serialized bytes. There are at most 24 scoped changed files and 64 selected regions per side. Completely new or heavily rewritten large files can still exceed the budget and be skipped.

## Supporting definitions and callers

For each rule scope, the reviewer may attach tracked unchanged relative-import definitions and a bounded sample of same-directory callers. At most four supporting files and 16,000 serialized bytes are added. Large supporting files are reduced to relevant matched declarations. External packages, aliases, ambiguous resolution, untracked supporting files and dependencies outside an instruction file's authorized directory are not read as supporting evidence.

Supporting content must match the starting Git revision. Current file hashes are rechecked after inference; changes invalidate the result. Different rule scopes never receive each other's evidence. Missing and budget-limited context is labeled non-exhaustive; absence from that list does not prove absence from the repository.

Source contents are sent to the already configured TypeSafe endpoint under existing privacy controls and credential-pattern redaction. This is not guaranteed secret detection or a zero-retention contract. The existing 96,000-byte decision-state cap, deadline and spend controls remain authoritative. No additional model provider or embedding service is introduced.

## Findings and feedback on real work

Reports identify the review, session, baseline/observed revisions, rule/evidence digests, coverage ranges, scoped paths, concrete model versions and duration. Persisted sessions also save metadata to `rule-reviews.db` under the agent-data directory, with owner-only database permissions. Raw code and model state are not copied into this database. `--no-session` does not create a feedback database.

Possible violations, insufficient evidence and skips are advisory. Clean/no-change outcomes are recorded without a visible message. A skipped or incomplete review is never counted as clean.

Commands run locally and make no model calls:

```sh
omp rule-review list --limit 20
omp rule-review stats
omp rule-review feedback --id <review-id> --rule <rule-id> --label correct --resolution fixed
omp rule-review feedback --id <review-id> --rule <rule-id> --label incorrect --note 'Reason for rejecting this finding'
omp rule-review feedback --id <review-id> --rule <rule-id> --label not-actionable
omp rule-review history --id <review-id> --rule <rule-id>
```

Feedback requires an existing reviewed finding in the current worktree. Labels are explicit input, never generated by the reviewer; CLI entry alone does not certify a human assessment. Corrected labels preserve history, while statistics count only the latest label. Rule digest, policy version and concrete model set are kept separate. Skips, insufficient findings, unlabeled findings and observed fixes have distinct counts. These counts are not automatically calibrated precision or recall. Historical session-only reports are not fabricated or silently imported as labeled data.

## Source validation and line relocation

```sh
omp rule-review validate
omp rule-review validate --fix-lines
```

Validation checks quoted sources without modifying files or creating a feedback database. A unique exact quotation found elsewhere produces a proposed line relocation. Only an explicit `--fix-lines` applies those line-number changes. Missing, changed or ambiguous text is not rewritten or guessed. Rubric and source digests are checked again before atomic publication. Automatic reviews never repair their own rules.

## Removed synthetic benchmark

The standalone twelve-case synthetic rule dataset and its evaluation runner were removed at the user's request. They were never production rules. Functional regression tests remain for evidence boundaries, dirty baselines, cancellation, source verification, coverage, metadata privacy, explicit feedback and once-only delivery. No synthetic labels are seeded into the feedback database and no live synthetic reviewer benchmark runs automatically.

## Limits

The feature remains a conservative pilot, not a compliance gate. Git worktrees with an existing commit are supported; pure Jujutsu, unborn Git and non-Git automatic review are not. Remote-host changes are outside the local worktree capture. Caller discovery is limited, file identity is not authorship, and large or heavily changed code can still be skipped. Existing processes may retain older code until restarted. Disable new reviews with `omp config set decision.ruleReview.mode off`.
