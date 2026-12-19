/**
 * English text to Kokoro phonemes, with no GPL code (ADR 01021).
 *
 * In order: the caller's pronunciation table, Misaki's dictionaries (Kokoro's
 * own, Apache-2.0), word forms of dictionary words, identifiers, acronyms and
 * numbers, and last a learned fallback whose every word is reported as guessed.
 */
import { InferenceError } from "../types.js";
import type { Pronunciation, Pronunciations } from "./pronunciations.js";
import { KOKORO_SYMBOLS, PUNCTUATION } from "./symbols.js";

export { KOKORO_SYMBOLS } from "./symbols.js";

type Entry = string | Readonly<Record<string, string>>;
/** Misaki's `us_gold.json` and `us_silver.json`, as parsed. */
export interface Dictionaries {
  gold: Readonly<Record<string, Entry>>;
  silver: Readonly<Record<string, Entry>>;
}

/** A word only the fallback could read, and how it was read. */
export interface Guess {
  word: string;
  phonemes: string;
}

/** Predicts espeak-style IPA for one word from its spelling. */
export type FallbackFn = (word: string) => Promise<string>;

export interface PhonemizerOptions {
  dictionaries: Dictionaries;
  fallback: FallbackFn;
  pronunciations?: Pronunciations;
}

export interface Phonemized {
  /** One phoneme string per sentence. */
  sentences: string[];
  guessed: Guess[];
}

// espeak-style IPA -> Misaki's symbols. Order matters: diphthongs first.
const E2M: [string, string][] = [
  ["eɪ", "A"], ["aɪ", "I"], ["oʊ", "O"], ["əʊ", "O"], ["aʊ", "W"], ["ɔɪ", "Y"],
  ["dʒ", "ʤ"], ["tʃ", "ʧ"], ["ɝ", "ɜɹ"], ["ɚ", "əɹ"], ["r", "ɹ"], ["g", "ɡ"],
  ["ɫ", "l"], ["ɐ", "ə"], ["ː", ""],
];
const VOWEL = /[AIOWYaeiouæɑɒɔəɛɜɪʊʌᵊᵻ]/;

/** Map the fallback's IPA to Kokoro's symbols, and stress the first vowel if nothing is stressed. */
export function fromEspeakIpa(ipa: string): string {
  let s = ipa.trim();
  for (const [a, b] of E2M) s = s.split(a).join(b);
  s = [...s].filter((c) => KOKORO_SYMBOLS.has(c) && c !== '"').join("");
  if (!/[ˈˌ]/.test(s)) {
    const i = s.search(VOWEL);
    if (i >= 0) s = s.slice(0, i) + "ˈ" + s.slice(i);
  }
  return s;
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
  "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** 0 to 999,999,999 in words; longer digit runs are read digit by digit. */
export function numberWords(digits: string): string[] {
  const n = Number(digits);
  if (digits.length > 9 || (digits.length > 1 && digits.startsWith("0"))) {
    return [...digits].map((d) => ONES[Number(d)]!);
  }
  const below1000 = (x: number): string[] => {
    const out: string[] = [];
    if (x >= 100) { out.push(ONES[Math.floor(x / 100)]!, "hundred"); x %= 100; }
    if (x >= 20) { out.push(TENS[Math.floor(x / 10)]!); x %= 10; if (x) out.push(ONES[x]!); }
    else if (x > 0 || out.length === 0) out.push(ONES[x]!);
    return out;
  };
  if (n === 0) return ["zero"];
  const out: string[] = [];
  for (const [size, name] of [[1e6, "million"], [1e3, "thousand"]] as const) {
    if (n >= size && Math.floor(n / size) % 1000 > 0) out.push(...below1000(Math.floor(n / size) % 1000), name);
  }
  if (n % 1000 > 0) out.push(...below1000(n % 1000));
  return out;
}

const VOICELESS = /[ptkfθ]$/;
const SIBILANT = /[szʃʒʧʤ]$/;
const plural = (base: string): string =>
  base + (SIBILANT.test(base) ? "ᵻz" : VOICELESS.test(base) ? "s" : "z");

// A dot or apostrophe between letters or digits is inside the word: 2.5,
// example.com, Node.js, don't. Letters are any script's, so café stays whole.
const WORD = /[\p{L}\p{M}0-9]+(?:[.'’][\p{L}\p{M}0-9]+)*/uy;

type Token = { kind: "word"; text: string } | { kind: "punct"; text: string };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  text = text.normalize("NFC");
  for (let i = 0; i < text.length; ) {
    WORD.lastIndex = i;
    const m = WORD.exec(text);
    if (m) {
      tokens.push({ kind: "word", text: m[0].replace(/’/g, "'") });
      i += m[0].length;
      continue;
    }
    const c = text[i]!;
    if (PUNCTUATION.includes(c)) tokens.push({ kind: "punct", text: c });
    i++;
  }
  return tokens;
}

interface TableEntry {
  words: string[];
  caseSensitive: boolean;
  value: Pronunciation;
}

function compileTable(table: Pronunciations): TableEntry[] {
  return Object.entries(table)
    .map(([key, value]) => ({
      words: key.trim().split(/\s+/),
      caseSensitive: /[A-Z]/.test(key),
      value,
    }))
    .sort((a, b) => b.words.length - a.words.length);
}

const sameWord = (e: TableEntry, i: number, w: string): boolean =>
  e.caseSensitive ? e.words[i] === w : e.words[i]!.toLowerCase() === w.toLowerCase();

export function createPhonemizer(options: PhonemizerOptions): {
  phonemize(text: string): Promise<Phonemized>;
} {
  const { gold, silver } = options.dictionaries;
  const table = compileTable(options.pronunciations ?? {});
  const fallbackCache = new Map<string, string>();

  const pick = (e: Entry | undefined): string | undefined =>
    e == null ? undefined : typeof e === "string" ? e : e["DEFAULT"] ?? Object.values(e)[0];

  function dict(w: string): string | undefined {
    const forms = [w, w.toLowerCase(), w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()];
    for (const k of forms) {
      for (const d of [gold, silver]) {
        const p = pick(d[k]);
        if (p) return p;
      }
    }
    return undefined;
  }

  function stem(w: string): string | undefined {
    const lw = w.toLowerCase();
    const base = (...cands: string[]): string | undefined => {
      for (const c of cands) {
        const p = c.length > 1 ? dict(c) : undefined;
        if (p) return p;
      }
      return undefined;
    };
    const undouble = (s: string): string => s.replace(/(.)\1$/, "$1");
    let m: RegExpMatchArray | null;
    let b: string | undefined;
    if ((m = lw.match(/^(.+)ies$/)) && (b = base(m[1] + "y"))) return b + "z";
    if ((m = lw.match(/^(.+)es$/)) && (b = base(m[1]!, m[1] + "e"))) return plural(b);
    if ((m = lw.match(/^(.+)s$/)) && (b = base(m[1]!))) return plural(b);
    if ((m = lw.match(/^(.+)ed$/)) && (b = base(m[1]!, m[1] + "e", undouble(m[1]!)))) {
      return b + (/[td]$/.test(b) ? "ᵻd" : VOICELESS.test(b) || /[sʃʧ]$/.test(b) ? "t" : "d");
    }
    if ((m = lw.match(/^(.+)ing$/)) && (b = base(m[1]!, m[1] + "e", undouble(m[1]!)))) return b + "ɪŋ";
    return undefined;
  }

  /** One word, without the table at its top level. */
  async function word(w: string, guessed: Map<string, Guess>, useTable: boolean): Promise<string> {
    if (useTable) {
      const e = table.find((t) => t.words.length === 1 && sameWord(t, 0, w));
      if (e) return resolve(e.value, guessed);
    }
    const hit = dict(w);
    if (hit) return hit;
    if (w.includes(".")) {
      // 2.5 is "two point five"; example.com and 5.6.3 are read with "dot".
      const decimal = /^\d+\.\d+$/.test(w);
      const out: string[] = [];
      for (const [k, part] of w.split(".").entries()) {
        if (k > 0) out.push(await word(decimal ? "point" : "dot", guessed, false));
        if (decimal && k > 0) for (const d of part) out.push(await word(numberWords(d)[0]!, guessed, false));
        else out.push(await word(part, guessed, useTable));
      }
      return out.join(" ");
    }
    if (/^[A-Z]{2,6}$|^[A-Z]{1,6}s$/.test(w)) {
      const letters = w.replace(/s$/, "").split("").map((c) => dict(c));
      if (letters.every(Boolean)) return letters.join("") + (w.endsWith("s") ? "z" : "");
    }
    const parts = w.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    if (parts.length > 1) {
      const out: string[] = [];
      for (const p of parts) out.push(await word(p, guessed, useTable));
      return out.join(" ");
    }
    const st = stem(w);
    if (st) return st;
    const poss = w.match(/^(.+)'s$/i);
    if (poss) return plural(await word(poss[1]!, guessed, useTable));
    if (/^\d+$/.test(w)) {
      const out: string[] = [];
      for (const n of numberWords(w)) out.push(await word(n, guessed, false));
      return out.join(" ");
    }
    const key = w.toLowerCase();
    let ipa = fallbackCache.get(key);
    if (ipa === undefined) {
      ipa = fromEspeakIpa(await options.fallback(key));
      fallbackCache.set(key, ipa);
    }
    if (!guessed.has(key)) guessed.set(key, { word: w, phonemes: ipa });
    return ipa;
  }

  async function resolve(value: Pronunciation, guessed: Map<string, Guess>): Promise<string> {
    if (typeof value === "object" && "phonemes" in value) return value.phonemes;
    const text = typeof value === "string" ? value : value.say;
    const out: string[] = [];
    for (const t of tokenize(text)) if (t.kind === "word") out.push(await word(t.text, guessed, false));
    return out.join(" ");
  }

  async function phonemize(text: string): Promise<Phonemized> {
    const tokens = tokenize(text);
    const guessed = new Map<string, Guess>();
    const sentences: string[] = [];
    let cur = "";
    let quoteOpen = false;
    let attachNext = false;
    let hasWord = false;
    const emit = (ph: string): void => {
      cur += (cur === "" || attachNext ? "" : " ") + ph;
      attachNext = false;
      hasWord = true;
    };
    // Punctuation with no word of its own (an ellipsis, a closing quote)
    // belongs to the sentence before it: Kokoro can't speak it alone.
    const flush = (): void => {
      const s = cur.trim();
      if (hasWord) sentences.push(s);
      else if (s !== "" && sentences.length > 0) sentences[sentences.length - 1] += s;
      cur = "";
      hasWord = false;
    };

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.kind === "punct") {
        const opens = t.text === "(" || t.text === "“" || (t.text === '"' && !quoteOpen);
        if (t.text === '"') quoteOpen = !quoteOpen;
        if (opens) {
          cur += (cur === "" ? "" : " ") + t.text;
          attachNext = true;
        } else {
          cur += t.text;
          if (".!?".includes(t.text)) flush();
        }
        continue;
      }
      // The longest table phrase starting here wins.
      const entry = table.find(
        (e) =>
          e.words.length > 1 &&
          e.words.every((_, k) => tokens[i + k]?.kind === "word" && sameWord(e, k, tokens[i + k]!.text)),
      );
      if (entry) {
        emit(await resolve(entry.value, guessed));
        i += entry.words.length - 1;
        continue;
      }
      if (t.text === "a" || t.text === "A") {
        emit("ɐ");
        continue;
      }
      emit(await word(t.text, guessed, true));
    }
    flush();
    return { sentences, guessed: [...guessed.values()] };
  }

  return { phonemize };
}

/** Thrown for a language this phonemizer can't read. */
export function assertEnglish(language: string): void {
  if (!/^en(-US)?$/i.test(language)) {
    throw new InferenceError(
      `Speech supports English (en-US) only; got "${language}". Other languages need their own phonemes first.`,
    );
  }
}
