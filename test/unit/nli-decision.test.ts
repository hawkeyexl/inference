/**
 * Decisions on an NLI classifier (FineCat and the like): which GGUFs count as
 * one, how a question maps onto entailment, and the real binding reading all
 * three classifier outputs through its public embedding context. ADR 01024.
 *
 * The stand-in `classify` is the permitted double for inference over GGUF
 * weights. The binding checks load a 600 KB random-weight fixture with the
 * real node-llama-cpp on the CPU, and are skipped, and reported as skipped,
 * on a machine without the binding. Real FineCat weights run in
 * `test/integration/live-decision.test.ts`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlamaDecideOptions } from "../../src/index.js";
import {
  decideByNli,
  decideOn,
  nliClassifier,
  openBackend,
  reusingContexts,
} from "../../src/providers/llama-worker.js";
import type { NliClassifier, NliSession } from "../../src/providers/llama-worker.js";

const FINECAT_LABELS = { general: { architecture: "modern-bert" }, "modern-bert": { classifier: { output_labels: ["entailment", "neutral", "contradiction"] } } };

describe("which GGUFs are NLI classifiers", () => {
  it("reads FineCat's labels, in output order", () => {
    expect(nliClassifier(FINECAT_LABELS)).toEqual({
      architecture: "modern-bert",
      labels: ["entailment", "neutral", "contradiction"],
      entailment: 0,
      neutral: 1,
      contradiction: 2,
    });
  });

  it("follows the labels wherever the classifier puts them", () => {
    const c = nliClassifier({
      general: { architecture: "bert" },
      bert: { classifier: { output_labels: ["CONTRADICTION", "Entailment"] } },
    });
    expect(c).toMatchObject({ entailment: 1, contradiction: 0 });
    expect(c?.neutral).toBeUndefined();
  });

  it.each([
    ["no classifier", { general: { architecture: "qwen3" }, qwen3: {} }],
    ["a reranker's one output", { general: { architecture: "bert" }, bert: { classifier: { output_labels: ["LABEL_0"] } } }],
    ["a label that isn't NLI", { general: { architecture: "bert" }, bert: { classifier: { output_labels: ["entailment", "contradiction", "toxic"] } } }],
    ["no contradiction", { general: { architecture: "bert" }, bert: { classifier: { output_labels: ["entailment", "neutral"] } } }],
    ["no architecture", { "modern-bert": FINECAT_LABELS["modern-bert"] }],
  ])("is none for %s", (_, metadata) => {
    expect(nliClassifier(metadata as Record<string, unknown>)).toBeUndefined();
  });
});

const CLASSIFIER = nliClassifier(FINECAT_LABELS) as NliClassifier;

/** Logits by hypothesis; any other hypothesis is neutral. */
function standIn(byHypothesis: Record<string, number[]>): NliSession & { asked: [string, string][] } {
  const asked: [string, string][] = [];
  return {
    classifier: CLASSIFIER,
    asked,
    classify(premise, hypothesis) {
      asked.push([premise, hypothesis]);
      return Promise.resolve({ logits: byHypothesis[hypothesis] ?? [0, 5, 0], inputTokens: 10 });
    },
  };
}

function options(
  state: LlamaDecideOptions["decision"] extends infer D ? (D extends { state: infer S } ? S : never) : never,
  questions: { instructions: string; criteria: Record<string, string> }[],
): LlamaDecideOptions {
  return {
    prompts: questions.map(() => ""),
    answerPrefix: "",
    labels: questions.map((q) => Object.keys(q.criteria).map((_, i) => String.fromCharCode(65 + i))),
    decision: { state, questions: questions.map((q) => ({ type: "choice" as const, ...q })) },
    decisionOnly: true,
  };
}

const softmax = (v: number[]) => {
  const m = Math.max(...v);
  const e = v.map((x) => Math.exp(x - m));
  const s = e.reduce((a, b) => a + b);
  return e.map((x) => x / s);
};

describe("a decision on an NLI classifier", () => {
  it("asks one pair for a question whose options are the NLI labels, in any order", async () => {
    const nli = standIn({ "It is wet.": [3, 1, -2] });
    const res = await decideByNli(
      nli,
      options("It rains.", [
        { instructions: "It is wet.", criteria: { contradicts: "no", entails: "yes", neutral: "unknown" } },
      ]),
    );
    const [e, n, c] = softmax([3, 1, -2]);
    expect(nli.asked).toEqual([["It rains.", "It is wet."]]);
    expect(res.weights[0]!["A"]).toBeCloseTo(c!, 12);
    expect(res.weights[0]!["B"]).toBeCloseTo(e!, 12);
    expect(res.weights[0]!["C"]).toBeCloseTo(n!, 12);
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 0 });
  });

  it("asks one pair per option otherwise, and lets their entailment compete", async () => {
    const nli = standIn({ "It is wet.": [4, 0, 0], "It is dry.": [1, 0, 2] });
    const res = await decideByNli(
      nli,
      options({ weather: "rain" }, [{ instructions: "Which?", criteria: { wet: "It is wet.", dry: "It is dry." } }]),
    );
    const [wet, dry] = softmax([4, 1]);
    expect(nli.asked.map(([, h]) => h)).toEqual(["It is wet.", "It is dry."]);
    expect(nli.asked[0]![0]).toBe(JSON.stringify({ weather: "rain" }, null, 2));
    expect(res.weights[0]!["A"]).toBeCloseTo(wet!, 12);
    expect(res.weights[0]!["B"]).toBeCloseTo(dry!, 12);
    expect(res.usage?.inputTokens).toBe(20);
  });

  it("is zero-shot when the criteria repeat a label", async () => {
    const nli = standIn({});
    await decideByNli(nli, options("x", [{ instructions: "q", criteria: { entails: "a", entailment: "b" } }]));
    expect(nli.asked.map(([, h]) => h)).toEqual(["a", "b"]);
  });

  it("is what decideOn answers with on an NLI session, decision-only or not", async () => {
    const nli = standIn({ "It is wet.": [3, 1, -2] });
    const session = { nli, prompt: () => Promise.reject(new Error("no")), dispose: () => Promise.resolve() };
    const res = await decideOn(
      session,
      options("It rains.", [{ instructions: "It is wet.", criteria: { entails: "y", contradicts: "n" } }]),
    );
    expect(Object.keys(res.weights[0]!)).toEqual(["A", "B"]);
  });

  it("refuses lettered prompts without the request", async () => {
    await expect(
      decideByNli(standIn({}), { prompts: ["x"], answerPrefix: "", labels: [["A", "B"]] }),
    ).rejects.toThrow(/NLI classifier/);
  });
});

// --- The real binding, on the tiny fixture ---------------------------------

const FIXTURE = resolve("test/fixtures/nli-tiny/nli-tiny.gguf");
const REFERENCE = JSON.parse(readFileSync(resolve("test/fixtures/nli-tiny/reference.json"), "utf8")) as {
  pairs: { premise: string; hypothesis: string; tokens: number; logits: number[] }[];
};

const backend = await import("node-llama-cpp")
  .then((mod) => openBackend(mod, { gpu: false, build: "never" }, { trying: () => undefined }))
  .catch(() => undefined);
const itWithLlama = it.skipIf(backend === undefined);

describe("an NLI classifier through the real binding", () => {
  itWithLlama("reads all three outputs, matching PyTorch, short pairs and past the local window", async () => {
    const model = reusingContexts(await backend!.loadModel(FIXTURE));
    try {
      const session = await model.createSession("", 1024);
      try {
        expect(session.sequence).toBeUndefined();
        for (const pair of REFERENCE.pairs) {
          const { logits, inputTokens } = await session.nli!.classify(pair.premise, pair.hypothesis);
          expect(inputTokens).toBe(pair.tokens);
          expect(logits).toHaveLength(3);
          logits.forEach((x, i) => expect(Math.abs(x - pair.logits[i]!)).toBeLessThan(1e-2));
        }
      } finally {
        await session.dispose();
      }
    } finally {
      await model.dispose();
    }
  });

  itWithLlama("answers decide() with the classifier's probabilities, and refuses to write text", async () => {
    const model = reusingContexts(await backend!.loadModel(FIXTURE));
    try {
      const session = await model.createSession("", 1024);
      try {
        const pair = REFERENCE.pairs[0]!;
        const res = await decideOn(
          session,
          options(pair.premise, [
            { instructions: pair.hypothesis, criteria: { entails: "y", neutral: "?", contradicts: "n" } },
          ]),
        );
        const expected = softmax(pair.logits);
        ["A", "B", "C"].forEach((letter, i) =>
          expect(Math.abs(res.weights[0]![letter]! - expected[i]!)).toBeLessThan(5e-3),
        );
        await expect(session.prompt("hi", { schema: {}, temperature: 0, thoughtTokens: 0 })).rejects.toThrow(/cannot write text/);
      } finally {
        await session.dispose();
      }
    } finally {
      await model.dispose();
    }
  });

  itWithLlama("refuses a pair longer than the model reads, rather than cut it", async () => {
    const model = reusingContexts(await backend!.loadModel(FIXTURE));
    try {
      // The fixture reads 512 tokens, so a larger context is capped there.
      const session = await model.createSession("", 2048);
      try {
        expect(session.contextSize).toBe(512);
        const premise = "The server listens on port 8080. ".repeat(80);
        await expect(session.nli!.classify(premise, "It listens.")).rejects.toThrow(/more than the context/);
      } finally {
        await session.dispose();
      }
    } finally {
      await model.dispose();
    }
  });
});

describe("the decision provider on an NLI classifier, end to end", () => {
  itWithLlama("answers through the real worker process, sized by pair, and states its limit", async () => {
    const { makeProvider, canDecide, disposeLlamaModels } = await import("../../src/index.js");
    const provider = makeProvider({ provider: "decision", model: FIXTURE, llamaCpp: { gpu: false } });
    try {
      if (!canDecide(provider)) throw new Error("must decide");
      const pair = REFERENCE.pairs[0]!;
      const res = await provider.decide({
        state: pair.premise,
        questions: {
          nli: {
            type: "choice",
            instructions: pair.hypothesis,
            criteria: { entails: "y", neutral: "?", contradicts: "n" },
          },
        },
      });
      const expected = softmax(pair.logits);
      const answer = res.answers["nli"]!;
      expect(Math.abs(answer.probabilities["entails"]! - expected[0]!)).toBeLessThan(5e-3);
      expect(Math.abs(answer.probabilities["contradicts"]! - expected[2]!)).toBeLessThan(5e-3);
      expect(res.usage?.inputTokens).toBe(pair.tokens);
      // The fixture reads 512 tokens; a pair needs 3 of them.
      expect(await provider.stateLimit()).toBe(509);
      await expect(
        provider.decide({
          state: "The server listens on port 8080. ".repeat(80),
          questions: { q: { type: "choice", instructions: "It listens.", criteria: { entails: "y", contradicts: "n" } } },
        }),
      ).rejects.toThrow(/more than the 512 this classifier reads/);
    } finally {
      await disposeLlamaModels();
    }
  }, 120_000);
});
