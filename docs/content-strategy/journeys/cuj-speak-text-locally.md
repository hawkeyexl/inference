---
id: cuj-speak-text-locally
code: O4
type: cuj
title: Speak text locally
personas:
  - persona-owen
trigger: A tool needs narration or spoken output, offline and with no account
entry_point: /local/speech/
success_criteria: >
  The operator synthesizes English speech with synthesize(), knows what the first call installs and downloads,
  and fixes a word the library had to guess with a pronunciation table.
steps:
  - stage: Speak a line
    doc: /local/speech/
    exists: true
    note: synthesize({ text }) returns mono float samples at 24 kHz. voice and speed change the speaker and pace.
  - stage: Know the first-run cost
    doc: /local/speech/
    exists: true
    note: Two packages into the runtime directory and about 400 MB of weights into the models directory, refused by INFERENCE_NO_AUTO_INSTALL. quality int8 is a third the size.
  - stage: Fix a guessed word
    doc: /local/speech/
    exists: true
    note: guessed lists words only the fallback could read. A pronunciation entry, a respelling or exact phonemes, fixes it; the built-in list covers common tech terms.
  - stage: Test without weights
    doc: /local/speech/
    exists: true
    note: SpeechRuntime is the injection seam. examples/synthesize-speech.mjs runs with nothing downloaded.
  - stage: Look up the details
    doc: /reference/speech/
    exists: true
    note: Voices, the pronunciation rules, the order a word is read in, SPEECH_FILES and their licenses.
---

Turning text into speech on the operator's own machine, and making product names come out right.

Scoped to speech. Running an LLM locally is [`cuj-run-locally`](cuj-run-locally.md); reclaiming disk is
[`cuj-manage-model-files`](cuj-manage-model-files.md).
