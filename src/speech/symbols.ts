/**
 * Every symbol Kokoro v1.0 has a token for, from its `tokens.txt`. A phoneme
 * string may contain only these: Kokoro drops anything else without a word,
 * which is how a clip silently loses a sound.
 */
export const KOKORO_SYMBOLS: ReadonlySet<string> = new Set(
  ';:,.!?—…"()“” \u0303ʣʥʦʨᵝꭧAIOQSTWYᵊabcdefhijklmnopqrstuvwxyzɑɐɒæβɔɕçɖðʤəɚɛɜɟɡɥɨɪʝɯɰŋɳɲɴøɸθœɹɾɻʁɽʂʃʈʧʊʋʌɣɤχʎʒʔˈˌːʰʲ↓→↗↘ᵻ',
);

/** Punctuation Kokoro voices: it shapes pauses and intonation. */
export const PUNCTUATION = ';:,.!?—…"()“”';
