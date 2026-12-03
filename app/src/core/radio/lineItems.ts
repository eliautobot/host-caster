// Which Your list item(s) each break line brings up (BreakLine.items, ids only), so the quick answers show while the
// host says it (core/tracker/quick.ts). The writer tags its lines ([L1] for the first YOUR LIST item, never spoken:
// taken out before the voices and the captions); a line it did not tag gets the items whose key words it says; the
// scripted fallback tags its own lines. A line that brings up nothing gets nothing.
import { contentWords } from '../memory/text';
import type { BreakLine, ContextPacket } from '../types';

export type ListPacket = NonNullable<ContextPacket['tracker']>;

/** [L1], (L2), [L1, L3], [item L1]: a tag the writer puts at the end of a line about a YOUR LIST item */
const TAG = /[[({<]\s*(?:(?:tag|item|list)s?\s*:?\s*)?(L\s*\d{1,2}(?:\s*(?:,|&|\/|and|\s)\s*L\s*\d{1,2})*)\s*[\])}>]/gi;
const REF = /L\s*(\d{1,2})/gi;

export const TAG_RULE =
  'Each YOUR LIST line starts with a tag like [L1]. When a line of yours brings up that item, put its tag at the very end of the line (it is never read out). Only tag a line that really brings the item up.';

/** The writer's name for the n-th YOUR LIST item (0-based). */
export const listRef = (n: number) => `L${n + 1}`;

/** The YOUR LIST lines with their tags, for the break prompt ("- [L1] DUE SOON: ..."). */
export function taggedListLines(list: Pick<ListPacket, 'lines'>): string[] {
  return list.lines.map((l, n) => `- [${listRef(n)}] ${l.replace(/^-\s*/, '')}`);
}

/** Ids for refs ("L2", "l 2", or an id itself) from the list's ids, in order, no repeats. */
export function refIds(refs: unknown, ids: readonly string[]): string[] {
  const out: string[] = [];
  const list = Array.isArray(refs) ? refs : typeof refs === 'string' ? [refs] : [];
  for (const r of list) {
    if (typeof r !== 'string') continue;
    const direct = ids.includes(r) ? r : undefined;
    const byRef = [...r.matchAll(REF)].map((m) => ids[Number(m[1]) - 1]);
    for (const id of direct ? [direct] : byRef) if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Takes the tags out of a line: what is said, and the ids of the items it brings up (unknown refs dropped). */
export function takeTags(text: string, ids: readonly string[] = []): { text: string; items: string[] } {
  const items: string[] = [];
  const said = text.replace(TAG, (_m, inner: string) => {
    for (const id of refIds([inner], ids)) if (!items.includes(id)) items.push(id);
    return ' ';
  });
  return { text: items.length || said !== text ? tidy(said) : text, items };
}

const tidy = (s: string) => s.replace(/\s+([,.!?;:])/g, '$1').replace(/\s{2,}/g, ' ').trim();

/** words that say little about which item it is (any item could have them) */
const GENERIC = new Set(['email', 'messa', 'call', 'meeti', 'remin', 'list', 'today', 'tomor', 'due', 'send', 'event', 'task', 'thing', 'week', 'morni', 'time', 'need', 'make', 'sure', 'check', 'invit', 'deadl', 'soon', 'later', 'want', 'know', 'think', 'right', 'good', 'great']);

function score(itemWords: string[], line: Set<string>): { hits: number; strong: number } {
  let hits = 0;
  let strong = 0;
  for (const w of itemWords) {
    if (!line.has(w)) continue;
    hits++;
    if (!GENERIC.has(w) && w.length >= 3) strong++;
  }
  return { hits, strong };
}

/**
 * The fallback: the items (by index into `about`) whose key words line `text` says. Two words of the item, or its only
 * word; "loose" also takes one telling word (a name, "electric") when nothing better is there.
 */
export function mentionedIn(text: string, about: readonly string[], loose = false): number[] {
  const line = new Set(contentWords(text));
  const out: number[] = [];
  about.forEach((a, n) => {
    const words = [...new Set(contentWords(a))];
    if (!words.length) return;
    const { hits, strong } = score(words, line);
    const enough = words.length === 1 ? hits === 1 && strong === 1 : hits >= 2 && strong >= 1;
    if (enough || (loose && strong >= 1)) out.push(n);
  });
  return out;
}

/**
 * The break's lines with their items: an item the writer tagged keeps the writer's lines; an item it never tagged goes
 * on the lines that say its words (else, loosely, on the first line with one telling word of it). Asks: an item the
 * hosts ask a yes/no about is an ask on its lines with a question mark (on all its lines when none has one). Pure.
 */
export function tagLines(lines: BreakLine[], list: ListPacket | undefined): BreakLine[] {
  const ids = list?.ids ?? [];
  const bare = (l: BreakLine): BreakLine => {
    const { items: _i, asks: _a, ...rest } = l;
    return rest;
  };
  if (!ids.length) return lines.map(bare);
  const about = list?.about ?? [];
  const tagged = lines.map((l) => (l.items ?? []).filter((id) => ids.includes(id)));
  const writerTagged = new Set(tagged.flat());
  ids.forEach((id, n) => {
    if (writerTagged.has(id) || !about[n]) return;
    let hit = false;
    lines.forEach((l, i) => {
      if (mentionedIn(l.text, [about[n]!]).length) {
        tagged[i]!.push(id);
        hit = true;
      }
    });
    if (hit) return;
    // nothing said two of its words: the first untagged line with one telling word (else any line with one)
    const loose = lines.map((l, i) => (mentionedIn(l.text, [about[n]!], true).length ? i : -1)).filter((i) => i >= 0);
    const at = loose.find((i) => !tagged[i]!.length) ?? loose[0];
    if (at !== undefined) tagged[at]!.push(id);
  });
  const asks = new Set(list?.asks ?? []);
  return lines.map((l, i) => {
    const items = [...new Set(tagged[i])];
    if (!items.length) return bare(l);
    const ask = items.filter((id) => {
      if (!asks.has(id)) return false;
      const own = lines.filter((_x, j) => tagged[j]!.includes(id));
      return /\?/.test(l.text) || !own.some((x) => /\?/.test(x.text));
    });
    return { ...bare(l), items, ...(ask.length ? { asks: ask } : {}) };
  });
}
