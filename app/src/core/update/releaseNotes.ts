// Release notes (GitHub release Markdown) as plain blocks the UI renders as text: headings, paragraphs, bullet and
// numbered lists, code lines, with bold, italic, inline code and links inside. Nothing becomes HTML: tags show as the
// text they are, and only http(s) links are links (opened outside the app). Anything else stays as written.

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'italic'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; text: string; url: string };

export type NoteBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; parts: Inline[] }
  | { kind: 'paragraph'; parts: Inline[] }
  | { kind: 'list'; ordered: boolean; items: Inline[][] }
  | { kind: 'code'; text: string };

/** at most this many blocks are shown (the server keeps 20,000 characters) */
export const NOTES_MAX_BLOCKS = 400;

/** an http(s) address, or undefined (javascript:, data:, relative and odd ones are not links) */
export function safeUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

// [text](url) | `code` | **bold** / __bold__ | *italic* / _italic_ (after a space or at the start, so snake_case
// stays) | a bare http(s) address. No lookbehind: older iOS WebViews cannot parse it.
const INLINE = /\[([^\]\n]{1,300})\]\(([^)\s]{1,2000})\)|`([^`\n]{1,500})`|\*\*([^*\n]{1,500})\*\*|__([^_\n]{1,500})__|(^|[\s(])(?:\*([^*\s][^*\n]{0,500}?)\*|_([^_\s][^_\n]{0,500}?)_)(?![\w*])|(https?:\/\/[^\s<>()]{1,2000}[^\s<>().,;:!?'"])/g;

/** The inline parts of one line of text. */
export function parseInline(text: string): Inline[] {
  const parts: Inline[] = [];
  const push = (p: Inline) => {
    const last = parts.at(-1);
    if (p.kind === 'text' && last?.kind === 'text') last.text += p.text;
    else if (p.kind !== 'text' || p.text) parts.push(p);
  };
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    push({ kind: 'text', text: text.slice(at, m.index) });
    const [all, linkText, linkUrl, code, bold1, bold2, before, italic1, italic2, bare] = m;
    if (linkText !== undefined) {
      const url = safeUrl(linkUrl);
      push(url ? { kind: 'link', text: linkText, url } : { kind: 'text', text: all });
    } else if (code !== undefined) push({ kind: 'code', text: code });
    else if (bold1 !== undefined || bold2 !== undefined) push({ kind: 'bold', text: (bold1 ?? bold2)! });
    else if (italic1 !== undefined || italic2 !== undefined) {
      push({ kind: 'text', text: before ?? '' });
      push({ kind: 'italic', text: (italic1 ?? italic2)! });
    }
    else if (bare !== undefined) {
      const url = safeUrl(bare);
      push(url ? { kind: 'link', text: bare, url } : { kind: 'text', text: bare });
    }
    at = m.index + all.length;
  }
  push({ kind: 'text', text: text.slice(at) });
  return parts;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,6}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,6}\d{1,4}[.)]\s+(.*)$/;
const FENCE = /^\s{0,3}(```|~~~)/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

/** Markdown release notes -> blocks. Line endings and stray whitespace do not matter. */
export function parseNotes(markdown: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | undefined;
  const flush = () => {
    if (para.length) blocks.push({ kind: 'paragraph', parts: parseInline(para.join(' ')) });
    if (list) blocks.push({ kind: 'list', ordered: list.ordered, items: list.items.map(parseInline) });
    para = [];
    list = undefined;
  };
  for (let i = 0; i < lines.length && blocks.length < NOTES_MAX_BLOCKS; i++) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    if (!line.trim() || RULE.test(line)) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const level = Math.min(3, heading[1].length) as 1 | 2 | 3;
      blocks.push({ kind: 'heading', level, parts: parseInline(heading[2]) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? undefined : NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = Boolean(numbered);
      if (para.length || (list && list.ordered !== ordered)) flush();
      list ??= { ordered, items: [] };
      list.items.push((bullet ?? numbered)![1]);
      continue;
    }
    // a line under a list item continues it; else it is part of a paragraph
    if (list && /^\s/.test(line)) list.items[list.items.length - 1] += ` ${line.trim()}`;
    else {
      if (list) flush();
      para.push(line.trim().replace(/^>\s?/, ''));
    }
  }
  flush();
  return blocks.slice(0, NOTES_MAX_BLOCKS);
}
