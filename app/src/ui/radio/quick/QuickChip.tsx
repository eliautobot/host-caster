// The player bar's (desktop) and the mini player's (phone) quick-answers chip: "2 to answer" while cards are up; a tap
// opens them above it. Not on Home and Now Playing, where the cards sit under the on-air line. It also holds the one
// polite live region that tells a screen reader a card came up ("Electric bill: Done, Snooze, Dismiss") or was answered.
import { useEffect, useRef, useState } from 'react';
import { MessageSquareReply } from 'lucide-react';
import { BUTTONS, openCards } from '@/core/tracker/quick';
import { useRadio } from '@/state/radio';
import { useRoute } from '@/state/router';
import { cx } from '../../components';
import { QuickAnswers } from './QuickAnswers';
import { useQuick } from './useQuick';
import './quick.css';

/** Says each new card and each answer once, politely. */
function QuickAnnouncer() {
  const s = useQuick();
  const seen = useRef(new Set<string>());
  const said = useRef<string | undefined>(undefined);
  const [text, setText] = useState('');
  useEffect(() => {
    const fresh = openCards(s).filter((c) => !seen.current.has(c.itemId));
    const ids = new Set(s.cards.map((c) => c.itemId));
    for (const id of [...seen.current]) if (!ids.has(id)) seen.current.delete(id);
    fresh.forEach((c) => seen.current.add(c.itemId));
    const undo = s.undo && `${s.undo.itemId}:${s.undo.until}` !== said.current ? s.undo : undefined;
    if (undo) said.current = `${undo.itemId}:${undo.until}`;
    const parts = [
      ...fresh.map((c) => `${c.what}: ${BUTTONS[c.set].map((b) => b.label).join(', ')}.`),
      ...(undo ? [`${undo.label}: ${undo.what}. Undo is available.`] : []),
    ];
    if (parts.length) setText(parts.join(' '));
  }, [s]);
  return (
    <div className="sr-only" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  );
}

export function QuickChip({ variant }: { variant: 'bar' | 'mini' }) {
  const s = useQuick();
  const onAir = useRadio((r) => r.onAir);
  const path = useRoute((r) => r.path);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const waiting = openCards(s).length;
  const here = path === '/' || path === '/now-playing';
  const [receipt, setReceipt] = useState(false);
  const show = onAir && !here && (waiting > 0 || (open && (receipt || s.cards.length > 0 || Boolean(s.undo))));

  useEffect(() => {
    if (!show) setOpen(false);
  }, [show]);
  useEffect(() => {
    if (!open) { setReceipt(false); return; }
    const away = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <>
      <QuickAnnouncer />
      {show && (
        <div ref={wrap} className={cx('aw-qa-chipwrap', `aw-qa-chipwrap--${variant}`)}>
          {open && (
            <div className="aw-qa-pop" id={`aw-qa-pop-${variant}`} role="dialog" aria-label="Quick answers">
              <QuickAnswers variant="popover" onReceipt={setReceipt} />
            </div>
          )}
          <button
            type="button"
            className={cx('aw-qa-chip', `aw-qa-chip--${variant}`, open && 'is-open')}
            aria-expanded={open}
            aria-controls={`aw-qa-pop-${variant}`}
            aria-label={`${waiting === 1 ? '1 quick answer' : `${waiting} quick answers`} for your hosts. ${open ? 'Close' : 'Open'} them`}
            onClick={() => setOpen((o) => !o)}
          >
            <span className="aw-qa-chip__dot" aria-hidden />
            <MessageSquareReply aria-hidden />
            {/* a narrow player bar shows the number only (player.css) */}
            <span className="aw-qa-chip__label">
              {waiting > 0 ? (
                <>
                  <span className="aw-qa-chip__n">{waiting}</span>
                  <span className="aw-qa-chip__words"> to answer</span>
                </>
              ) : (
                <span className="aw-qa-chip__words">Answered</span>
              )}
            </span>
          </button>
        </div>
      )}
    </>
  );
}
