/**
 * Live decision-server check. Skipped unless INFERENCE_LIVE_SYSTEMONE is set,
 * so the default suite never needs a running server or a decision model.
 *
 * Run it against Ollama with Nemotron 3.5 Decision pulled:
 *
 *   ollama pull nemotron-3.5-decision:8b-gguf-nvfp4
 *   INFERENCE_LIVE_SYSTEMONE=http://127.0.0.1:11434 \
 *     npx vitest run test/integration/live-systemone.test.ts
 *
 * Point it at llama-server, vLLM or SGLang instead by changing the URL, and set
 * INFERENCE_LIVE_SYSTEMONE_MODEL to the model name that server expects.
 */
import { describe, expect, it } from "vitest";
import { NEMOTRON_DECISION_MODEL, canDecide, makeProvider } from "../../src/index.js";

const baseUrl = process.env["INFERENCE_LIVE_SYSTEMONE"];
const live = baseUrl ? describe : describe.skip;

live("live System One decision server", () => {
  const provider = makeProvider({
    provider: "systemone",
    model: process.env["INFERENCE_LIVE_SYSTEMONE_MODEL"] ?? NEMOTRON_DECISION_MODEL,
    ...(baseUrl ? { baseUrl } : {}),
  });

  it("answers clear questions with the expected option, confidently", async () => {
    if (!canDecide(provider)) throw new Error("systemone must decide");
    const res = await provider.decide({
      state: {
        ticket: "Since 09:12 every checkout on our store returns a 500 error. Customers can't pay.",
      },
      questions: {
        urgent: {
          type: "choice",
          instructions: "Is this ticket urgent?",
          criteria: { yes: "It needs attention now.", no: "It can wait for the normal queue." },
        },
        greeting: {
          type: "choice",
          instructions: "Does the ticket open with a greeting?",
          criteria: { yes: "It starts with hello or similar.", no: "It does not." },
        },
      },
    });
    expect(res.answers["urgent"]?.choice).toBe("yes");
    expect(res.answers["greeting"]?.choice).toBe("no");
    for (const answer of Object.values(res.answers)) {
      const sum = Object.values(answer.probabilities).reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(1, 6);
      expect(answer.confidence).toBe(answer.probabilities[answer.choice]);
    }
  }, 300_000);
});
