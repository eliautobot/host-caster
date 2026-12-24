// Quick answers under the on-air line (Now Playing, Home) and in the player's chip: a card for each Your list item
// the hosts bring up, with one-tap answers, shown while the host says it (core/tracker/quick.ts). Several cards stack;
// the oldest fold into "+N more". An answer shows a check (or what happened), the card leaves, and a short Undo shows.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import {
  CalendarCheck,
  CalendarClock,
  Check,
  ChevronDown,
  CircleHelp,
  Clock,
  ListTodo,
  Mail,
  MessageCircleQuestion,
  Package,
  Receipt,
  Reply,
  X,
  type LucideIcon,
} from 'lucide-react';
import { runAction } from '../../actions';
import { BUTTONS, HIDE_AFTER_MS, holdCard, openCards, type QuickAnswer, type QuickCard } from '@/core/tracker/quick';
import { answerQuick, undoQuick } from '@/core/tracker/quickAnswer';
import { untilWords } from '../../list/format';
import type { ActionRecord } from '@/core/actions';
import { ActionCard } from '../../actions/ActionCard';
import { cx, toast } from '../../components';
import { useIsDesktop } from '../../hooks/useMediaQuery';
import { usePresence, useQuick, useReducedMotion } from './useQuick';
import './quick.css';

const KIND_ICON: Record<string, LucideIcon> = { bill: Receipt, invite: CalendarCheck, delivery: Package, deadline: CalendarClock, prepare: CalendarClock, todo: ListTodo, waiting: Clock };
const ANSWER_ICON: Record<QuickAnswer, LucideIcon> = { done: Check, yes: Check, replied: Reply, going: CalendarCheck, snooze: Clock, 'not-sure': CircleHelp, no: X, dismiss: X, 'not-needed': X };
/** answers that close the item: the check flourish */
const CLOSES = new Set<QuickAnswer>(['done', 'yes', 'replied', 'going']);
const AFTER_WORDS: Record<QuickAnswer, string> = {
  done: 'Ticked off',
  yes: 'Ticked off',
  replied: 'Marked replied',
  going: 'Marked going',
  snooze: 'Snoozed',
  'not-sure': 'Snoozed for now',
  no: 'Kept on Your list',
  dismiss: 'Dismissed',
  'not-needed': 'Taken off Your list',
};
const EXIT_MS = 340;

function eyebrow(c: QuickCard): string {
  if (c.speaking) return 'On air now';
  if (c.set === 'ask') return 'Your hosts ask';
  if (c.set === 'reply') return 'Email to answer';
  if (c.set === 'invite') return 'Invitation';
  return c.kind === 'bill' ? 'Bill' : c.kind === 'deadline' ? 'Deadline' : 'On Your list';
}

function TimeLeft({ card }: { card: QuickCard }) {
  // shrinks over the time left before the card hides by itself (not while it is said or held)
  if (card.hideAt === undefined || card.answered) return null;
  const left = Math.max(0, card.hideAt - Date.now());
  const style = { '--t': `${left}ms`, '--from': Math.min(1, left / HIDE_AFTER_MS) } as CSSProperties;
  return <span key={card.hideAt} className="aw-qa__time" style={style} aria-hidden />;
}

function Card({ card, onAction }: { card: QuickCard; onAction: (a: ActionRecord) => void }) {
  const Icon = card.set === 'ask' ? MessageCircleQuestion : card.set === 'reply' ? Mail : KIND_ICON[card.kind] ?? ListTodo;
  const a = card.answered?.answer;
  const AfterIcon = a ? ANSWER_ICON[a] : Check;
  const tap = (answer: QuickAnswer) => void runAction(async () => {
    await answerQuick(card.itemId, answer, Date.now(), onAction, (message) => toast.error('Task not confirmed', message));
  });
  return (
    <article
      className={cx('aw-qa__card', `aw-qa__card--${card.set}`, card.speaking && 'is-speaking', a && 'is-answered', a && CLOSES.has(a) && 'is-closed')}
      aria-label={card.what}
      data-quick={card.itemId}
      onPointerEnter={() => holdCard(card.itemId, 'pointer', true)}
      onPointerLeave={() => holdCard(card.itemId, 'pointer', false)}
      onFocus={() => holdCard(card.itemId, 'focus', true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) holdCard(card.itemId, 'focus', false);
      }}
    >
      <div className="aw-qa__head">
        <span className="aw-qa__icon" aria-hidden>
          <Icon />
        </span>
        <span className="aw-qa__titles">
          <span className="aw-qa__eyebrow">
            {card.speaking && <span className="aw-qa__live" aria-hidden />}
            {eyebrow(card)}
          </span>
          <span className="aw-qa__what">{card.what}</span>
        </span>
      </div>
      {a ? (
        <p className={cx('aw-qa__after', CLOSES.has(a) && 'aw-qa__after--ok')}>
          <span className="aw-qa__check" aria-hidden>
            {CLOSES.has(a) ? (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            ) : (
              <AfterIcon />
            )}
          </span>
          {AFTER_WORDS[a]}
        </p>
      ) : (
        <div className="aw-qa__buttons" role="group" aria-label={`Answer: ${card.what}`}>
          {BUTTONS[card.set].map((b, i) => {
            const B = ANSWER_ICON[b.answer];
            return (
              <button key={b.answer} type="button" className={cx('aw-qa__btn', i === 0 && 'aw-qa__btn--primary')} onClick={() => tap(b.answer)} aria-label={`${b.label}: ${card.what}`}>
                <B aria-hidden />
                <span>{b.label}</span>
              </button>
            );
          })}
        </div>
      )}
      <TimeLeft card={card} />
    </article>
  );
}

export interface QuickAnswersProps {
  /** sheet = Now Playing, home = the Home station card, popover = the player chip's panel */
  variant: 'sheet' | 'home' | 'popover';
  className?: string;
  onReceipt?: (shown: boolean) => void;
}

export function QuickAnswers({ variant, className, onReceipt }: QuickAnswersProps) {
  const s = useQuick();
  const [action, setAction] = useState<ActionRecord>();
  const desktop = useIsDesktop();
  const calm = useReducedMotion();
  const [more, setMore] = useState(false);
  const max = variant === 'popover' ? 3 : desktop ? 4 : 3;
  const waiting = openCards(s);
  const folded = more ? 0 : Math.max(0, waiting.length - max);
  const hidden = new Set(waiting.slice(0, folded).map((c) => c.itemId));
  const shown = usePresence(
    s.cards.filter((c) => !hidden.has(c.itemId)),
    (c) => c.itemId,
    calm ? 140 : EXIT_MS,
  );
  const undo = usePresence(s.undo ? [s.undo] : [], (u) => `${u.itemId}:${u.until}`, calm ? 140 : 260);
  // Now Playing on a phone: the cards sit below the player and can be off the screen; a pill points to them
  const ref = useRef<HTMLElement>(null);
  const below = useBelowScreen(ref, variant === 'sheet' && shown.length > 0);
  useFirstCardHeight(ref, variant === 'sheet', `${folded}|${more}|${shown.map((p) => `${p.key}:${p.leaving ? 1 : 0}`).join()}`);
  // the host brings it up and nobody is touching the screen: a gentle scroll shows the card (the pill only when the
  // listener is busy scrolling or tapping, so the view never jumps under their finger)
  useEffect(() => {
    if (!below || Date.now() - lastTouch < 4000) return;
    ref.current?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'nearest' });
  }, [below, calm]);
  if (!shown.length && !undo.length && !action) return null;
  const count = shown.filter((p) => !p.leaving).length;
  return (
    <section ref={ref} className={cx('aw-qa', `aw-qa--${variant}`, className)} aria-label="Quick answers">
      {action && <ActionCard key={action.id} action={action} onDismiss={() => { setAction(undefined); onReceipt?.(false); }} />}
      {below && count > 0 && (
        <button
          type="button"
          className="aw-qa-jump"
          onClick={() => ref.current?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' })}
        >
          <ChevronDown aria-hidden />
          {count === 1 ? '1 to answer' : `${count} to answer`}
        </button>
      )}
      {(folded > 0 || (more && waiting.length > max)) && (
        <button type="button" className="aw-qa__more" aria-expanded={more} onClick={() => setMore((m) => !m)}>
          {more ? 'Show fewer' : `+${folded} more`}
          <ChevronDown aria-hidden className={cx(more && 'is-up')} />
        </button>
      )}
      <ul className="aw-qa__list">
        {shown.map((p) => (
          <li key={p.key} className={cx('aw-qa__slot', p.leaving && 'is-leaving')}>
            <div className="aw-qa__slot-in">
              <Card card={p.item} onAction={(a) => { setAction(a); onReceipt?.(true); }} />
            </div>
          </li>
        ))}
      </ul>
      {undo.map((p) => (
        <div key={p.key} className={cx('aw-qa__slot', 'aw-qa__slot--undo', p.leaving && 'is-leaving')}>
          <div className="aw-qa__slot-in">
            <div className="aw-qa__undo" role="status">
              <Check aria-hidden className="aw-qa__undo-icon" />
              <span className="aw-qa__undo-text aw-truncate">
                <strong>{p.item.snoozedUntil ? `Snoozed until ${untilWords(p.item.snoozedUntil)}` : p.item.label}</strong> · {p.item.what}
              </span>
              <button type="button" className="aw-qa__undo-btn" onClick={() => void runAction(async () => void (await undoQuick()))} disabled={p.leaving}>
                Undo
              </button>
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}

/**
 * Now Playing: --qa-first on the section = what it takes to show the first open card whole (the "+N more" button
 * above it, the card and its spacing), so the stack can scroll its own space without ever getting shorter than that
 * (NowPlaying.css). Measured from the card, whose height does not change while its slot opens; kept current while
 * the card's size changes (rotation, wrapping).
 */
function useFirstCardHeight(ref: React.RefObject<HTMLElement | null>, on: boolean, key: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const card = el.querySelector<HTMLElement>('.aw-qa__list > .aw-qa__slot:not(.is-leaving) .aw-qa__card');
    const set = () => {
      if (!card) {
        el.style.removeProperty('--qa-first');
        return;
      }
      // the spacing above it: its slot's padding, or its own margin (Now Playing)
      const slotIn = card.parentElement;
      const pad = (slotIn ? parseFloat(getComputedStyle(slotIn).paddingTop) || 0 : 0) + (parseFloat(getComputedStyle(card).marginTop) || 0);
      const list = el.querySelector('.aw-qa__list');
      const above = list ? Math.max(0, list.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop) : 0;
      el.style.setProperty('--qa-first', `${Math.ceil(above + card.offsetHeight + pad)}px`);
    };
    set();
    if (!card || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(set);
    ro.observe(card);
    return () => ro.disconnect();
  }, [ref, on, key]);
}

/** when the listener last touched, scrolled or typed (the cards never scroll the view right after that) */
let lastTouch = 0;
if (typeof document !== 'undefined') {
  for (const type of ['pointerdown', 'wheel', 'touchmove', 'keydown'] as const) {
    document.addEventListener(type, () => (lastTouch = Date.now()), { capture: true, passive: true });
  }
}

/** `el` is below what the screen shows (scrolled out of view under the player), while `watch` is on. */
function useBelowScreen(ref: React.RefObject<HTMLElement | null>, watch: boolean): boolean {
  const [below, setBelow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!watch || !el || typeof IntersectionObserver !== 'function') {
      setBelow(false);
      return;
    }
    // below for a moment only while the cover shrinks to make room (or the card rises in): no flash of the pill
    let t: ReturnType<typeof setTimeout> | undefined;
    const io = new IntersectionObserver(
      ([e]) => {
        clearTimeout(t);
        if (e && !e.isIntersecting && e.boundingClientRect.top > 0) t = setTimeout(() => setBelow(true), 700);
        else setBelow(false);
      },
      { threshold: 0.35 },
    );
    io.observe(el);
    return () => {
      clearTimeout(t);
      io.disconnect();
    };
  }, [ref, watch]);
  return below;
}
