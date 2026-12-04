// Words in any script (pure). Letters of every alphabet (Latin, Cyrillic, Greek, Arabic, Hebrew, Devanagari, Thai,
// CJK...) with their combining marks, and digits, are word characters; everything else separates words. Latin
// letters lose their accents ("café" matches "cafe", as before); other scripts keep their marks (a Hindi vowel sign
// is part of the word). Used wherever the app compares or keeps what people and hosts say, so a listener who speaks
// Russian, Greek or Japanese is understood like one who speaks English.

/** At least one letter or digit, in any script (a line worth keeping). */
export function hasWordChar(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s);
}

/** Lower case; accents off Latin letters only. */
export function foldText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase();
}

/** The words of `s`, folded ("Don't" -> "dont"): runs of letters, their marks and digits. */
export function wordsOf(s: string): string[] {
  return foldText(s)
    .replace(/[’']/g, '')
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

/** `s` folded, every run of non-word characters one space ("Dreams (Live)!" -> "dreams live"). */
export function normWords(s: string): string {
  return wordsOf(s).join(' ');
}

/** Writing systems without spaces between words: a run of them is read as overlapping pairs of characters. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Pieces to compare: a word as it is, or (Chinese, Japanese, Thai...) its overlapping character pairs, so two
 * sentences that share a name or a place share pieces even without spaces.
 */
export function comparablePieces(word: string): string[] {
  if (!UNSPACED.test(word)) return [word];
  const chars = [...word];
  if (chars.length < 3) return [word];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i]! + chars[i + 1]!);
  return out;
}

/** A word is in `s` as a whole word (any script), not inside another ("play" not in "replay"). */
export function wholeWordRe(alternatives: readonly string[], flags = ''): RegExp {
  const body = alternatives.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${body})(?![\\p{L}\\p{M}\\p{N}])`, `iu${flags.replace(/[iu]/g, '')}`);
}
