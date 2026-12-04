// Adding songs, live: the count and the time left, the totals, and the songs themselves as each one is read (its file
// name while it is read, then its title and artist and what became of it). Used by Music folders (DeviceMusicSheet)
// and by the Library while picked files or a music folder are added (ImportProgressCard).
import { useEffect, useState, type ReactNode } from 'react';
import { Check, CopyCheck, LoaderCircle, Timer, TriangleAlert } from 'lucide-react';
import { timeLeft, type AddingActivity, type AddingEntry } from '@/core/library/activity';
import { cx } from '../components';
import './adding.css';

const n = (x: number) => x.toLocaleString();

const STATUS: Record<AddingEntry['status'], { icon: typeof Check; label: string; tone: string }> = {
  reading: { icon: LoaderCircle, label: 'Reading…', tone: 'reading' },
  added: { icon: Check, label: 'Added', tone: 'ok' },
  updated: { icon: Check, label: 'Updated', tone: 'ok' },
  duplicate: { icon: CopyCheck, label: 'Already in your library', tone: 'skip' },
  short: { icon: Timer, label: 'Too short for a song', tone: 'skip' },
  failed: { icon: TriangleAlert, label: 'Could not be read', tone: 'fail' },
};

/** the time left, refreshed every second even when no song finished in that second */
function useTimeLeft(a: AddingActivity): string | undefined {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return timeLeft(a);
}

export function AddingView({ activity: a, actions, compact }: { activity: AddingActivity; actions?: ReactNode; compact?: boolean }) {
  const left = useTimeLeft(a);
  const pct = a.total ? Math.min(100, Math.round((a.done / a.total) * 100)) : 0;
  const totals = [a.added && `${n(a.added)} added`, a.skipped && `${n(a.skipped)} skipped`, a.failed && `${n(a.failed)} could not be read`].filter(Boolean).join(' · ');
  const rows = a.recent.slice(0, compact ? 3 : 8);
  return (
    <div className={cx('aw-adding', compact && 'aw-adding--compact')} role="status" aria-live="polite" aria-busy={!a.stopping}>
      <div className="aw-adding__head">
        <p className="aw-adding__title">
          {a.stopping ? 'Stopping…' : `Adding ${n(Math.min(a.done + 1, a.total))} of ${n(a.total)}`}
          <span className="aw-adding__pct aw-tabular">{pct}%</span>
        </p>
        <div className="aw-adding__bar" aria-hidden>
          <span style={{ width: `${pct}%` }} />
        </div>
        <p className="aw-adding__meta aw-tabular">
          {[a.stopping ? 'Finishing the songs being read' : left, totals].filter(Boolean).join(' · ') || 'Starting…'}
        </p>
      </div>
      {rows.length > 0 && (
        <ul className="aw-adding__list" aria-label="Songs being added">
          {rows.map((e) => {
            const st = STATUS[e.status];
            const Icon = st.icon;
            const title = e.title ?? e.name;
            const sub = e.title ? [e.artist, e.where].filter(Boolean).join(' · ') : e.where;
            return (
              <li key={e.key} className={cx('aw-adding__row', `is-${st.tone}`)}>
                <Icon className="aw-adding__icon" aria-hidden />
                <span className="aw-adding__text">
                  <span className="aw-adding__song aw-truncate" title={e.name}>
                    {title}
                  </span>
                  {sub && <span className="aw-adding__sub aw-truncate">{sub}</span>}
                </span>
                <span className="aw-adding__state">{st.label}</span>
              </li>
            );
          })}
        </ul>
      )}
      {actions && <div className="aw-adding__actions">{actions}</div>}
    </div>
  );
}

/** "1,234 songs added, 12,365 left" after Stop */
export function stoppedWords(r: { added: number; left?: number }): string {
  return `${n(r.added)} song${r.added === 1 ? '' : 's'} added${r.left ? `, ${n(r.left)} left` : ''}.`;
}
