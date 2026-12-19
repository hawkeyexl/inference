---
status: "accepted"
date: 2026-12-18
decision-makers: [hawkeyexl]
---

# Reach local decision models such as Nemotron 3.5 Decision over the System One API, with a `decision` provider

## Context and Problem Statement

NVIDIA released Nemotron 3.5 Decision on 2026-12-15: an open 8B model that reads a `state`, a
question and a set of options, and returns a probability for each option without generating text.
That is the decision capability of ADR 01013, and the second decision model after Jev (ADR 01015),
but one a consumer can run on their own machine at no cost per call.

How should the library reach it?

## Decision Drivers

- The decision request shape is shared across providers (ADR 01013), so a consumer switches by
  changing `provider`, not by rewriting questions.
- Confidence must be the model's own probability, normalized by the one shared rule.
- The base contract stays `(system, user, schema, temperature) -> JSON`, and a provider that cannot
  generate text must not pretend to.
- Detection ends at a free model that answers `completeJSON` (ADR 01004). A decision-only provider
  cannot be that model.
- Test doubles are allowed only for what needs a third party or multi-gigabyte weights.

## What the model and its runtimes are, as verified

Read on 2026-12-18 from NVIDIA's blog post, the Hugging Face model card for
`nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16`, Ollama's library page for `nemotron-3.5-decision`,
and llama.cpp's source at `master` (PR #33620, merged 2026-12-11 as `441c230`):

- It is Ministral 3 with **bidirectional** attention, converted from a diffusion model. llama.cpp
  scores the option labels at a final mask token, one bidirectional read per question in accuracy
  mode. It is not a causal model whose next-token letter probabilities can be read.
- Every runtime NVIDIA lists serves the **same API**: `POST /v1/systemone`, TypeSafe's System One
  shape, with `state`, `questions` keyed by id, and `answers` holding `probabilities` per option.
  That holds for llama.cpp's `llama-server`, Ollama (`nemotron-3.5-decision:8b-gguf-nvfp4`, 8.9 GB,
  on port 11434), vLLM and SGLang (NVIDIA's own images), and `transformers serve`.
- llama-server accepts only `state`, `questions` and `model` at the top level for Nemotron, and
  only `type`, `instructions` and `criteria` in a question. Errors are `400` for an invalid
  request and `501` when the loaded model is not a decision model.
- llama-server's `confidence` is a margin, "0 means all options are equally likely", not the
  probability of the choice that Jev reports.
- Limits: 131072 tokens per read, 256 options per question, 512 questions per request. NVIDIA's
  vLLM and SGLang commands start the server with a 32768-token context; `transformers serve` caps
  a question at 26 options.
- License: OpenMDW 1.1.

## Considered Options

- Load the GGUF in the existing `llama-cpp` provider and decide from letter probabilities
- Run `llama-server` from the library and talk to it
- Point the `jev` provider at a local URL
- A `decision` provider for any server that speaks the System One API

## Decision Outcome

Chosen option: "A `decision` provider for any server that speaks the System One API", because the
runtimes already agree on the wire format the library adopted in ADR 01013, and the provider is
then the same whichever runtime the consumer starts.

### The provider

- `ProviderName` gains `"decision"`. `new DecisionServerProvider(model, { baseUrl, apiKeyEnv,
  timeoutMs, stateLimit, fetch })`, or `makeProvider({ provider: "decision" })`.
- The default model is `NEMOTRON_DECISION_MODEL`, `nemotron-3.5-decision:8b-gguf-nvfp4`: Ollama's
  pinned tag, because the model name is cache-key material and the bare name moves. The default
  base URL is Ollama's, `http://127.0.0.1:11434`, because one `ollama pull` is the shortest path to
  a running model. Other runtimes are a `baseUrl` and a `model` away.
- No key by default. `apiKeyEnv` names a variable for a server started with one; a named variable
  that is unset throws at construction, as for the hosted providers.
- `stateLimit()` is `DEFAULT_DECISION_STATE_LIMIT`, 32000, unless `decision.stateLimit` says
  otherwise. The library cannot see how much context the server allocated, and 32000 fits inside
  the 32768 NVIDIA's own launch commands use.
- No client-side option or question cap. The limit is the server's and differs by runtime (256 on
  llama-server, 26 on `transformers serve`), so a cap here would be wrong for one of them. The
  server's `400` and its reason come back as an `InferenceError`.
- The timeout is 120 seconds, twice Jev's, because the first request after a start loads weights.
- `completeJSON` rejects. `decision` is not in `DETECTION_ORDER`.

### The name

The provider is `decision`, the name a consumer asks for: a local decision model. The class is
`DecisionServerProvider` and not `DecisionProvider`, because that name is already the capability
interface every deciding provider implements (ADR 01013). The wire helpers keep the API's own name,
System One, because that is what the endpoint is called on every runtime.

### One wire format, in one place

`toSystemOneRequest`, `fromSystemOneResponse` and the error-body reader move from `jev.ts` to
`decision-server.ts`, and `jev.ts` uses them. `toJevRequest` and the `JevRequest` type stay as names for
the same function and type. Jev's messages are unchanged.

Reading a response now accepts an answer that omits `type`, and still rejects one that names
another type. Every runtime verified sends `type: "choice"`; the change keeps a server that leaves
it out from failing on a field that carries no information here.

As for Jev, the server's `choice` and `confidence` are ignored, and both are derived from
`probabilities` by `normalizeDecision`. Here that matters more: llama-server's `confidence` would
otherwise mean something different from every other provider's.

### Failures

Each is an `InferenceError` that says what to do: no server listening names the address and the
`ollama pull` command; `400`/`422` carries the server's reason; `401`/`403` points at `apiKeyEnv`;
`404` says the endpoint or the model name is unknown; `501` says the loaded model is not a decision
model; a timeout says the first request loads the model. The library does not retry.

### Consequences

- Good, because a consumer moves between Jev and a local Nemotron by changing `provider`, and
  between Ollama, llama.cpp, vLLM and SGLang by changing `baseUrl` and `model`.
- Good, because decisions on a local model now come from a model trained for them, at no cost per
  call, and without the 26-option letter cap of ADR 01016.
- Neutral, because the consumer runs the server. The library starts no process and downloads no
  weights for this provider, unlike `llama-cpp`.
- Bad, because the server's context size is invisible to the library, so `stateLimit()` is a
  configured number, not a measured one.
- Bad, because the unit tests stand in for the model with a scripted server, so only the gated live
  suite exercises real probabilities.

### Confirmation

`test/unit/decision-server.test.ts` runs a real HTTP server on a loopback port and the real `fetch`. It
pins the URL, the body (only the fields llama-server accepts), the absent and present bearer key,
validation before any call, the normalization of a response including the margin-style
`confidence`, usage, an answer without `type`, each malformed body, a refused connection, `400`,
`401`, `404`, `501`, another status, the timeout, the factory defaults and spec fields, and absence
from detection. `test/unit/jev.test.ts` is unchanged and still passes over the shared wire code.
`test/integration/live-decision.test.ts`, gated on `INFERENCE_LIVE_DECISION`, asks a real server
two clear questions. `scripts/check-docs-exports.mjs` and `scripts/check-error-coverage.mjs` hold
the reference pages to the new exports and messages.

### Commit type

`feat`. It adds a provider name, exports and a `ProviderSpec` field. Nothing is removed or renamed.
`ProviderName` is a wider union, which breaks only a consumer that switches over it exhaustively,
as ADR 01015 already noted for `jev`.

## Pros and Cons of the Options

### Load the GGUF in the `llama-cpp` provider, deciding from letter probabilities

- Good, because it reuses the worker, the downloads and the catalog.
- Bad, because the answer would be wrong, not just approximate. Nemotron is bidirectional and is
  read at a mask token over its own labels and template stored in the GGUF; reading the next token
  after `Answer:` is not how it was trained.

### Load the GGUF in the `llama-cpp` provider, reading it as llama-server does (chosen as well)

- Good, because it needs no server, no key and no process, the same as every other local model.
- Good, because it reuses the worker, the downloads and the catalog.
- Bad, because the prompt layout is ported from llama-server, so a change there must be ported too.

## Amendment, 2026-12-19: Nemotron in-process, in the `llama-cpp` provider

The rejection above assumed node-llama-cpp could not run Nemotron. Checked against the code, it
can:

- llama.cpp's Nemotron change (441c230) touched only the converter, `common` and llama-server. The
  core library already loads `mistral3`, and the converter writes `mistral3.attention.causal =
  false` into the GGUF, which the core library honours. Measured on node-llama-cpp 3.22.4's prebuilt
  binaries (llama.cpp `v1.0.0`, Vulkan): the distribution at position 3 of a sequence changes when
  only later tokens change, which causal attention cannot do.
- What llama-server adds is the prompt and the read, and both come from the GGUF:
  `mistral3.decision.type` (`nvidia-nemotron-decision`), `labels`, `state_end_token_id`,
  `temperature.*`, the tokenizer's `mask_token_id`, and the `systemone` template.

So the `llama-cpp` provider now runs Nemotron itself:

- `nemotronDecisionModel` in `llama-worker.ts` reads that metadata when a model loads. Any other
  model reads as `undefined` and decides as before.
- A question is laid out as `fill_task_nemotron` lays it out: the template's header, `{"state": …`
  as plain text, the state-end token, `, "question": …, "options": [{"code", "label",
  "meaning"}…]}` as plain text, and the template's footer, which ends at the mask. The JSON is
  Python's `json.dumps` spelling. The request is tokenized without special tokens, so a
  special-token spelling in it stays text. The template is matched against the one shape Nemotron
  ships, a header and a footer around the content; another shape is refused, never guessed at.
- Each question is evaluated whole, in one batch, from an empty sequence: under bidirectional
  attention nothing one question evaluated is valid for the next, so ADR 01016's shared start does
  not apply. The context's batch size is its size. A question longer than the context is refused
  rather than shifted.
- The options' probabilities are read at the mask over the whole vocabulary, raised to `1 / T` for
  the model's temperature for that option count, and normalized by `normalizeDecision`. That is
  llama-server's softmax over the label logits at temperature `T`.
- `prompt()` on a decision model throws: it cannot write text.
- The catalog gains `nemotron-3.5-decision-8b`, untiered: NVIDIA publishes no GGUF, so it pins the
  most-downloaded community conversion, `dbirks/NVIDIA-Nemotron-3.5-Decision-8B-GGUF` at Q4_K_M
  (5,198,393,216 bytes, OpenMDW-1.1). The tier invariant narrows accordingly: every entry records a
  license, and what `auto` can pick is Apache-2.0.
- node-llama-cpp rises to 3.22.4, the release measured: the development pin from 3.19.1, and the
  peer range and the automatic install from `^3.19.0` to `^3.22.4`. 3.19.1 was
  not tried with Nemotron.

The `decision` provider stays, for a model already served by Ollama, vLLM, SGLang or llama-server.

Confirmation: `test/unit/nemotron-decision.test.ts` pins the layout, plain-text request, labels,
option cap, template refusal, temperature buckets, a fresh sequence per question, and the context
refusal. `test/integration/live-decision.test.ts`, gated on `INFERENCE_LIVE_LLAMA_DECISION`, loads
the real GGUF in-process and asks the same two clear questions, plus one with its options reversed.
Its `INFERENCE_LIVE_DECISION` half passed against llama-server b13512 serving the same GGUF: both
paths gave `urgent` yes at 0.998 and `greeting` no at 0.9987, within 0.0001 of each other, so the
in-process reading matches llama.cpp's own. A llama-server from before #33620 (2026-12-11) refuses
the GGUF with `unsupported decision model type: nvidia-nemotron-decision`.

### Run `llama-server` from the library

- Good, because the consumer would not start a server.
- Bad, because it makes the library a process manager for a binary it does not ship, against the
  "library, not a tool" invariant, and it would still exclude the Ollama, vLLM and SGLang paths.

### Point the `jev` provider at a local URL

- Good, because it is a one-line change.
- Bad, because `jev` requires a key, caps options at Jev's 255, names Jev in every message and
  defaults to `jev-latest`. A local server needs none of those, and the cache key would say `jev`
  for weights that are not Jev's.

### A `decision` provider (chosen)

- Good, because it covers every runtime that serves the model, and any future decision model on
  them.
- Bad, because it is a second decision provider over the same wire format, which the shared helpers
  keep from drifting.
