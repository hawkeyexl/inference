// Speaking text locally with synthesize(), and fixing a word it guessed.
//
// Runs with no weights: SpeechRuntime is the injection seam the library uses in
// its own tests. In real use you omit the second argument, and the default
// runtime downloads Kokoro, Misaki's dictionaries and the fallback model on
// first use.

import { InferenceError, synthesize } from "@hawkeyexl/inference";

// A stand-in for the downloaded weights: three real Misaki entries, a fallback
// that reads one unknown word, and a "model" that makes 70 ms of silence per phoneme.
const runtime = {
  async dictionaries() {
    return {
      gold: { open: "ˈOpᵊn", then: "ðˈɛn", run: "ɹˈʌn", cube: "kjˈub", control: "kəntɹˈOl" },
      silver: {},
    };
  },
  async fallback(word) {
    return word === "grafana" ? "ɡɹæfɑːnə" : "";
  },
  async generate(sentences) {
    const symbols = sentences.join("").replace(/[ˈˌ ]/g, "").length;
    return { samples: new Float32Array(symbols * 70 * 24), sampleRate: 24_000 };
  },
};

// 1. Speak. kubectl comes from the built-in pronunciation list; Grafana is guessed.
const first = await synthesize({ text: "Open Grafana, then run kubectl." }, runtime);
console.log("phonemes:", first.phonemes);
console.log("guessed:", first.guessed.map((g) => g.word).join(", "));

// 2. Fix the guess with a pronunciation entry: exact phonemes, so nothing is guessed.
const fixed = await synthesize(
  { text: "Open Grafana.", pronunciations: { Grafana: { phonemes: "ɡɹəfˈɑnə" } } },
  runtime,
);
console.log("guessed after the fix:", fixed.guessed.length);

// 3. A voice that isn't English is refused, with the list of valid ones.
try {
  await synthesize({ text: "Bonjour.", voice: "ff_siwis" }, runtime);
} catch (e) {
  console.log("refused:", e instanceof InferenceError, e.message.slice(0, 22));
}
