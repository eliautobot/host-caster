import { describe, expect, it } from 'vitest';
import { parseInline, parseNotes, safeUrl } from './releaseNotes';

describe('release notes', () => {
  it('headings, paragraphs, bullets, numbered lists and code', () => {
    const blocks = parseNotes(
      "## What's new\r\n\r\nA calmer start.\nSecond line.\n\n- **Faster** start\n- [Docs](https://example.com/docs)\n  more of it\n\n1. one\n2) two\n\n```sh\ngit pull\n```\n---\n#### Small",
    );
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'list', 'list', 'code', 'heading']);
    expect(blocks[0]).toEqual({ kind: 'heading', level: 2, parts: [{ kind: 'text', text: "What's new" }] });
    expect(blocks[1]).toEqual({ kind: 'paragraph', parts: [{ kind: 'text', text: 'A calmer start. Second line.' }] });
    expect(blocks[2]).toEqual({
      kind: 'list',
      ordered: false,
      items: [
        [{ kind: 'bold', text: 'Faster' }, { kind: 'text', text: ' start' }],
        [{ kind: 'link', text: 'Docs', url: 'https://example.com/docs' }, { kind: 'text', text: ' more of it' }],
      ],
    });
    expect(blocks[3]).toMatchObject({ kind: 'list', ordered: true, items: [[{ text: 'one' }], [{ text: 'two' }]] });
    expect(blocks[4]).toEqual({ kind: 'code', text: 'git pull' });
    expect(blocks[5]).toMatchObject({ kind: 'heading', level: 3 });
  });

  it('HTML stays text and only http(s) links are links', () => {
    const parts = parseInline('<img src=x onerror=alert(1)> [click](javascript:alert(1)) [ok](http://a.example/x) see https://b.example/y.');
    expect(parts).toEqual([
      { kind: 'text', text: '<img src=x onerror=alert(1)> [click](javascript:alert(1)) ' },
      { kind: 'link', text: 'ok', url: 'http://a.example/x' },
      { kind: 'text', text: ' see ' },
      { kind: 'link', text: 'https://b.example/y', url: 'https://b.example/y' },
      { kind: 'text', text: '.' },
    ]);
    expect(safeUrl('data:text/html,hi')).toBeUndefined();
    expect(safeUrl('/relative')).toBeUndefined();
  });

  it('italic, inline code, and snake_case left alone', () => {
    expect(parseInline('an *easy* one, `UPDATE_CHECK=off` and some_name_here _too_')).toEqual([
      { kind: 'text', text: 'an ' },
      { kind: 'italic', text: 'easy' },
      { kind: 'text', text: ' one, ' },
      { kind: 'code', text: 'UPDATE_CHECK=off' },
      { kind: 'text', text: ' and some_name_here ' },
      { kind: 'italic', text: 'too' },
    ]);
  });

  it('empty notes are no blocks; a huge body is capped', () => {
    expect(parseNotes('  \n\n')).toEqual([]);
    expect(parseNotes(Array.from({ length: 2000 }, (_, i) => `# ${i}`).join('\n')).length).toBe(400);
  });
});
