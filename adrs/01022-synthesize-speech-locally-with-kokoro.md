---
status: "accepted"
date: 2026-12-19
decision-makers: [hawkeyexl]
---

# Synthesize speech locally with Kokoro, phonemized without GPL code

## Context and Problem Statement

Doc Detective wants narrated procedure videos: each step of a recording speaks one line of the docs, and the video
holds until the line ends ([design](https://github.com/doc-detective/doc-detective/blob/docs/procedure-videos-plan/docs/design/rebuildable-procedure-videos.md)).
The speech has to run locally, on CPU, offline after a first download, with no account and no key, which is exactly
what this library's local LLM provider already does for text: install an optional native package on demand into a
directory the library owns, download pinned weights into another, and clean them up.

Should text-to-speech live here, and with which model and phonemizer? A spike on 2026-12-18 and 2026-12-19 measured
the options on a Windows 11 x64 laptop, CPU only:

- **Pocket TTS** (Kyutai) reads plain text, but it copies a reference recording on every call and samples freely.
  A speaker-recognition model (WeSpeaker ResNet34) scored line-to-line similarity at 0.24 for its `javert` voice, where
  two halves of one real recording score 0.63 to 0.86. Listeners heard a different person on every line. Low
  sampling temperatures steadied it but made most clips run on for 8 to 31 seconds.
- **Kokoro-82M v1.0** (Apache-2.0) has 54 fixed voices. Four English voices scored 0.76 to 0.80, at about 0.2×
  realtime through `sherpa-onnx` 2.x. Kokoro needs phonemes, not text.
- **`sherpa-onnx` 2.0 removed espeak-ng**, its phonemizer, because espeak-ng is GPL-3.0. Without a phonemizer it reads
  from a fixed word list and silently skips everything else. This library is MIT, so espeak-ng is out.
- **Misaki**, Kokoro's own phonemizer, is Apache-2.0. Its US English dictionaries (183k entries) use Kokoro's exact
  phoneme set. With inflections, identifier splitting and acronyms on top, they resolved 93.3% of 413k words of real
  documentation. A 47 MB Apache-2.0 ByT5 model covered the rest.
- The native `onnxruntime-node` cannot load in the same process as `sherpa-onnx` on Windows: each ships its own
  `onnxruntime.dll`, and the second fails with "The operating system cannot run %1". The WebAssembly build,
  `onnxruntime-web`, has no native library and runs beside it.

## Decision Drivers

- No GPL code anywhere in the chain. The library and its consumers are MIT or AGPL, and the speech path must not
  force a license on them.
- One speaker per voice, every line. A narrated video that changes speaker is unusable.
- The same install and download machinery as the local LLM provider, with the same failure modes handled.
- Words the model doesn't know (product names, commands) must be fixable by the consumer, and the library must say
  which words it guessed.
- No silent failure. A clip that dropped words must not pass as a clip.

## Considered Options

1. Kokoro on `sherpa-onnx` 2.x, phonemized by Misaki's dictionaries plus a ByT5 fallback on `onnxruntime-web`.
2. Kokoro or Piper with espeak-ng phonemes.
3. Pocket TTS on `sherpa-onnx` 2.x.
4. A cloud voice through an existing provider.
5. Leave speech to consumers.

## Decision Outcome

Chosen option: **1, Kokoro with a GPL-free phonemizer**, in a new speech module with one entry point,
`synthesize()`. It is the only option that is local, steady across lines, and free of GPL code.

The contract:

```ts
synthesize({ text, voice?, speed?, pronunciations?, language?, quality? }, runtime?)
  -> { samples: Float32Array, sampleRate: number, phonemes: string, guessed: { word, phonemes }[] }
```

- **Voices** are named (`af_heart`, the default; `am_michael`; `bf_emma`; …), from Kokoro's 28 English voices. An
  unknown name throws an `InferenceError` listing the valid ones.
- **Language** is `"en-US"` only. Anything else throws. Other languages need their own permissive phonemes first.
- **Phonemes** come from, in order: the `pronunciations` the caller passes, the built-in pronunciation list, the
  Misaki dictionaries, inflections of dictionary words, split identifiers and spelled acronyms, then the ByT5 model.
  Every word the ByT5 model produced is returned in `guessed`.
- **Pronunciations** map a word or phrase to a respelling (a string, or `{ say }`) or to exact phonemes
  (`{ phonemes }`). Keys with a capital letter match that case; lowercase keys match any case. Matching is on whole
  words, longest phrase first. Invalid entries throw before anything is synthesized.
- **The clip-length guard**: a clip shorter than 25 ms per phoneme symbol (less 300 ms), or longer than 250 ms (plus
  1 s), throws. That
  catches dropped words and runaway output, the two silent failures the spike hit.
- **`quality`** is `"full"` (the 326 MB model) or `"int8"` (114 MB). Both share the voices.
- **`runtime`** is the seam for testing without weights, as `LlamaRuntime` is for the LLM provider.
- **Packages** `sherpa-onnx-node` and `onnxruntime-web` install on first use into the library's runtime directory,
  through the same installer as `node-llama-cpp`, which is generalized to any optional package. `onnxruntime-web` is
  only installed when a word reaches the fallback.
- **Weights** download on first use into `<models>/speech/`, each file pinned to a revision and checked against its
  SHA-256, with `.part` files for partial downloads. `INFERENCE_NO_AUTO_INSTALL` refuses both.

Synthesis runs in-process. `sherpa-onnx` reports errors as exceptions, not aborts, so ADR 01012's worker isolation
isn't needed for it. That can change if a crash shows otherwise.

### Consequences

- Good, because the whole speech path is MIT or Apache-2.0: Kokoro, `sherpa-onnx`, Misaki's data, the ByT5 model,
  `onnxruntime-web`.
- Good, because a consumer can fix any pronunciation without touching the model, and learns which words need fixing.
- Good, because the install and download code is shared with the LLM provider, not duplicated.
- Bad, because the first use downloads about 400 MB: a 326 MB model, 28 MB of voices, 6 MB of dictionaries and a
  47 MB fallback model, plus the 24 MB runtime. An int8 model (114 MB) exists and is offered as `quality: "int8"`.
- Bad, because the library's remit widens from LLM calls to speech. It is a separate module: the cache, cost
  accounting and judge don't apply to it.
- Neutral, because British voices read US pronunciations until Misaki's British dictionaries are added.

### Confirmation

- Unit tests run the real phonemizer against real Misaki entries and pin inflection, identifier, acronym,
  pronunciation-matching and validation behaviour.
- A live test, gated on `INFERENCE_LIVE_SPEECH`, downloads the real weights, synthesizes a sentence, and checks the
  clip-length guard and `guessed`. It is run by hand before the PR.

## Pros and Cons of the Options

### Kokoro or Piper with espeak-ng

- Good, because espeak-ng covers every word and many languages.
- Bad, because espeak-ng is GPL-3.0, which an MIT library can't depend on.

### Pocket TTS

- Good, because it reads plain text, so it needs no phonemizer.
- Bad, because its voice drifts between lines (0.24 similarity), and steadying it broke clip lengths.
- Bad, because its model card forbids cloning a voice without the speaker's consent, which puts a rights check on
  every voice.

### A cloud voice

- Good, because nothing installs.
- Bad, because it needs a key and sends the docs' text to a third party, which the offline case refuses. It can join
  later as an optional engine.

### Leave speech to consumers

- Good, because the library stays an LLM layer.
- Bad, because the consumer then rebuilds the installer, downloader and cleanup this library already has.
