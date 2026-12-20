/**
 * The `decision` provider's two paths: in process when no `baseUrl` is given,
 * defaulting to FineCat NLI v2 L (`fast`: FineCat M, Nemotron by name), and a
 * System One server when one is.
 * ADR 01024, ADR 01023, ADR 01020.
 *
 * The injected `LlamaRuntime` is the permitted double for inference over GGUF
 * weights; real weights run in `test/integration/live-decision.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DECISION_MODEL,
  FAST_DECISION_MODEL,
  NEMOTRON_LOCAL_DECISION_MODEL,
  DecisionServerProvider,
  LLAMA_MODELS,
  LlamaCppProvider,
  NEMOTRON_DECISION_MODEL,
  canDecide,
  makeProvider,
  resolveProviderIdentity,
} from "../../src/index.js";
import type { LlamaDecideOptions, LlamaRuntime } from "../../src/index.js";
import { decideOn } from "../../src/providers/llama-worker.js";
import type { DecideSequence, WorkerSession } from "../../src/providers/llama-worker.js";

function runtime(): { runtime: LlamaRuntime; decides: LlamaDecideOptions[]; loaded: string[] } {
  const decides: LlamaDecideOptions[] = [];
  const loaded: string[] = [];
  return {
    decides,
    loaded,
    runtime: {
      resolveModelFile: (uri, directory) => Promise.resolve(`${directory}/${uri}`),
      getMemoryBudgetBytes: () => Promise.resolve(16e9),
      loadModel: (path) => {
        loaded.push(path);
        return Promise.resolve({
          trainContextSize: 8000,
          countTokens: (text: string) => Math.ceil(text.length / 4),
          dispose: () => Promise.resolve(),
          createSession: (_system: string, contextSize?: number) =>
            Promise.resolve({
              contextSize,
              prompt: () => Promise.reject(new Error("decide must not prompt")),
              dispose: () => Promise.resolve(),
              decide(options: LlamaDecideOptions) {
                decides.push(options);
                return Promise.resolve({ weights: options.labels.map(() => ({ A: 0.9, B: 0.1 })) });
              },
            }),
        });
      },
    },
  };
}

const REQUEST = {
  state: "It rains.",
  questions: {
    q: {
      type: "choice" as const,
      instructions: "It is wet.",
      criteria: { yes: "It is wet.", no: "It is dry." },
    },
  },
};

describe("the decision provider's default model", () => {
  it("is FineCat NLI v2 L, with FineCat M as fast; neither is a tier", () => {
    expect(DEFAULT_DECISION_MODEL).toBe("finecat-nli-v2-l");
    expect(FAST_DECISION_MODEL).toBe("finecat-nli-v2-m");
    for (const model of [DEFAULT_DECISION_MODEL, FAST_DECISION_MODEL, NEMOTRON_LOCAL_DECISION_MODEL]) {
      expect(LLAMA_MODELS[model]).toBeDefined();
      expect(LLAMA_MODELS[model]?.tier).toBeUndefined();
    }
  });

  it("is the catalog alias without a baseUrl, and Nemotron's server tag with one", () => {
    expect(resolveProviderIdentity({ provider: "decision" })).toEqual({
      provider: "decision",
      model: "finecat-nli-v2-l",
    });
    expect(resolveProviderIdentity({ provider: "decision", baseUrl: "http://gpu:8080" }).model).toBe(
      NEMOTRON_DECISION_MODEL,
    );
    expect(
      resolveProviderIdentity({ provider: "decision", decision: { baseUrl: "http://gpu:8080" } }).model,
    ).toBe(NEMOTRON_DECISION_MODEL);
  });
});

describe("the decision provider in process", () => {
  it("runs on llama-cpp when no baseUrl is given, and calls a server when one is", () => {
    expect(makeProvider({ provider: "decision", llamaCpp: { runtime: runtime().runtime } })).toBeInstanceOf(
      LlamaCppProvider,
    );
    expect(makeProvider({ provider: "decision", baseUrl: "http://gpu:8080" })).toBeInstanceOf(
      DecisionServerProvider,
    );
  });

  it("names itself the decision provider, with the model it runs", () => {
    const p = makeProvider({ provider: "decision", llamaCpp: { runtime: runtime().runtime } });
    expect(p.provider()).toBe("decision");
    expect(p.modelName()).toBe("finecat-nli-v2-l");
  });

  it("resolves fast to FineCat M, in the identity and the provider", () => {
    expect(resolveProviderIdentity({ provider: "decision", model: "fast" })).toEqual({
      provider: "decision",
      model: "finecat-nli-v2-m",
    });
    const p = makeProvider({ provider: "decision", model: "fast", llamaCpp: { runtime: runtime().runtime } });
    expect(p.modelName()).toBe("finecat-nli-v2-m");
  });

  it("leaves fast alone for a decision server, which names its own models", () => {
    expect(
      resolveProviderIdentity({ provider: "decision", model: "fast", baseUrl: "http://gpu:8080" }).model,
    ).toBe("fast");
  });

  it("still runs Nemotron 3.5 Decision in process by name", async () => {
    const r = runtime();
    const p = makeProvider({
      provider: "decision",
      model: NEMOTRON_LOCAL_DECISION_MODEL,
      llamaCpp: { runtime: r.runtime },
    });
    if (!canDecide(p)) throw new Error("must decide");
    await p.decide(REQUEST);
    expect(r.loaded[0]).toContain("Nemotron-3.5-Decision-8B");
  });

  it("asks the worker to answer from a decision model only", async () => {
    const r = runtime();
    const p = makeProvider({ provider: "decision", llamaCpp: { runtime: r.runtime } });
    if (!canDecide(p)) throw new Error("must decide");
    const res = await p.decide(REQUEST);
    expect(r.decides[0]?.decisionOnly).toBe(true);
    expect(r.loaded[0]).toContain("finecat-nli-v2-l-Q8_0.gguf");
    expect(res.answers["q"]?.choice).toBe("yes");
  });

  it("runs another local decision model by path", () => {
    const p = makeProvider({
      provider: "decision",
      model: "/models/my-decision.gguf",
      llamaCpp: { runtime: runtime().runtime },
    });
    expect(p.modelName()).toBe("/models/my-decision.gguf");
  });

  it("says to pass baseUrl when a server's model name is given without one", () => {
    expect(() => makeProvider({ provider: "decision", model: NEMOTRON_DECISION_MODEL })).toThrow(
      /runs in process when it has no baseUrl.*pass baseUrl/s,
    );
  });

  it("refuses completeJSON, which a decision model cannot answer", async () => {
    const p = makeProvider({ provider: "decision", llamaCpp: { runtime: runtime().runtime } });
    await expect(
      p.completeJSON({ system: "s", user: "u", schema: { type: "object" }, temperature: 0 }),
    ).rejects.toThrow(/answers decisions only/);
  });

  it("leaves a llama-cpp provider asking any model, as before", async () => {
    const r = runtime();
    await new LlamaCppProvider("qwen3.5-4b", { runtime: r.runtime }).decide(REQUEST);
    expect(r.decides[0]?.decisionOnly).toBeUndefined();
  });
});

describe("the worker when only a decision model will do", () => {
  it("refuses a model that would answer from letter probabilities", async () => {
    const session: WorkerSession = {
      sequence: {} as DecideSequence,
      prompt: () => Promise.reject(new Error("unused")),
      dispose: () => Promise.resolve(),
    };
    await expect(
      decideOn(session, { prompts: ["p"], answerPrefix: "Answer:", labels: [["A", "B"]], decisionOnly: true }),
    ).rejects.toThrow(/is not a decision model/);
  });
});
