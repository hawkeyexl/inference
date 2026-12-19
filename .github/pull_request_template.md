## What and why

<!-- The problem, and how this change solves it. Link the issue if there is one. -->

## Testing

<!-- The commands you ran and their result. Paste output, don't just claim "tests pass".
     Name any gated integration test you ran by hand (INFERENCE_LIVE_LLAMA, ANTHROPIC_API_KEY). -->

## Docs impact

<!-- The pages and examples this changes, or "none" with the reason. -->

## Risk

<!-- Low: docs, examples, tests. Medium: ordinary src/ and scripts/ changes.
     High: CI workflows, release config, the merge-gate scripts, the public contract
     (src/index.ts, the types files, verdict-schema.json, cache.ts), the runtime installer.
     Pick one, and say what could break for the consuming repos. -->

## How to revert

<!-- Usually "revert this PR". Say so if it isn't, such as a release that already shipped
     or a cache format consumers have already written. -->

## Checklist

- [ ] Behavior change: ADR in `adrs/` (or N/A, with the reason)
- [ ] Changed the provider contract, `JudgeRun`'s shape, or the cache format: `BREAKING CHANGE:` footer (or N/A)
- [ ] New or changed sample: it's a file in `examples/`, run by a Doc Detective step (or N/A)
- [ ] Every review thread is fixed or resolved, and each bot finding has an `outcome:` reply
