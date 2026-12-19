---
status: "accepted"
date: 2026-12-19
decision-makers: [hawkeyexl]
---

# Review pull requests by risk tier, with Doc Detective's reviewer and an all-checks gate

## Context and Problem Statement

Four repos install this library from npm, so a bug merged here ships to all of them. Yet nothing
reviews a pull request: `main` requires zero approvals and one check, `build-test`. The docs and
Doc Detective workflows can fail without blocking a merge, and nothing says which changes need a
person.

Doc Detective solved the same problem in its ADRs
[01290](https://github.com/doc-detective/doc-detective/blob/main/adrs/01290-review-guidance-and-no-bot-approvals.md)
(review rules in `REVIEW.md`),
[01291](https://github.com/doc-detective/doc-detective/blob/main/adrs/01291-verified-convergent-review-and-security-pass.md)
(verified findings, capped rounds, a security pass),
[01292](https://github.com/doc-detective/doc-detective/blob/main/adrs/01292-risk-tiered-approval.md)
(risk tiers and an `all-checks` gate),
[01293](https://github.com/doc-detective/doc-detective/blob/main/adrs/01293-merge-queue.md)
(a merge queue), and
[01294](https://github.com/doc-detective/doc-detective/blob/main/adrs/01294-measure-and-improve-the-reviewer.md)
(metrics, an eval set, a nightly review). Its `github-action` repo already ported the core of that to a
smaller codebase. How much of it fits here?

## Decision Drivers

- A change to the public contract, the safety invariants in `CLAUDE.md`, CI, or release gets a
  person's review. Other changes don't wait for one.
- A pull request that no person reviews must pass all of CI, not a chosen subset.
- The rules match Doc Detective's, so one maintainer keeps one set in their head.
- Spend tokens where a missed bug costs most. This repo has one author and a PR every few days.

## Considered Options

- **A.** Port the review rules, the Claude review and security pass, the risk tiers, the
  `all-checks` gate, commit linting, and the weekly metrics. Leave out the merge queue, the eval
  set, and the nightly review.
- **B.** Port everything, including the merge queue, eval set, and nightly review.
- **C.** Leave review as it is.

## Decision Outcome

Chosen: **A**.

- [REVIEW.md](../REVIEW.md) holds the review rules, rewritten for this code: an area table built from
  the invariants in `CLAUDE.md`, a skip list for the locks, `dist/`, and `CHANGELOG.md`, and Doc
  Detective's finding tags, round rules, and summary format unchanged.
- [claude-pr-review.yml](../.github/workflows/claude-pr-review.yml) runs a security pass, then the
  bug review, on every non-draft PR from this repo. Both use `claude-code-action` with the
  `CLAUDE_CODE_OAUTH_TOKEN` secret and Opus 5.5.
  [scripts/review-context.mjs](../scripts/review-context.mjs) works out the round, the last reviewed
  commit, earlier findings, the effort, and whether the bot may approve. Any change under `src/` is
  reviewed at deep effort, since every line of it ships to the consumers. Prose-only PRs get a light
  review, and the rest standard.
- The bot approves only a PR whose author can push to the repo, when no **Important** or
  **Security** finding is open. A later step dismisses any other bot approval: the prompt isn't the
  trust boundary, that step is. Dependabot and fork PRs get no secrets, so no review runs and a
  maintainer approves them.
- [.github/CODEOWNERS](../.github/CODEOWNERS) lists the High tier: workflows, `CODEOWNERS`,
  `.releaserc.json`, the two gate scripts, the public contract (`src/index.ts`, the three types
  files, `verdict-schema.json`, `src/cache.ts`), and the runtime installer. Those need a maintainer as
  well as the bot. `package.json` stays Medium, because the `build-test` tarball gate covers its
  `exports` and `files`, and every Dependabot bump touches it.
- [all-checks.yml](../.github/workflows/all-checks.yml) waits for every other check and fails if one
  didn't pass. It becomes the required check.
- [commitlint.yml](../.github/workflows/commitlint.yml) checks each PR commit's message, which
  semantic-release releases from, and fails an ADR that reuses a number another branch took.
- [review-metrics.yml](../.github/workflows/review-metrics.yml) reports weekly on approvals, rounds,
  time to merge, reverts, and the `outcome:` replies on bot findings.
- [.github/pull_request_template.md](../.github/pull_request_template.md) asks for Testing, Docs
  impact, Risk, and How to revert, with a checklist for ADRs, `BREAKING CHANGE:` footers, and samples.
- [claude.yml](../.github/workflows/claude.yml) answers a maintainer's `@claude`,
  [.coderabbit.yaml](../.coderabbit.yaml) adds CodeRabbit's comments, which don't gate, and
  [.github/dependabot.yml](../.github/dependabot.yml) opens weekly updates with commit messages
  commitlint accepts.
- The scripts are copies of Doc Detective's, in ESM. A fix to one belongs in the others too.
- A maintainer changes the `main` ruleset, since a workflow can't:
  - require one approving review, and code-owner review;
  - dismiss stale approvals on push, so a push after the bot approves needs a new approval;
  - require review threads resolved;
  - require the `all-checks` check.

### Consequences

- Good, because a merged PR passed all of CI, and Low and Medium PRs merge without waiting for a
  person.
- Good, because changes to the contract, the safety invariants' home files, CI, and release still
  get a person.
- Bad, because the only code owner is also the only author, and GitHub won't let authors approve
  their own PRs. A High-tier PR merges by admin bypass, with the reason in the PR, until a second
  maintainer joins.
- Bad, because a model's approval is enough for ordinary source changes. The weekly revert count is
  the guardrail: if it rises, move paths to High.
- Bad, because deep reviews of every `src/` change spend more tokens than Doc Detective's narrower
  list would.
- Bad, because the bot can't review a PR that changes its own workflow. The action refuses a
  workflow that differs from `main`'s, so this PR is reviewed by a person.
- Neutral, because without a merge queue two PRs that pass alone can still break `main` together.
  The ADR-number check covers the most likely case.

### Confirmation

[test/unit/review-gate.test.ts](../test/unit/review-gate.test.ts) covers the approval rule, the
effort and round logic, what `all-checks` counts as passing, the ADR-number check, the metrics'
outcome count, the review workflow's wiring, and that every `CODEOWNERS` path gets a deep review.

## Pros and Cons of the Options

### A. The review, tiers, gate, linting, and metrics

- Good, because it covers the merge decision and costs no tokens beyond the reviews.
- Bad, because it measures the reviewer only by reverts and outcome tags, not by an eval set.

### B. Everything

- Good, because the eval set measures recall on bugs that really shipped.
- Bad, because this repo has too few merged bug fixes to seed an eval set yet.
- Bad, because a nightly review spends tokens every night on a small codebase, and a merge queue
  adds a wait to every merge for a one-author repo.

### C. Leave it

- Bad, because a PR with a failing docs or Doc Detective check can merge, and nothing reviews the
  code that four repos install.
