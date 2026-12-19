/**
 * `synthesize()`: English text to speech, locally, with Kokoro (ADR 01021).
 */
import { readFileSync } from "node:fs";
import { InferenceError } from "../types.js";
import {
  importOptionalPackage,
  isModuleNotFound,
  type OptionalPackage,
  type RuntimeInstallOptions,
} from "../providers/llama-install.js";
import { ensureSpeechFiles, SPEECH_FILES } from "./models.js";
import { assertEnglish, createPhonemizer, type Dictionaries, type FallbackFn, type Guess } from "./phonemize.js";
import {
  BUILTIN_PRONUNCIATIONS,
  mergePronunciations,
  validatePronunciations,
  type Pronunciations,
} from "./pronunciations.js";

/** Kokoro v1.0's English voices, by speaker id in `voices.bin`. US: a*, UK: b*; female: ?f, male: ?m. */
export const KOKORO_VOICES: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    [
      "af_alloy", "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river",
      "af_sarah", "af_sky", "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx",
      "am_puck", "am_santa", "bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable", "bm_george",
      "bm_lewis",
    ].map((name, sid) => [name, sid]),
  ),
);

export const DEFAULT_VOICE = "af_heart";

export type SpeechQuality = "full" | "int8";

export interface SynthesizeRequest {
  text: string;
  /** A Kokoro English voice. Defaults to `af_heart`. */
  voice?: string;
  /** 1 is normal; Kokoro accepts about 0.5 to 2. */
  speed?: number;
  /** Merged over the built-in list; these win. */
  pronunciations?: Pronunciations;
  /** `en-US` only, for now. */
  language?: string;
  /** `full` (326 MB) or `int8` (114 MB). Defaults to `full`. */
  quality?: SpeechQuality;
}

export interface SynthesizeResult {
  /** Mono, float, -1 to 1. */
  samples: Float32Array;
  sampleRate: number;
  /** What was spoken, in Kokoro's symbols; sentences joined by spaces. */
  phonemes: string;
  /** Words only the fallback could read. Candidates for a pronunciation entry. */
  guessed: Guess[];
}

/** The parts of synthesis that need weights. Swappable so the orchestration is testable without them. */
export interface SpeechRuntime {
  dictionaries(): Promise<Dictionaries>;
  fallback: FallbackFn;
  generate(
    sentences: string[],
    sid: number,
    speed: number,
    quality: SpeechQuality,
  ): Promise<{ samples: Float32Array; sampleRate: number }>;
}

// A clip shorter than this per phoneme dropped words; longer, the model ran on.
const MIN_MS_PER_SYMBOL = 25;
const MAX_MS_PER_SYMBOL = 250;

export async function synthesize(
  request: SynthesizeRequest,
  runtime: SpeechRuntime = defaultSpeechRuntime(),
): Promise<SynthesizeResult> {
  const voice = request.voice ?? DEFAULT_VOICE;
  const sid = KOKORO_VOICES[voice];
  if (sid === undefined) {
    throw new InferenceError(`Unknown voice "${voice}". English voices: ${Object.keys(KOKORO_VOICES).join(", ")}.`);
  }
  assertEnglish(request.language ?? "en-US");
  if (request.text.trim() === "") throw new InferenceError("Can't synthesize empty text.");
  if (request.pronunciations) validatePronunciations(request.pronunciations);
  const speed = request.speed ?? 1;
  if (!Number.isFinite(speed) || speed <= 0) {
    throw new InferenceError(`speed must be a positive number (1 is normal); got ${String(speed)}.`);
  }
  const quality = request.quality ?? "full";

  const phonemizer = createPhonemizer({
    dictionaries: await runtime.dictionaries(),
    fallback: runtime.fallback,
    pronunciations: mergePronunciations(BUILTIN_PRONUNCIATIONS, request.pronunciations),
  });
  const { sentences, guessed } = await phonemizer.phonemize(request.text);
  if (sentences.length === 0) throw new InferenceError(`Nothing in "${request.text}" can be spoken.`);

  const audio = await runtime.generate(sentences, sid, speed, quality);
  const ms = (audio.samples.length / audio.sampleRate) * 1000;
  const symbols = sentences.join("").replace(/[ˈˌ ]/g, "").length;
  if (ms < (symbols * MIN_MS_PER_SYMBOL) / speed - 300) {
    throw new InferenceError(
      `The clip for "${request.text}" is ${Math.round(ms)} ms, too short for ${symbols} phonemes: words were dropped.`,
    );
  }
  if (ms > (symbols * MAX_MS_PER_SYMBOL) / speed + 1000) {
    throw new InferenceError(
      `The clip for "${request.text}" is ${Math.round(ms)} ms, too long for ${symbols} phonemes: the model ran on.`,
    );
  }
  return { samples: audio.samples, sampleRate: audio.sampleRate, phonemes: sentences.join(" "), guessed };
}

const SHERPA: OptionalPackage = {
  name: "sherpa-onnx-node",
  spec: "sherpa-onnx-node@~2.0.4",
  shim: "sherpa-onnx-node.mjs",
  need: "Speech synthesis",
  defaultExport: true,
  alternative: "turn speech off",
};

const ORT_WEB: OptionalPackage = {
  name: "onnxruntime-web",
  spec: "onnxruntime-web@~1.31.1",
  shim: "onnxruntime-web.mjs",
  need: "Speech synthesis",
  alternative: "add the word to a pronunciation table",
};

/**
 * The consumer's own copy first, then the library's prefix, installing there
 * if needed: the order the llama-cpp provider uses, so `npm i <package>` is
 * real advice under INFERENCE_NO_AUTO_INSTALL.
 */
export async function importSpeechPackage(
  pkg: OptionalPackage,
  options: RuntimeInstallOptions = {},
): Promise<unknown> {
  const probe = options.probeImport ?? ((): Promise<unknown> => import(pkg.name));
  try {
    return await probe();
  } catch (e) {
    if (!isModuleNotFound(e)) {
      throw new InferenceError(
        `${pkg.name} is installed but failed to load (${e instanceof Error ? e.message : String(e)}).`,
      );
    }
  }
  return importOptionalPackage(pkg, options);
}

let runtimeSingleton: SpeechRuntime | undefined;

/** Real weights: downloaded on first use, loaded once per process. */
export function defaultSpeechRuntime(): SpeechRuntime {
  runtimeSingleton ??= realRuntime();
  return runtimeSingleton;
}

function realRuntime(): SpeechRuntime {
  let dicts: Promise<Dictionaries> | undefined;
  const engines = new Map<SpeechQuality, Promise<KokoroTts>>();
  // One generation at a time per process: the native handle isn't documented
  // as safe to share between concurrent worker-thread calls.
  let queue: Promise<unknown> = Promise.resolve();
  let g2p: Promise<(word: string) => Promise<string>> | undefined;

  return {
    dictionaries() {
      dicts ??= ensureSpeechFiles([SPEECH_FILES.misakiGold, SPEECH_FILES.misakiSilver]).then(([gold, silver]) => ({
        gold: JSON.parse(readFileSync(gold!, "utf8")) as Dictionaries["gold"],
        silver: JSON.parse(readFileSync(silver!, "utf8")) as Dictionaries["silver"],
      }));
      dicts.catch(() => (dicts = undefined));
      return dicts;
    },

    async fallback(word) {
      g2p ??= loadG2p();
      g2p.catch(() => (g2p = undefined));
      return (await g2p)(word);
    },

    async generate(sentences, sid, speed, quality) {
      let engine = engines.get(quality);
      if (!engine) {
        engine = loadKokoro(quality);
        engines.set(quality, engine);
        engine.catch(() => engines.delete(quality));
      }
      const tts = await engine;
      const phonemeCodepoints = sentences.map((s) => [...s].map((c) => c.codePointAt(0)!));
      // generateAsync runs off the main thread; generate() would stall the
      // consumer's event loop for the whole clip.
      const run = queue.then(() =>
        tts.generateAsync({ text: "", sid, speed, generationConfig: { sid, speed, phonemeCodepoints } }),
      );
      queue = run.catch(() => undefined);
      const out = await run;
      return { samples: out.samples, sampleRate: out.sampleRate };
    },
  };
}

type KokoroTts = {
  generateAsync: (o: unknown) => Promise<{ samples: Float32Array; sampleRate: number }>;
};

async function loadKokoro(quality: SpeechQuality): Promise<KokoroTts> {
  const model = quality === "int8" ? SPEECH_FILES.kokoroInt8Model : SPEECH_FILES.kokoroModel;
  const [modelPath, voices, tokens] = await ensureSpeechFiles([model, SPEECH_FILES.kokoroVoices, SPEECH_FILES.kokoroTokens]);
  const mod = (await importSpeechPackage(SHERPA)) as { default?: Record<string, unknown> } & Record<string, unknown>;
  const sherpa = (mod.default ?? mod) as { OfflineTts: new (config: unknown) => KokoroTts };
  return new sherpa.OfflineTts({
    model: { kokoro: { model: modelPath, voices, tokens }, numThreads: 4, provider: "cpu" },
    maxNumSentences: 1,
  });
}

type OrtModule = {
  InferenceSession: { create(path: string): Promise<OrtSession> };
  Tensor: new (type: string, data: BigInt64Array, dims: number[]) => unknown;
  env?: { wasm?: { numThreads?: number } };
};
type OrtSession = {
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { dims: readonly number[]; data: Float32Array }>>;
};

/** ByT5 G2P: bytes in, IPA bytes out, greedy. Token = byte + 3; 0 pads and starts, 1 ends. */
async function loadG2p(): Promise<(word: string) => Promise<string>> {
  const [modelPath] = await ensureSpeechFiles([SPEECH_FILES.g2p]);
  const ort = (await importSpeechPackage(ORT_WEB)) as OrtModule;
  if (ort.env?.wasm) ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(modelPath!);
  const ids = (s: string): bigint[] => [...Buffer.from(s, "utf8")].map((b) => BigInt(b + 3));
  return async (word) => {
    const input = [...ids(`<en-US>: ${word}`), 1n];
    const input_ids = new ort.Tensor("int64", BigInt64Array.from(input), [1, input.length]);
    const attention_mask = new ort.Tensor("int64", BigInt64Array.from(input.map(() => 1n)), [1, input.length]);
    const out: number[] = [0];
    for (let step = 0; step < 64; step++) {
      const decoder_input_ids = new ort.Tensor("int64", BigInt64Array.from(out.map(BigInt)), [1, out.length]);
      const r = await session.run({ input_ids, attention_mask, decoder_input_ids });
      const logits = r[session.outputNames[0]!]!;
      const vocab = logits.dims[2]!;
      const off = (out.length - 1) * vocab;
      let best = 0;
      for (let v = 1; v < vocab; v++) if (logits.data[off + v]! > logits.data[off + best]!) best = v;
      if (best === 1) break;
      out.push(best);
    }
    return Buffer.from(out.slice(1).filter((i) => i >= 3).map((i) => i - 3)).toString("utf8");
  };
}
