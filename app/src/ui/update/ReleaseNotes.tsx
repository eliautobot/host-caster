// A release's notes (Markdown from GitHub) as text: headings, lists, bold, code and links (opened outside the app).
// Built from core/update/releaseNotes.ts blocks with React elements only: nothing in the notes is ever HTML.
import { useMemo } from 'react';
import { isDesktop, isNative, openExternal } from '@/core/native';
import { parseNotes, type Inline } from '@/core/update/releaseNotes';
import './ServerUpdate.css';

function openOut(e: { preventDefault: () => void }, url: string) {
  if (!isNative && !isDesktop) return;
  e.preventDefault();
  void openExternal(url);
}

function Parts({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.kind === 'bold' ? (
          <strong key={i}>{p.text}</strong>
        ) : p.kind === 'italic' ? (
          <em key={i}>{p.text}</em>
        ) : p.kind === 'code' ? (
          <code key={i}>{p.text}</code>
        ) : p.kind === 'link' ? (
          <a key={i} href={p.url} target="_blank" rel="noopener noreferrer" onClick={(e) => openOut(e, p.url)}>
            {p.text}
          </a>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

export function ReleaseNotes({ notes }: { notes: string }) {
  const blocks = useMemo(() => parseNotes(notes), [notes]);
  if (!blocks.length) return null;
  return (
    <div className="aw-relnotes" data-release-notes>
      {blocks.map((b, i) =>
        b.kind === 'heading' ? (
          b.level === 1 ? (
            <h3 key={i} className="aw-relnotes__h aw-relnotes__h--1"><Parts parts={b.parts} /></h3>
          ) : b.level === 2 ? (
            <h4 key={i} className="aw-relnotes__h aw-relnotes__h--2"><Parts parts={b.parts} /></h4>
          ) : (
            <h5 key={i} className="aw-relnotes__h aw-relnotes__h--3"><Parts parts={b.parts} /></h5>
          )
        ) : b.kind === 'paragraph' ? (
          <p key={i}><Parts parts={b.parts} /></p>
        ) : b.kind === 'code' ? (
          <pre key={i}>{b.text}</pre>
        ) : b.ordered ? (
          <ol key={i}>{b.items.map((item, j) => <li key={j}><Parts parts={item} /></li>)}</ol>
        ) : (
          <ul key={i}>{b.items.map((item, j) => <li key={j}><Parts parts={item} /></li>)}</ul>
        ),
      )}
    </div>
  );
}
