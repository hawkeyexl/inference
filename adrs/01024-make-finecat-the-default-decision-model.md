---
status: "proposed"
date: 2026-12-20
decision-makers: [hawkeyexl]
---

# Make FineCat the default decision model, read through node-llama-cpp's public embedding API

## Context and Problem Statement

ADR 01023 made Nemotron 3.5 Decision 8B the `decision` provider's default in process. It is a
5.2 GB download and takes about 1.7 s a question on a CPU, where most CI runs. Doc Detective's
screen on 2026-12-20 measured FineCat NLI v2 classifiers at 423 MB and 75 ms a question (-l) and
161 MB and 28 ms (-m), at 72% and 66% on ANLI round 3 against Nemotron's 82%. ADR 01023 rejected
them because node-llama-cpp's public `rank()` returns only a classifier's first output, and reading
all three meant its internals.

Can the library read all three outputs through node-llama-cpp's public API, and if so, which model
should the `decision` provider default to?

## Decision Drivers

- No reliance on node-llama-cpp internals (ADR 01023).
- The default should be small and fast enough for a CPU-only CI run.
- Nemotron stays supported for callers who want its accuracy.
- Published packages only: no Python, ONNX runtime or patched binding at run time.

## Considered Options

- **A. FineCat through node-llama-cpp's embedding context with rank pooling.**
- B. FineCat on ONNX Runtime (`onnxruntime-web` with `@huggingface/tokenizers`).
- C. FineCat on `@huggingface/transformers`.
- D. Keep Nemotron as the default.

## Decision Outcome

Chosen option: **A**.

node-llama-cpp's native `getEmbedding` returns `llama_model_n_cls_out` values when a context's
pooling is rank; `LlamaRankingContext` asks for the first only, and `LlamaEmbeddingContext` asks
for all. An embedding context takes the model's own pooling type, and llama.cpp's converter writes
none for a sentence-transformers CrossEncoder, so the worker sets it at load through the public
`metadataOverrides` option: `{ [architecture]: { pooling_type: 4 } }`. For ModernBERT, rank pooling
runs the classifier head and returns raw logits, which the worker softmaxes.

- A GGUF is an **NLI classifier** when its `<arch>.classifier.output_labels` are NLI labels
  (entailment and contradiction, optionally neutral). It is detected from the header before load.
- The pair is `model.tokenize(premise)`, `model.tokens.sep`, `model.tokenize(hypothesis)`;
  `getEmbeddingFor` adds the first and last tokens. A pair over the context is refused, not cut.
- **Mapping `decide()`:** the state is the premise. A question whose criteria are all NLI labels
  (`entails`, `neutral`, `contradicts` and their spellings) is one pair against its `instructions`,
  and each option weighs its label's probability. Any other question is zero-shot: one pair per
  criterion's text, the options competing on a softmax of their entailment logits.
- **Defaults:** `DEFAULT_DECISION_MODEL` is `finecat-nli-v2-l`; `model: "fast"` resolves to
  `FAST_DECISION_MODEL`, `finecat-nli-v2-m`, in the identity and the provider. Nemotron runs in
  process by name, `nemotron-3.5-decision-8b`. With a `baseUrl` nothing changes.
- **Measured on 2026-12-20**, on a Windows PC, real FineCat v2 weights converted with llama.cpp
  v1.0.0 and read through node-llama-cpp 3.22.4: all three scores in label order, the same top
  label as PyTorch on all 12 test pairs. Without the pooling override the call returns a 768-value
  hidden state, which the worker refuses.

  | Model | File | Largest gap to PyTorch, CPU / CUDA | ms a pair, CPU / CUDA |
  |---|---|---|---|
  | finecat-nli-v2-m, Q8_0 | 160,842,048 B | 0.029 / 0.032 | 14 / 7 |
  | finecat-nli-v2-l, Q8_0 | 422,531,296 B | 0.0023 / 0.0078 | 49 / 9 |
  | finecat-nli-v2-m, F16 | 301,065,632 B | 0.0005 / 0.0048 | 42 / 6 |
  | finecat-nli-v2-l, F16 | 793,570,336 B | 0.0002 / 0.0023 | 51 / 8 |

- **Weights:** FineCat publishes safetensors only. The catalog pins Q8_0 conversions made with the
  llama.cpp converter node-llama-cpp bundles, published under the doc-detective Hugging Face
  account as `doc-detective/finecat-nli-v2-{l,m}-GGUF`.

### Consequences

- Good, because the default download drops from 5.2 GB to 423 MB, and a question from about 1.7 s
  to about 49 ms a pair on a CPU (14 ms for `fast`).
- Good, because every call is public and typed, and no new package is added.
- Bad, because FineCat is less accurate than Nemotron (72% against 82% on ANLI round 3, at a 0.8
  threshold it misses more true entailments), so a consumer that needs Nemotron must name it.
- Bad, because node-llama-cpp documents the vector as an embedding, not as classifier outputs. A
  release that changes this is caught by the fixture test below, and by a refusal when the vector
  length is not the label count.
- Bad, because the project publishes converted weights it must keep available.
- Neutral, because zero-shot questions need criteria written as statements that stand alone.

### Confirmation

- `test/unit/nli-decision.test.ts` loads `test/fixtures/nli-tiny/nli-tiny.gguf`, a 600 KB random
  ModernBERT classifier, with the real binding on the CPU, and checks the three outputs against
  PyTorch's within 0.01 on short pairs and on a 491-token pair past its 128-token local attention
  window. It also pins the label detection, both question mappings and the refusals.
  `scripts/nli-fixture/` rebuilds the fixture.
- `test/unit/decision-default.test.ts` pins the defaults, `fast`, and Nemotron by name.
- `test/integration/live-decision.test.ts`, gated on `INFERENCE_LIVE_NLI_DECISION`, runs real
  FineCat weights once they are published.

## Pros and Cons of the Options

### B. ONNX Runtime

- Good, because it runs DeBERTa, T5 and mmBERT models llama.cpp cannot.
- Bad, because it adds two packages, an ONNX export step, and is CPU-only on WebAssembly.

### C. Transformers.js

- Bad, because in Node it loads `onnxruntime-node` eagerly (308 MB, and it cannot share a process
  with `sherpa-onnx` on Windows, ADR 01021) and pulls in `sharp`, for one forward pass.

### D. Keep Nemotron

- Good, because it is the most accurate model measured.
- Bad, because its size and CPU latency make it a poor default for CI.
