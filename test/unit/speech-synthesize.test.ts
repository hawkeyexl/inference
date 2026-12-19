/**
 * `synthesize()` (ADR 01021), with the model swapped out.
 *
 * The runtime double stands in for Kokoro and ByT5 inference over downloaded
 * weights — the allowance the suite makes for a fake LlamaRuntime. The
 * dictionaries are real Misaki entries. The live test runs the real thing.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InferenceError } from "../../src/index.js";
import type { Dictionaries } from "../../src/speech/phonemize.js";
import { importSpeechPackage, KOKORO_VOICES, synthesize, type SpeechRuntime } from "../../src/speech/synthesize.js";

const dicts = JSON.parse(
  readFileSync(new URL("../fixtures/misaki-us-subset.json", import.meta.url), "utf8"),
) as Dictionaries;

const RATE = 24_000;

/** Speaks `msPerSymbol` per phoneme symbol, and records what it was asked. */
function runtime(msPerSymbol = 70): SpeechRuntime & { calls: { sentences: string[]; sid: number; speed: number; quality: string }[] } {
  const calls: { sentences: string[]; sid: number; speed: number; quality: string }[] = [];
  return {
    calls,
    dictionaries: () => Promise.resolve(dicts),
    fallback: (w: string) => Promise.resolve(w === "grafana" ? "ɡɹæfɑːnə" : "zzz"),
    generate: (sentences, sid, speed, quality) => {
      calls.push({ sentences, sid, speed, quality });
      const symbols = sentences.join("").replace(/[ˈˌ ]/g, "").length;
      return Promise.resolve({ samples: new Float32Array(Math.round((symbols * msPerSymbol * RATE) / 1000)), sampleRate: RATE });
    },
  };
}

describe("synthesize", () => {
  it("speaks with af_heart at speed 1 by default, from the full model", async () => {
    const rt = runtime();
    const r = await synthesize({ text: "Open the page." }, rt);
    expect(rt.calls[0]).toEqual({ sentences: ["ˈOpᵊn ði pˈAʤ."], sid: KOKORO_VOICES["af_heart"], speed: 1, quality: "full" });
    expect(r.sampleRate).toBe(RATE);
    expect(r.samples.length).toBeGreaterThan(0);
    expect(r.phonemes).toBe("ˈOpᵊn ði pˈAʤ.");
  });

  it("passes the voice, speed and quality through", async () => {
    const rt = runtime();
    await synthesize({ text: "Open the page.", voice: "am_michael", speed: 1.2, quality: "int8" }, rt);
    expect(rt.calls[0]).toMatchObject({ sid: KOKORO_VOICES["am_michael"], speed: 1.2, quality: "int8" });
  });

  it("offers the English voices only", () => {
    expect(Object.keys(KOKORO_VOICES)).toHaveLength(28);
    for (const name of Object.keys(KOKORO_VOICES)) expect(name).toMatch(/^[ab][fm]_/);
  });

  it("rejects an unknown voice, listing the valid ones", async () => {
    const err = await synthesize({ text: "x", voice: "ff_siwis" }, runtime()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InferenceError);
    expect((err as Error).message).toContain("af_heart");
  });

  it("rejects a language other than English", async () => {
    await expect(synthesize({ text: "Hallo", language: "de-DE" }, runtime())).rejects.toThrow(/English/);
  });

  it("rejects empty text", async () => {
    await expect(synthesize({ text: "  " }, runtime())).rejects.toThrow(/empty/);
  });

  it("rejects a bad pronunciation table before generating anything", async () => {
    const rt = runtime();
    await expect(synthesize({ text: "page", pronunciations: { page: "" } }, rt)).rejects.toThrow(InferenceError);
    expect(rt.calls).toEqual([]);
  });

  it("applies the built-in pronunciations", async () => {
    const r = await synthesize({ text: "Run kubectl." }, runtime());
    expect(r.phonemes).toBe("ɹˈʌn kjˈub kəntɹˈOl.");
    expect(r.guessed).toEqual([]);
  });

  it("lets the caller's pronunciations override the built-in ones", async () => {
    const r = await synthesize({ text: "kubectl", pronunciations: { kubectl: "control" } }, runtime());
    expect(r.phonemes).toBe("kəntɹˈOl");
  });

  it("reports the words the fallback guessed", async () => {
    const r = await synthesize({ text: "Open Grafana." }, runtime());
    expect(r.guessed).toEqual([{ word: "Grafana", phonemes: "ɡɹˈæfɑnə" }]);
  });

  it("fails a clip far too short for its phonemes: words were dropped", async () => {
    await expect(synthesize({ text: "Open the page and click the button." }, runtime(5))).rejects.toThrow(/dropped/);
  });

  it("fails a clip far too long for its phonemes: the model ran on", async () => {
    await expect(synthesize({ text: "Open the page and click the button." }, runtime(900))).rejects.toThrow(/ran on/);
  });
});

describe("synthesize's speed", () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects speed %s before generating", async (speed) => {
    const rt = runtime();
    await expect(synthesize({ text: "Open the page.", speed }, rt)).rejects.toThrow(/speed/);
    expect(rt.calls).toEqual([]);
  });

  it("rejects text that is only punctuation as unspeakable", async () => {
    await expect(synthesize({ text: "..." }, runtime())).rejects.toThrow(/Nothing/);
  });
});

describe("loading a speech package", () => {
  it("uses the consumer's own copy without installing", async () => {
    const own = { OfflineTts: class {} };
    const mod = await importSpeechPackage(
      { name: "sherpa-onnx-node", spec: "sherpa-onnx-node@~2.0.4", shim: "s.mjs", need: "Speech synthesis" },
      { probeImport: () => Promise.resolve(own), env: { INFERENCE_NO_AUTO_INSTALL: "1" } },
    );
    expect(mod).toBe(own);
  });
});
