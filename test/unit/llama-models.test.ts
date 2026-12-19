import { describe, expect, it } from "vitest";
import {
  InferenceError,
  LLAMA_MODELS,
  LLAMA_SELECTORS,
  isLlamaSelector,
  resolveLlamaModelRef,
  tierForBudget,
} from "../../src/index.js";

describe("LLAMA_MODELS catalog", () => {
  it("pins every entry to an exact blob path, never a quant tag", () => {
    for (const [alias, entry] of Object.entries(LLAMA_MODELS)) {
      expect(entry.uri, alias).toMatch(/^hf:[^:]+\/[^:]+\/[^:]+\.gguf$/);
      // A `:QUANT` tag would fail to resolve against the QAT repos, which
      // ship only UD-Q4_K_XL / UD-Q2_K_XL.
      expect(entry.uri.split("/").pop(), alias).toMatch(/\.gguf$/);
    }
  });

  it("never points at a vision projector or multi-token-prediction blob", () => {
    for (const [alias, entry] of Object.entries(LLAMA_MODELS)) {
      expect(entry.uri, alias).not.toContain("mmproj");
      expect(entry.uri, alias).not.toContain("mtp-");
    }
  });

  it("freezes each entry, not just the outer record", () => {
    // A shallow freeze would let a consumer re-point `sizeBytes` and silently
    // change tier selection process-wide, or rewrite a pinned `uri`.
    const entry = LLAMA_MODELS["gemma-4-12b"]!;
    expect(Object.isFrozen(LLAMA_MODELS)).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as { sizeBytes: number }).sizeBytes = 1;
    }).toThrow(TypeError);
    expect(entry.sizeBytes).toBeGreaterThan(1e9);
    expect(tierForBudget(1e9)).toBe("fast");
  });

  it("records a size and a license for every entry", () => {
    for (const [alias, entry] of Object.entries(LLAMA_MODELS)) {
      expect(entry.sizeBytes, alias).toBeGreaterThan(0);
      expect(entry.license, alias).toMatch(/\S/);
      // What `auto` can pick is Apache-2.0; another license is chosen by name.
      if (entry.tier) expect(entry.license, alias).toBe("Apache-2.0");
    }
  });

  it("has an entry for each concrete tier", () => {
    expect(LLAMA_MODELS["granite-4.1-3b-q2"]?.tier).toBe("fast");
    expect(LLAMA_MODELS["qwen3.5-4b"]?.tier).toBe("balanced");
    expect(LLAMA_MODELS["qwen3.5-9b"]?.tier).toBe("quality");
  });

  it("carries exactly one entry per tier", () => {
    // Two entries claiming a tier makes `aliasForTier` depend on key order.
    for (const tier of ["fast", "balanced", "quality"]) {
      const claiming = Object.entries(LLAMA_MODELS).filter(
        ([, entry]) => entry.tier === tier,
      );
      expect(claiming.map(([alias]) => alias), tier).toHaveLength(1);
    }
  });

  it("keeps the superseded Gemma aliases resolvable but untiered", () => {
    // Retiering must not delete an alias: consumers pin these by name, and a
    // removed alias is a hard failure rather than a slower or larger download.
    for (const alias of [
      "gemma-4-e2b",
      "gemma-4-e4b",
      "gemma-4-12b",
      "gemma-4-26b-a4b",
      "gemma-4-e2b-q2",
    ]) {
      expect(LLAMA_MODELS[alias], alias).toBeDefined();
      expect(LLAMA_MODELS[alias]?.tier, alias).toBeUndefined();
    }
  });

  it("carries Qwen4 35B-A3B by name, pinned to the first part of its split file", () => {
    const entry = LLAMA_MODELS["qwen4-35b-a3b"];
    expect(entry).toBeDefined();
    expect(entry?.uri).toBe(
      "hf:unsloth/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
    );
    // Both parts, as the Hugging Face API reports them: 24719106144 + 11520258240.
    expect(entry?.sizeBytes).toBe(36_239_364_384);
    // Untiered: a 36 GB model is not a tier until it has been measured on
    // this library's task (ADR 01009), and `auto` must never pick it.
    expect(entry?.tier).toBeUndefined();
  });

  it("carries Nemotron 3.5 Decision by name, untiered, as a decision-only model", () => {
    const entry = LLAMA_MODELS["nemotron-3.5-decision-8b"];
    expect(entry?.uri).toBe(
      "hf:dbirks/NVIDIA-Nemotron-3.5-Decision-8B-GGUF/NVIDIA-Nemotron-3.5-Decision-8B-Q4_K_M.gguf",
    );
    expect(entry?.sizeBytes).toBe(5_198_393_216);
    expect(entry?.license).toBe("OpenMDW-1.1");
    // It cannot write text, so `auto` must never pick it for completeJSON.
    expect(entry?.tier).toBeUndefined();
  });

  it("orders the tiers by ascending weight size", () => {
    // `tierForBudget` walks LLAMA_TIERS in order and keeps the last that fits;
    // a heavier `fast` than `balanced` would make selection non-monotonic.
    const size = (tier: string) =>
      Object.values(LLAMA_MODELS).find((entry) => entry.tier === tier)!
        .sizeBytes;
    expect(size("fast")).toBeLessThan(size("balanced"));
    expect(size("balanced")).toBeLessThan(size("quality"));
  });
});

describe("isLlamaSelector", () => {
  it("recognises the selector keywords", () => {
    for (const selector of LLAMA_SELECTORS) {
      expect(isLlamaSelector(selector)).toBe(true);
    }
  });

  it("rejects aliases, URIs and paths", () => {
    expect(isLlamaSelector("gemma-4-e4b")).toBe(false);
    expect(isLlamaSelector("hf:unsloth/x-GGUF/x.gguf")).toBe(false);
    expect(isLlamaSelector("./models/x.gguf")).toBe(false);
  });
});

describe("resolveLlamaModelRef", () => {
  it("expands a curated alias to its pinned URI", () => {
    expect(resolveLlamaModelRef("gemma-4-e4b")).toBe(
      LLAMA_MODELS["gemma-4-e4b"]!.uri,
    );
  });

  it("passes a hugging face URI through untouched", () => {
    const uri = "hf:someone/Custom-GGUF/custom-Q4_K_M.gguf";
    expect(resolveLlamaModelRef(uri)).toBe(uri);
  });

  it("passes a local file path through untouched", () => {
    expect(resolveLlamaModelRef("./models/local.gguf")).toBe(
      "./models/local.gguf",
    );
    expect(resolveLlamaModelRef("C:\\models\\local.gguf")).toBe(
      "C:\\models\\local.gguf",
    );
  });

  it("refuses a selector — those need the async hardware probe", () => {
    expect(() => resolveLlamaModelRef("auto")).toThrow(InferenceError);
    expect(() => resolveLlamaModelRef("auto")).toThrow(
      /resolveProviderIdentityAsync/,
    );
  });

  it("rejects a bare user/repo that names no .gguf file", () => {
    // Slipping past the guard would fail deep inside the downloader with a
    // far worse message than this one.
    expect(() => resolveLlamaModelRef("unsloth/some-repo")).toThrow(
      InferenceError,
    );
    expect(() => resolveLlamaModelRef("C:\\models\\notes.txt")).toThrow(
      InferenceError,
    );
  });

  it("accepts the URI forms the error message advertises", () => {
    expect(resolveLlamaModelRef("hf:u/r/f.gguf")).toBe("hf:u/r/f.gguf");
    expect(resolveLlamaModelRef("https://example.com/download")).toBe(
      "https://example.com/download",
    );
    expect(resolveLlamaModelRef("hf.co/u/r")).toBe("hf.co/u/r");
  });

  it("rejects an unknown bare name that is neither alias nor URI nor path", () => {
    expect(() => resolveLlamaModelRef("gemma-9-nonexistent")).toThrow(
      InferenceError,
    );
    expect(() => resolveLlamaModelRef("gemma-9-nonexistent")).toThrow(
      /gemma-4-e4b/,
    );
  });
});

describe("tierForBudget", () => {
  it("picks quality on a workstation", () => {
    expect(tierForBudget(32 * 1e9)).toBe("quality");
  });

  it("picks balanced on a mid-range machine", () => {
    expect(tierForBudget(16 * 1e9)).toBe("balanced");
  });

  it("picks fast on a small machine", () => {
    expect(tierForBudget(8 * 1e9)).toBe("fast");
  });

  it("never returns nothing, even on an absurdly small budget", () => {
    expect(tierForBudget(0)).toBe("fast");
  });

  it("is monotonic — more memory never selects a smaller model", () => {
    const order = { fast: 0, balanced: 1, quality: 2 };
    let previous = -1;
    for (let gb = 1; gb <= 64; gb++) {
      const rank = order[tierForBudget(gb * 1e9)];
      expect(rank).toBeGreaterThanOrEqual(previous);
      previous = rank;
    }
  });
});
