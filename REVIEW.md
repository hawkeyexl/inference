# Review guidance

Rules for anyone reviewing a PR in this repo, automated or human. Conventions and invariants live in
[CLAUDE.md](CLAUDE.md) and the [ADRs](adrs); this file says what matters and how to report it. It
follows [Doc Detective's REVIEW.md](https://github.com/doc-detective/doc-detective/blob/main/REVIEW.md)
([ADR 01022](adrs/01022-review-by-risk-tier-with-doc-detectives-reviewer.md)).

## What failure looks like here

| Area | It's broken when… |
|---|---|
| Completion (`src/complete.ts`) | An errored run is dropped, thrown, coerced into a result, or retried until it passes; output reaches the caller without schema validation. |
| Judge (`src/judge/**`) | An errored or invalid run counts toward a pass, a split or low-confidence ensemble auto-resolves instead of going to human review, or the verdict schema drifts from `JudgeRun`. |
| Cost (`src/cost.ts`) | A price is guessed for an unknown model (it must be `undefined`), or an unknown cost is anything but `0`. |
| Cache (`src/cache.ts`) | A write failure or a corrupt entry aborts work instead of warning once or missing; `buildCacheKey` hashes parts the caller didn't name, or drops ones it did. |
| Public contract (`src/index.ts`, `src/types.ts`, `src/providers/types.ts`, `src/judge/types.ts`) | The provider contract widens (streaming, multi-turn, tools) without an ADR; a `JudgeRun` field is renamed or removed; an export disappears; the cache format changes. Any of these without a `BREAKING CHANGE:` footer. |
| Remote providers (`anthropic.ts`, `openai-compat.ts`, `jev.ts`) | An API key or a consumer's prompt lands in an error, a log, or a cache entry; a non-JSON or truncated response is accepted; `jev` becomes auto-detected or answers `completeJSON`. |
| Claude CLI and processes (`claude-cli.ts`, `src/exec.ts`) | The prompt moves from stdin to argv; a probe is memoised across different commands; an exit code, timeout, or signal is ignored; a command is built as a string instead of an argument array. |
| Local models (`src/providers/llama-*.ts`, `model-host.ts`) | The consumer's process touches the GPU; `llama-worker.ts` gains an import that isn't a `node:` builtin; a worker that dies kills the consumer instead of falling back (`"auto"`) or erroring (a pinned backend); a download warning fires when nothing downloads; a socket or worker is left running. |
| Detection (`src/providers/detect.ts`) | Constructing a provider becomes slow or initialises a backend it won't use. |
| The library boundary | A CLI, `bin`, config-file loading, file discovery, domain prompt text, or a `PROMPT_VERSION` appears; a `file:` or `link:` dependency spec appears. |
| Cross-platform | It works on Linux only: Windows paths, the ~32K command-line limit, spawn quoting, or a falsy sentinel such as `""`. |
| Tests (`test/**`) | A test double stands in for anything but a third-party network call (`MockProvider`, a fake `ExecFn` for `claude -p`, a fake `LlamaRuntime`); a test passes by coincidence (wall-clock timing, a fake that doesn't match the real shape, an unasserted fallback); a probe test asserts the environment instead of the contract. |
| Docs (`docs/**`), examples (`examples/**`), ADRs (`adrs/**`) | It lies: a claim the code doesn't back. A sample is inlined into a page instead of living in `examples/` with a `runCode` step that asserts on its output; a page names no CUJ or is missing from `proposed-ia.md`; a new export has no reference page; an ADR contradicts the code, or is missing for a behavior change. |
| CI and release (`.github/**`, `.releaserc.json`, `scripts/**`) | A gate is skipped or weakened (the tarball gate, the docs gates), `npm ci` replaces `npm install`, or a version could be published without its tag. |
| Async code | A floating promise, or a leaked child process, worker, socket, or timer. |

Also flag a committed scratch file (anything that belongs in `.tmp/`).

## Skip

Don't review the content of generated files. Only check that they were regenerated when their
source changed.

- `package-lock.json`, `docs/package-lock.json`, `dist/`
- `CHANGELOG.md`, which semantic-release writes

Don't raise:

- Style, formatting, or micro-performance with no behavior impact.
- A choice a comment or ADR already explains, unless you show it's wrong.
- A PR description that lags the code.

## Findings

- Tag every finding with one of:
  - **Important**: a bug this PR introduces or makes worse. Must be fixed, or resolved with a reason.
  - **Nit**: minor and optional. Post at most 3 nits per review. Drop the rest.
  - **Pre-existing**: a real bug the PR didn't introduce. Doesn't block. Never blamed on the author.
- Cite file:line evidence for every finding: the line that's wrong, and the line or behavior that
  proves it. Don't guess from a name.
- Flag the class of bug, not one line. If the same mistake appears elsewhere in the diff, say where.
- For a bug fix, check it fixes the root cause in the shared code path, not one caller's symptom.
- Don't repeat a finding from an earlier review on this PR. On a later round, review only what
  changed since the last reviewed commit, and say so.
- Don't block on large edge-case trees the author has deferred to a linked issue.
- From the 4th round on a PR, post only new **Important** findings and ask the author to step back
  and reconsider the approach. Rounds that keep finding things mean the design is the problem.
- Security findings come from a separate review and are tagged **Security**. Treat them like
  **Important**.

## Summary format

The review body opens with the count, for example "2 Important, 1 Nit, 0 Pre-existing". Then it
lists one line per finding with its file:line link. If earlier **Important** threads are still
unresolved, link them and add their count to the first line, for example "1 earlier Important still
open". If there's nothing to fix and none are still open, say "Nothing to fix" plainly and stop.
Don't pad it with praise or a recap of the diff.

## For authors

- Fix each finding, or reply with a reason, then resolve its thread.
- Before you resolve a bot finding, reply with its outcome and a reason: `outcome: fixed`,
  `outcome: wrong`, `outcome: intentional`, or `outcome: didn't matter`. The weekly review metrics
  count these, and list the findings marked wrong as candidates for this file.
- If a bug the reviewer should have caught reaches `main`, the fix also adds a rule here or a test,
  so the same miss can't recur.
