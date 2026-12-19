---
status: "accepted"
date: 2026-12-18
decision-makers: [hawkeyexl]
---

# Add Qwen4 35B-A3B to the local catalog, untiered, pinned to the first part of a split file

## Context and Problem Statement

Qwen4 was asked for as a local model. What exists, read on 2026-12-18 from the Qwen organization's
announcements as reported by the Hugging Face model card and press coverage, and from the unsloth
GGUF repository's file listing:

- **Qwen4-35B-A3B** is the only Qwen4 with open weights, released 2026-12-04 under Apache-2.0
  (`Qwen/Qwen4-35B-A3B`). It is a mixture of experts, 35B total and about 3B active, with a 20B
  n-gram embedding table and hybrid attention: Gated DeltaNet and Qwen Sparse Attention. Native
  context is 1,048,576 tokens.
- Qwen4-Max is API-only. No smaller Qwen4 (4B, 9B, a dense 27B) has been released or dated; the
  dense 27B in circulation is Qwen3.8.
- unsloth publishes GGUFs in one folder per quantization. `UD-Q4_K_XL` is two parts, 24,719,106,144
  and 11,520,258,240 bytes. The second part is the n-gram ("engram") table, the same bytes as the
  repository's separate `engram/...-IQ4_NL` file.
- llama.cpp loads it as the `qwen4exp` architecture. node-llama-cpp 3.22.4, the newest release,
  bundles llama.cpp `v1.0.0` from 2026-11-13, which has `qwen4exp`; 3.21.0 (`v0.4.0`) is the first
  release that does. llama.cpp's `qwen4exp` loader changed substantially between `v1.0.0` and
  `master`, and the checkpoint was released after `v1.0.0`.

How should it enter the catalog, and what can be claimed about it?

## Decision Drivers

- Every catalog entry pins an exact blob, never a tag (ADR 01003).
- Tiers are chosen by measuring this library's task, not by published benchmarks (ADR 01009).
- `auto` must never pick a model the machine cannot hold, and `sizeBytes` drives that and the
  download warning.
- A downloaded-or-not check that is wrong either skips the download warning or stalls on a
  download.

## Considered Options

- Make Qwen4 a tier
- Add it untiered, pinned to the first part of the split file
- Leave it out until a smaller Qwen4 exists

## Decision Outcome

Chosen option: "Add it untiered, pinned to the first part of the split file", because it is what
was asked for, it is selectable by name today, and it cannot change what `auto` does.

### The entry

`qwen4-35b-a3b` →
`hf:unsloth/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf`,
`sizeBytes` 36,239,364,384 (both parts), Apache-2.0, no tier. node-llama-cpp's downloader resolves
every part of a split model from its first, so pinning the first part pins the set.

`UD-Q4_K_XL` matches the quantization every other entry uses. With `MEMORY_HEADROOM` of 3.5 it
would need a 127 GB budget to be a tier, and it has not been measured, so it is not one.

### Split files pinned by their first part

Every earlier entry was one file. `matchesModelBlob` matched split parts only when the pin was the
unsplit name. For a pin that is itself a part, it now matches the parts of that split, with the
same part count, and nothing else. A new `hasModelFiles` says whether every part is on disk and
none is a `.ipull` partial; `isModelDownloaded`, `ensureModel` and `modelState` use it. Before this,
the first part alone counted as a downloaded model. For single-file entries nothing changes.

### What is not claimed

- That node-llama-cpp 3.22.4 loads this checkpoint. Measured on 2026-12-19, it does not; see
  "Measured" below. The peer range is `^3.22.4` for the catalog as a whole; a load that fails names
  the cause in llama.cpp's own error.
- That decisions work well on it. ADR 01016 turns thinking off for templates node-llama-cpp maps to
  `QwenChatWrapper` or `Gemma4ChatWrapper`. Qwen4's template controls thinking with
  `reasoning_effort` (or `enable_thinking`), and node-llama-cpp 3.22.4 has no Qwen4 wrapper, so
  a decision may find a thought block where the letter belongs. The live suite measures that
  (`INFERENCE_LIVE_DECIDE_MODEL=qwen4-35b-a3b`).

Neither could be run while this was written: the weights are 36 GB and no machine with them was
available.

### Measured, 2026-12-19

With both parts on disk (sizes matching the pin), `INFERENCE_LIVE_LLAMA=1
INFERENCE_LIVE_DECIDE_MODEL=<first part>` fails to load on node-llama-cpp 3.22.4:
`error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'`. Its bundled llama.cpp
(`v1.0.0`, 2026-11-13) predates Qwen4's tokenizer, which arrived in llama.cpp #33626 on
2026-12-03. No node-llama-cpp release bundles a later llama.cpp, so the decision question above
stays open.

The checkpoint itself is sound: llama-server b13512 loads the same two files, and the `openai`
provider's `completeJSON` against it answered a three-field schema correctly (`cat`, hook skipped,
no rain).

Building node-llama-cpp from b13512 source is the other route. On the machine measured it failed
for want of a newer toolchain: MSVC 19.36 (Visual Studio 17.6) hits an internal compiler error in
llama.cpp's `common/peg-parser.h`, and CUDA had no Visual Studio integration.

### Consequences

- Good, because Qwen4 resolves by name, with its size known before the download.
- Good, because split models pinned by their first part are now reported downloaded only when
  complete.
- Bad, because the entry is unverified on real weights until someone runs the live suite with it.

### Confirmation

`test/unit/llama-models.test.ts` pins the URI, the summed size and the missing tier.
`test/unit/llama-downloaded.test.ts` and `test/unit/llama-lifecycle.test.ts` pin that one part is
not a download, that a partial second part is not either, that both parts are, and that another
quantization's parts are not this model's.

### Commit type

`feat`. A catalog entry is added; no tier moves and no export changes.

## Pros and Cons of the Options

### Make Qwen4 a tier

- Bad, because ADR 01009 requires a measurement, and a 36 GB tier would never be picked below a
  127 GB budget anyway.

### Add it untiered (chosen)

- Good, because a consumer can name it today.
- Bad, because its runtime support is not yet proven in this library.

### Leave it out

- Good, because nothing unverified ships.
- Bad, because Qwen4 is what was asked for, and a pinned, sized entry is more useful than a raw
  `hf:` URI a consumer has to get right themselves.
