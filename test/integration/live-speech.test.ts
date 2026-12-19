/**
 * Real speech, end to end (ADR 01021): downloads Kokoro, Misaki and the ByT5
 * fallback, installs sherpa-onnx-node and onnxruntime-web, and speaks.
 *
 * Gated on INFERENCE_LIVE_SPEECH: about 520 MB of weights. Run by hand before
 * the PR.
 */
import { describe, expect, it } from "vitest";
import { BUILTIN_PRONUNCIATIONS, synthesize } from "../../src/index.js";

const live = process.env["INFERENCE_LIVE_SPEECH"] ? describe : describe.skip;

live("speech, live", () => {
  it("speaks a docs sentence, guessing only the product name", async () => {
    const r = await synthesize({ text: "Open Grafana, then run kubectl apply in the Doc Detective terminal." });
    const seconds = r.samples.length / r.sampleRate;
    expect(r.sampleRate).toBe(24_000);
    expect(seconds).toBeGreaterThan(2.5);
    expect(seconds).toBeLessThan(8);
    expect(r.guessed.map((g) => g.word)).toEqual(["Grafana"]);
  }, 600_000);

  it("leaves the event loop free while Kokoro generates", async () => {
    await synthesize({ text: "Warm up." });
    let last = Date.now();
    let worst = 0;
    const timer = setInterval(() => {
      worst = Math.max(worst, Date.now() - last);
      last = Date.now();
    }, 20);
    try {
      await synthesize({ text: "Open the page, then click the button and run the detective in the terminal." });
    } finally {
      clearInterval(timer);
      worst = Math.max(worst, Date.now() - last);
    }
    expect(worst).toBeLessThan(500);
  }, 600_000);

  it("speaks with the int8 model too", async () => {
    const r = await synthesize({ text: "Click New project.", quality: "int8" });
    expect(r.samples.length / r.sampleRate).toBeGreaterThan(0.8);
  }, 600_000);

  it("reads every built-in respelling from the dictionaries, guessing nothing", async () => {
    const text = Object.keys(BUILTIN_PRONUNCIATIONS).join(", ") + ".";
    const r = await synthesize({ text });
    expect(r.guessed).toEqual([]);
  }, 600_000);
});
