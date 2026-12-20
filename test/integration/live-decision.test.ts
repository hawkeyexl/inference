/**
 * Live decision-server check. Skipped unless INFERENCE_LIVE_DECISION is set,
 * so the default suite never needs a running server or a decision model.
 *
 * Run it against Ollama with Nemotron 3.5 Decision pulled:
 *
 *   ollama pull nemotron-3.5-decision:8b-gguf-nvfp4
 *   INFERENCE_LIVE_DECISION=http://127.0.0.1:11434 \
 *     npx vitest run test/integration/live-decision.test.ts
 *
 * Point it at llama-server, vLLM or SGLang instead by changing the URL, and set
 * INFERENCE_LIVE_DECISION_MODEL to the model name that server expects.
 * llama-server needs a build from 2026-12-11 (#33620) or later:
 *
 *   llama-server -m NVIDIA-Nemotron-3.5-Decision-8B-Q4_K_M.gguf --port 8080
 *   INFERENCE_LIVE_DECISION=http://127.0.0.1:8080 \
 *   INFERENCE_LIVE_DECISION_MODEL=nemotron-3.5-decision-8b \
 *     npx vitest run test/integration/live-decision.test.ts
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  LlamaCppProvider,
  NEMOTRON_DECISION_MODEL,
  canDecide,
  disposeLlamaModels,
  makeProvider,
} from "../../src/index.js";
import type { InferenceProvider } from "../../src/index.js";

/*
 * The same check in-process, with no server: Nemotron's GGUF loaded by the
 * llama-cpp provider (ADR 01020). Set INFERENCE_LIVE_LLAMA_DECISION to a
 * catalog alias, an hf: URI or a .gguf path; the first run downloads 5.2 GB.
 *
 *   INFERENCE_LIVE_LLAMA_DECISION=nemotron-3.5-decision-8b \
 *     npx vitest run test/integration/live-decision.test.ts
 */

/*
 * An NLI classifier in process (ADR 01024): FineCat by catalog alias, an hf:
 * URI or a .gguf path. The first run downloads it (161 MB for -m, 423 MB for -l).
 *
 *   INFERENCE_LIVE_NLI_DECISION=finecat-nli-v2-m \
 *     npx vitest run test/integration/live-decision.test.ts
 */
const nliModel = process.env["INFERENCE_LIVE_NLI_DECISION"];
const liveNli = nliModel ? describe : describe.skip;

const baseUrl = process.env["INFERENCE_LIVE_DECISION"];
const live = baseUrl ? describe : describe.skip;
const localModel = process.env["INFERENCE_LIVE_LLAMA_DECISION"];
const liveLocal = localModel ? describe : describe.skip;

live("live System One decision server", () => {
  const provider = makeProvider({
    provider: "decision",
    model: process.env["INFERENCE_LIVE_DECISION_MODEL"] ?? NEMOTRON_DECISION_MODEL,
    // A baseUrl even when skipped: without one the provider runs in process (ADR 01023).
    baseUrl: baseUrl ?? "http://127.0.0.1:11434",
  });

  it("answers clear questions with the expected option, confidently", () => expectClearAnswers(provider), 300_000);
});

liveLocal("live in-process decision model", () => {
  afterAll(() => disposeLlamaModels());
  const provider = new LlamaCppProvider(localModel ?? "nemotron-3.5-decision-8b");

  it("answers clear questions with the expected option, confidently", () => expectClearAnswers(provider), 600_000);

  it("answers the same through the decision provider in process, with no baseUrl", () =>
    expectClearAnswers(makeProvider({ provider: "decision", model: localModel! })), 600_000);

  it("answers the same whichever order the options come in", async () => {
    const res = await provider.decide({
      state: { ticket: "Since 09:12 every checkout on our store returns a 500 error." },
      questions: {
        greeting: {
          type: "choice",
          instructions: "Does the ticket open with a greeting?",
          criteria: { no: "It does not.", yes: "It starts with hello or similar." },
        },
      },
    });
    expect(res.answers["greeting"]?.choice).toBe("no");
  }, 600_000);
});

liveNli("live in-process NLI classifier", () => {
  afterAll(() => disposeLlamaModels());

  it("tells a claim the text makes from one it contradicts or never makes", async () => {
    const provider = makeProvider({ provider: "decision", model: nliModel! });
    if (!canDecide(provider)) throw new Error("decision must decide");
    const nli = { entails: "The text says this.", contradicts: "The text says the opposite.", neutral: "The text doesn't say." };
    const res = await provider.decide({
      state: "To install the CLI, run `npm install -g doc-detective`. It needs Node.js 20 or later.",
      questions: {
        install: { type: "choice", instructions: "The text tells the user how to install the CLI.", criteria: nli },
        node: { type: "choice", instructions: "The CLI runs on Node.js 16.", criteria: nli },
        price: { type: "choice", instructions: "The CLI costs $20 a month.", criteria: nli },
      },
    });
    expect(res.answers["install"]?.choice).toBe("entails");
    expect(res.answers["node"]?.choice).not.toBe("entails");
    expect(res.answers["price"]?.choice).not.toBe("entails");
    for (const answer of Object.values(res.answers)) {
      const sum = Object.values(answer.probabilities).reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(1, 6);
    }
  }, 600_000);

  it("picks among options written as statements, zero-shot", async () => {
    const provider = makeProvider({ provider: "decision", model: nliModel! });
    if (!canDecide(provider)) throw new Error("decision must decide");
    const res = await provider.decide({
      state: "Since 09:12 every checkout on our store returns a 500 error. Customers can't pay.",
      questions: {
        topic: {
          type: "choice",
          instructions: "What is the ticket about?",
          criteria: { outage: "Payments are failing.", feature: "A customer wants a new feature." },
        },
      },
    });
    expect(res.answers["topic"]?.choice).toBe("outage");
  }, 600_000);
});

async function expectClearAnswers(provider: InferenceProvider): Promise<void> {
    if (!canDecide(provider)) throw new Error("decision must decide");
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
}
