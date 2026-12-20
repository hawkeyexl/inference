---
status: "proposed"
date: 2026-12-20
decision-makers: [hawkeyexl]
---

# Run the decision provider in process by default, on decision models only

## Context and Problem Statement

The `decision` provider (ADR 01020) only calls a System One server, and with no `baseUrl` it calls
Ollama's address. A consumer that wants "a decision model, wherever it runs" gets a connection
error on a machine without Ollama, even though the library can run Nemotron 3.5 Decision in
process (ADR 01020's amendment). Separately, a consumer can't tell from a `llama-cpp` provider
whether `decide()` came from a decision model or from a text model's letter probabilities
(ADR 01016).

What should `{ provider: "decision" }` do when no server is named, and how does a consumer know its
answers came from a decision model?

## Decision Drivers

- The default must work with nothing installed but this package.
- Ollama, llama-server, vLLM and SGLang stay supported, but none is a default.
- "Answered by the `decision` provider" should mean "answered by a decision model".
- No reliance on node-llama-cpp internals.

## Considered Options

- **A. The `decision` provider runs in process when it has no `baseUrl`, on decision models only.**
- B. Keep the `decision` provider server-only, and make `llama-cpp`'s `auto` model pick Nemotron
  when `decide()` is called.
- C. Keep everything as it is, and document `new LlamaCppProvider("nemotron-3.5-decision-8b")`.

## Decision Outcome

Chosen option: **A**.

- With no `baseUrl` (top-level or `decision.baseUrl`), the `decision` provider is a
  `LlamaCppProvider` in decision-only mode. Its default model is `DEFAULT_DECISION_MODEL`,
  `nemotron-3.5-decision-8b`; a `.gguf` path or `hf:` URI to another decision model works too.
  `llamaCpp` options apply.
- Decision-only mode refuses a model that would answer from letter probabilities, with an error
  that names a decision model, and refuses `completeJSON`. `provider()` reports `"decision"`, which
  matches `resolveProviderIdentity`.
- With a `baseUrl` it calls that server as before, and the default model stays Nemotron's Ollama
  tag.
- A server's model name given without a `baseUrl` gets an error that says to pass `baseUrl`.

NLI classifiers such as finecat-nli-v2-l were measured as a smaller default (423 MB, about 75 ms a
question on a CPU, against Nemotron's 5.2 GB and 1.7 s) and rejected. node-llama-cpp exposes a
classifier's outputs only through internals: its public `rank()` returns the first output through
a sigmoid. This project won't depend on internals. Revisit if node-llama-cpp adds a public API for
classifier outputs.

Amended by ADR 01024: node-llama-cpp's public embedding context returns every classifier output
when pooling is rank, so FineCat NLI v2 L is now the default and Nemotron runs by name.

### Consequences

- Good, because `{ provider: "decision" }` works offline with no server, after one download.
- Good, because a consumer that uses the `decision` provider knows every answer came from a decision
  model.
- Bad, because the default is a 5.2 GB download and about 1.7 s a question on a CPU, which is slow
  for CI without a GPU.
- Neutral, because `{ provider: "decision" }` with no `baseUrl` used to call Ollama and now runs in
  process, so the server path needs an explicit `baseUrl`. The provider was released on 2026-12-19
  and has no known users, so this ships as a minor change, not a major one.

### Confirmation

`test/unit/decision-default.test.ts` pins both paths, both defaults, the provider name, the
`completeJSON` refusal, the `baseUrl` hint, and the worker's refusal of a non-decision model.
`test/unit/decision-server.test.ts` pins the server path's defaults. `test/integration/live-decision.test.ts`,
gated on `INFERENCE_LIVE_LLAMA_DECISION`, runs real Nemotron weights through the in-process
`decision` provider.

## Pros and Cons of the Options

### A. In process by default, decision models only

- Good, because one provider name means "a decision model", local or served.
- Bad, because the server path now needs an explicit `baseUrl`.

### B. `llama-cpp`'s `auto` picks Nemotron for `decide()`

- Good, because no provider changes behavior for existing callers.
- Bad, because `auto` resolves to one model at construction, so the identity a consumer caches would
  name the text model while decisions came from Nemotron.
- Bad, because `llama-cpp`'s `decide()` on a text model already means letter probabilities, and
  consumers rely on that.

### C. Document the direct constructor

- Good, because nothing changes.
- Bad, because the provider named `decision` still fails by default without Ollama, and nothing says
  whether a `llama-cpp` provider's answers came from a decision model.
