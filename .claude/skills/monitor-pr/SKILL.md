---
name: monitor-pr
description: Monitor the current PR for CI failures and review comments, act on them where needed, reply with an outcome, and resolve the threads. Complete after 3 consecutive checks with no new comments and passing CI.
---

Monitor the current PR for CI failures and review comments using the `gh` CLI. For each comment,
assess whether it should be acted on, using [REVIEW.md](../../../REVIEW.md) to judge it. Act on it
if necessary, then reply in its thread. On a Claude bot finding, the reply starts with its outcome:
`outcome: fixed`, `outcome: wrong`, `outcome: intentional`, or `outcome: didn't matter`, then a
reason. Then resolve that thread. You must resolve every thread you reply to.

You must have 3 consecutive PR checks, 4 minutes apart, with no new comments and passing CI
(including `all-checks`) to complete your task.
