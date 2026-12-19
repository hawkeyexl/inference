/**
 * The GPL-free phonemizer (ADR 01021): Misaki dictionaries, word forms,
 * identifiers, acronyms, numbers, pronunciation tables, then a learned
 * fallback.
 *
 * The dictionary entries are REAL Misaki entries (us_gold/us_silver at
 * fba12365), cut down to the words these tests use. The fallback is the one
 * double: it stands in for ByT5 inference over downloaded weights, the same
 * allowance the suite makes for a fake LlamaRuntime.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InferenceError } from "../../src/index.js";
import {
  createPhonemizer,
  fromEspeakIpa,
  KOKORO_SYMBOLS,
  type Dictionaries,
} from "../../src/speech/phonemize.js";
import { validatePronunciations } from "../../src/speech/pronunciations.js";

const dicts = JSON.parse(
  readFileSync(new URL("../fixtures/misaki-us-subset.json", import.meta.url), "utf8"),
) as Dictionaries;

/** espeak-style IPA, as the ByT5 model emits it, for the few words the tests leave unknown. */
const FALLBACK: Record<string, string> = { kubectl: "kubɛktəl", grafana: "ɡɹæfɑːnə", kube: "kjuːb" };
const fallback = (word: string): Promise<string> => Promise.resolve(FALLBACK[word.toLowerCase()] ?? "zzz");

async function say(text: string, pronunciations = {}): Promise<{ text: string; guessed: string[] }> {
  const p = createPhonemizer({ dictionaries: dicts, fallback, pronunciations });
  const r = await p.phonemize(text);
  return { text: r.sentences.join(" | "), guessed: r.guessed.map((g) => g.word) };
}

describe("dictionary words", () => {
  it("reads a word straight from the dictionary", async () => {
    expect((await say("page")).text).toBe("pˈAʤ");
  });

  it("takes the DEFAULT reading of a word with several", async () => {
    expect((await say("read")).text).toBe("ɹˈid");
  });

  it("finds a capitalized word under its lowercase entry", async () => {
    expect((await say("Open")).text).toBe("ˈOpᵊn");
  });

  it("reads the article a as a schwa, not the letter", async () => {
    expect((await say("open a page")).text).toBe("ˈOpᵊn ɐ pˈAʤ");
  });
});

describe("word forms of dictionary words", () => {
  it.each([
    ["buttons", "bˈʌʔnz"],
    ["steps", "stˈɛps"],
    ["boxes", "bˈɑksᵻz"],
    ["clicked", "klˈɪkt"],
    ["detected", "dətˈɛktᵻd"],
    ["clicking", "klˈɪkɪŋ"],
    ["page's", "pˈAʤᵻz"],
  ])("%s", async (word, phonemes) => {
    const r = await say(word);
    expect(r.text).toBe(phonemes);
    expect(r.guessed).toEqual([]);
  });
});

describe("identifiers, acronyms and numbers", () => {
  it("splits camelCase into words", async () => {
    expect((await say("detectSteps")).text).toBe("dətˈɛkt stˈɛps");
  });

  it("spells an all-capitals word", async () => {
    expect((await say("HTML")).text).toBe("ˈAʧtˈiˈɛmˈɛl");
  });

  it("spells a plural acronym, including a single letter", async () => {
    expect(await say("HTMLs")).toEqual({ text: "ˈAʧtˈiˈɛmˈɛlz", guessed: [] });
    expect(await say("Ls")).toEqual({ text: "ˈɛlz", guessed: [] });
  });

  it("reads numbers as words", async () => {
    expect((await say("3")).text).toBe("θɹˈi");
    expect((await say("8080")).text).toBe("ˈAt θˈWzᵊnd ˈAɾi");
    expect((await say("215")).text).toBe("tˈu hˈʌndɹəd fˌɪftˈin");
  });
});

describe("sentences and punctuation", () => {
  it("returns one string per sentence", async () => {
    expect((await say("Open the page. Click the button!")).text).toBe(
      "ˈOpᵊn ði pˈAʤ. | klˈɪk ði bˈʌʔn!",
    );
  });

  it("attaches punctuation, and opens a quote onto the word after it", async () => {
    expect((await say('Type "hello", then click.')).text).toBe('tˈIp "həlˈO", ðˈɛn klˈɪk.');
  });

  it("drops symbols Kokoro has no token for", async () => {
    expect((await say("page # path")).text).toBe("pˈAʤ pˈæθ");
  });
});

describe("the learned fallback", () => {
  it("is asked only for words nothing else resolves, and each is reported", async () => {
    const r = await say("Open Grafana, then run kubectl.");
    expect(r.guessed).toEqual(["Grafana", "kubectl"]);
    expect(r.text).toBe("ˈOpᵊn ɡɹˈæfɑnə, ðˈɛn ɹˈʌn kˈubɛktəl.");
  });

  it("reports a word once however often it appears", async () => {
    const r = await say("kubectl and kubectl");
    expect(r.guessed).toEqual(["kubectl"]);
  });
});

describe("mapping the fallback's IPA to Kokoro's symbols", () => {
  it.each([
    ["deɪ", "dˈA"],
    ["maɪ", "mˈI"],
    ["ɡoʊ", "ɡˈO"],
    ["naʊ", "nˈW"],
    ["bɔɪ", "bˈY"],
    ["dʒʌmp", "ʤˈʌmp"],
    ["tʃɜːtʃ", "ʧˈɜʧ"],
    ["rɛd", "ɹˈɛd"],
  ])("%s -> %s", (ipa, out) => {
    expect(fromEspeakIpa(ipa)).toBe(out);
  });

  it("keeps a stress mark the model did emit", () => {
    expect(fromEspeakIpa("əˈplaɪ")).toBe("əˈplI");
  });

  it("emits only symbols Kokoro knows", () => {
    for (const ch of fromEspeakIpa("ɡɹæfɑːnə kʰɐt ɫ")) expect(KOKORO_SYMBOLS.has(ch)).toBe(true);
  });
});

describe("pronunciation tables", () => {
  it("respells a word through the dictionaries", async () => {
    const r = await say("Run SQL", { SQL: "sequel" });
    expect(r.text).toBe("ɹˈʌn sˈikwəl");
    expect(r.guessed).toEqual([]);
  });

  it("takes exact phonemes", async () => {
    expect((await say("Open Grafana", { Grafana: { phonemes: "ɡɹəfˈɑnə" } })).text).toBe("ˈOpᵊn ɡɹəfˈɑnə");
  });

  it("treats { say } as a respelling", async () => {
    expect((await say("SQL", { SQL: { say: "sequel" } })).text).toBe("sˈikwəl");
  });

  it("matches a capitalized key only in that case", async () => {
    const r = await say("sql", { SQL: "sequel" });
    expect(r.text).not.toBe("sˈikwəl");
  });

  it("matches a lowercase key in any case", async () => {
    expect((await say("Kubectl", { kubectl: "cube control" })).text).toBe("kjˈub kəntɹˈOl");
  });

  it("prefers the longest phrase", async () => {
    const table = { "Doc Detective": "dock detective", Detective: "detect" };
    expect((await say("Open Doc Detective", table)).text).toBe("ˈOpᵊn dˈɑk dətˈɛktɪv");
  });

  it("matches whole words only", async () => {
    expect((await say("steps", { step: "page" })).text).toBe("stˈɛps");
  });

  it("applies to the parts of an identifier", async () => {
    expect((await say("stdoutPath", { stdout: "standard out" })).text).toBe("stˈændəɹd ˈWt pˈæθ");
  });

  it("wins over the dictionary", async () => {
    expect((await say("echo", { echo: "page" })).text).toBe("pˈAʤ");
  });

  it("reports a respelling's unknown words as guessed", async () => {
    const r = await say("kubectl", { kubectl: "kube control" });
    expect(r.guessed).toEqual(["kube"]);
  });
});

describe("validating pronunciation tables", () => {
  it("accepts strings, say and phonemes", () => {
    expect(() =>
      validatePronunciations({ a: "b", c: { say: "d" }, e: { phonemes: "ɡɹəfˈɑnə" } }),
    ).not.toThrow();
  });

  it.each([
    [{ "": "x" }, /empty key/],
    [{ " ": "x" }, /empty key/],
    [{ k: "" }, /empty/],
    [{ k: { say: "a", phonemes: "b" } }, /both/],
    [{ k: {} }, /say.*phonemes|phonemes.*say/],
    [{ k: { phonemes: "ɡ%" } }, /%/],
    [{ k: 3 }, /string/],
  ])("rejects %j", (table, message) => {
    expect(() => validatePronunciations(table as never)).toThrow(InferenceError);
    expect(() => validatePronunciations(table as never)).toThrow(message);
  });
});

describe("periods inside a word", () => {
  it("doesn't end the sentence at a decimal point", async () => {
    expect((await say("Run 2.5 then go.")).text).not.toContain("|");
  });

  it("doesn't end the sentence at a dot in a name", async () => {
    expect((await say("Open example.com then go.")).text).not.toContain("|");
  });

  it("matches a pronunciation key that has a dot in it", async () => {
    const doc = (await say("doc")).text;
    const r = await say("Run Node.js.", { "Node.js": "doc" });
    expect(r.text).toBe(`ɹˈʌn ${doc}.`);
    expect(r.guessed).toEqual([]);
  });
});

describe("punctuation with no words", () => {
  it("keeps an ellipsis on the sentence it ends", async () => {
    expect((await say("Open the page...")).text).not.toContain("|");
  });

  it("keeps a closing quote on the sentence it ends", async () => {
    expect((await say('Type "hello."')).text).not.toContain("|");
  });

  it("produces no sentence from punctuation alone", async () => {
    expect((await say("...")).text).toBe("");
  });
});

describe("letters outside ASCII", () => {
  it("reads an accented word whole, and reports it as guessed", async () => {
    expect((await say("Open café")).guessed).toEqual(["café"]);
  });
});
