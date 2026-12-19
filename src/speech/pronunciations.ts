/**
 * Pronunciation tables (ADR 01022): how a written word or phrase is spoken.
 *
 * A value is a respelling — a string, or `{ say }` — phonemized like any other
 * text, or exact phonemes in Kokoro's symbols, `{ phonemes }`. Tables merge,
 * later ones winning, and they are matched before the dictionaries.
 */
import { InferenceError } from "../types.js";
import { KOKORO_SYMBOLS } from "./symbols.js";

export type Pronunciation = string | { say: string } | { phonemes: string };
export type Pronunciations = Readonly<Record<string, Pronunciation>>;

/**
 * Words every technical doc set uses and no dictionary reads right. Each
 * respelling uses only dictionary words, which the live test checks, so none
 * of these is ever guessed.
 */
export const BUILTIN_PRONUNCIATIONS: Pronunciations = Object.freeze({
  api: "A P I",
  cli: "C L I",
  css: "C S S",
  html: "H T M L",
  http: "H T T P",
  https: "H T T P S",
  json: "jason",
  npm: "N P M",
  npx: "N P X",
  sdk: "S D K",
  sql: "sequel",
  ssh: "S S H",
  ui: "U I",
  url: "U R L",
  urls: "U R Ls",
  yaml: { phonemes: "jˈæmᵊl" },
  config: { phonemes: "kənfˈɪɡ" },
  env: { phonemes: "ˈɛnv" },
  regex: { phonemes: "ɹˈɛʤˌɛks" },
  kubectl: "cube control",
  kubernetes: { phonemes: "kˌubəɹnˈɛtiz" },
  stdin: "standard in",
  stdout: "standard out",
  stderr: "standard error",
  stdio: "standard I O",
  github: "git hub",
  gitlab: "git lab",
  macos: "mac O S",
  ios: "I O S",
  nginx: "engine X",
  oauth: { phonemes: "ˈOˌɔθ" },
});

/**
 * Throws an `InferenceError` naming the first bad entry. Run before anything
 * is synthesized, so a broken table fails the request instead of a clip.
 */
export function validatePronunciations(table: Record<string, unknown>): asserts table is Pronunciations {
  for (const [key, value] of Object.entries(table)) {
    const where = `Pronunciation "${key}"`;
    if (key.trim() === "") throw new InferenceError(`A pronunciation has an empty key.`);
    if (typeof value === "string") {
      if (value.trim() === "") throw new InferenceError(`${where} is empty.`);
      continue;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new InferenceError(`${where} must be a string, { say }, or { phonemes }.`);
    }
    const v = value as Record<string, unknown>;
    const hasSay = "say" in v, hasPhonemes = "phonemes" in v;
    if (hasSay && hasPhonemes) throw new InferenceError(`${where} has both say and phonemes; use one.`);
    if (!hasSay && !hasPhonemes) throw new InferenceError(`${where} needs say or phonemes.`);
    const text = hasSay ? v["say"] : v["phonemes"];
    if (typeof text !== "string" || text.trim() === "") {
      throw new InferenceError(`${where} has an empty ${hasSay ? "say" : "phonemes"} value; it must be a string.`);
    }
    if (hasPhonemes) {
      const unknown = [...new Set([...text].filter((c) => !KOKORO_SYMBOLS.has(c)))];
      if (unknown.length > 0) {
        throw new InferenceError(
          `${where} uses phoneme symbols Kokoro doesn't know: ${unknown.join(" ")}. ` +
            `Use IPA with Kokoro's diphthongs (A, I, O, W, Y) and ˈ before the stressed syllable, or a respelling.`,
        );
      }
    }
  }
}

/** Later tables win, key by key. */
export function mergePronunciations(...tables: (Pronunciations | undefined)[]): Pronunciations {
  return Object.assign({}, ...tables.filter(Boolean)) as Pronunciations;
}
