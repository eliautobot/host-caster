// One Your list item: what, kind, when, who, where it came from (with a button that opens it), safety flags, the
// hosts' "looks done" hint, and Done / Snooze / Dismiss.
import { useState } from 'react';
import { Bot, CalendarDays, Check, Clock, ExternalLink, ListChecks, Mail, Mic, NotebookPen, RotateCcw, ShieldAlert, UserRound, X, type LucideIcon } from 'lucide-react';
import { dismiss, markDone, reopen, snooze, updateItem } from '@/core/tracker';
import { openExternal } from '@/core/native';
import { requestTask, doneLine } from '@/core/actions';
import { linked, type TaskEdit, type TaskOp } from '@/core/actions/taskPolicy';
import type { TrackedItem, TrackedSourceType } from '@/core/types';
import { runAction } from '../actions';
import { Badge, Button, Chip, IconButton, Sheet, TextField, cx, toast } from '../components';
import { KIND_LABEL, dueLabel, openLabel, plain, snoozeChoices, untilWords, whoLine } from './format';

const SOURCE_ICON: Record<TrackedSourceType, LucideIcon> = {
  email: Mail,
  event: CalendarDays,
  notion: NotebookPen,
  gtask: ListChecks,
  microsoft: ListChecks,
  todoist: ListChecks,
  you: Mic,
  'ai-app': Bot,
};

function GoogleTasksIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden className="aw-li__gtask-icon">
      <circle cx="12" cy="12" r="11" fill="#4285F4" />
      <path d="M7 12.4l3.2 3.1L17 8.8" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The small Google Tasks mark next to items mirrored from Google Tasks. */
export function GoogleTasksMark() {
  return (
    <span className="aw-li__gtask" title="In Google Tasks">
      <GoogleTasksIcon />
      <span>Google Tasks</span>
    </span>
  );
}

export function ItemRow({ item, now = Date.now() }: { item: TrackedItem; now?: number }) {
  const [snoozing, setSnoozing] = useState(false);
  const done = item.status === 'done';
  const snoozed = item.status === 'snoozed' && (item.snoozedUntil ?? 0) > now;
  const due = dueLabel(item, now);
  const who = whoLine(item);
  const SourceIcon = item.source.type === 'you' && /typed|added/i.test(item.source.label) ? UserRound : SOURCE_ICON[item.source.type] ?? UserRound;
  const isGtask = Boolean(item.gtask) || item.source.type === 'gtask';

  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const service = item.connectedTask ? (item.connectedTask.provider === 'microsoft' ? 'Microsoft To Do' : 'Todoist') : item.notionTask ? 'Notion' : 'Google Tasks';
  const readOnly = item.connectedTask?.readOnly;
  const original = item.connectedTask?.title ?? item.notionTask?.title ?? item.gtask?.title ?? item.what;
  const day = item.due?.slice(0, 10) ?? '';
  const change = async (op: TaskOp, edit?: TaskEdit) => {
    setBusy(true);
    try {
      const a = await requestTask(item, op, edit);
      setEditing(false);
      if (a.status === 'proposed') {
        toast({ title: `Confirm the change in ${service}`, description: 'Review the card at the top of Your list. Nothing has changed yet.' });
        document.querySelector('.aw-list')?.scrollIntoView({ block: 'start' });
      } else if (a.status === 'done') toast({ title: doneLine(a) });
    } finally { setBusy(false); }
  };
  const tick = () =>
    runAction(async () => {
      if (linked(item)) return change(done ? 'reopen' : 'complete');
      if (done) {
        await reopen(item.id);
        return;
      }
      await markDone(item.id, 'you');
      toast({ title: 'Ticked off', description: item.what, action: { label: 'Undo', onClick: () => void reopen(item.id) } });

    });
  const drop = () =>
    runAction(async () => {
      await dismiss(item.id);
      toast({ title: 'Removed from Your list', description: linked(item) ? `Only hidden here. ${service} is unchanged.` : item.what, action: { label: 'Undo', onClick: () => void reopen(item.id) } });
    });
  const later = (until: number) =>
    runAction(async () => {
      await snooze(item.id, until);
      setSnoozing(false);
      toast({ title: `Snoozed until ${untilWords(until, now)}`, description: item.what });
    });

  return (
    <div className={cx('aw-li', done && 'is-done', snoozed && 'is-snoozed', item.flags?.careful && 'is-careful')} data-item={item.id}>
      <button type="button" className={cx('aw-li__check', done && 'is-on')} disabled={busy || readOnly} onClick={() => void tick()} aria-label={done ? `Undo done: ${item.what}` : `Done: ${item.what}`} title={done ? 'Undo done' : 'Done'}>
        <Check aria-hidden />
      </button>

      <div className="aw-li__body">
        <p className="aw-li__what">{item.what}</p>
        <p className="aw-li__meta">
          <span className="aw-li__kind">{KIND_LABEL[item.kind]}</span>
          {snoozed ? (
            <span>Snoozed until {untilWords(item.snoozedUntil!, now)}</span>
          ) : done ? (
            <span>Done{item.doneBy === 'microsoft' || item.doneBy === 'todoist' ? ` in ${service}` : item.doneBy === 'google' ? ' in Google Tasks' : item.doneBy === 'notion' ? ' in Notion' : item.doneBy === 'call-in' ? ' on a call-in' : ''}</span>
          ) : (
            due && <span className={cx('aw-li__due', due.overdue && 'is-overdue')}>{due.text}</span>
          )}
          {who && <span>{who}</span>}
          {isGtask && item.source.type !== 'gtask' && <GoogleTasksMark />}
        </p>
        <p className="aw-li__source">
          {item.source.type === 'gtask' ? <GoogleTasksIcon /> : <SourceIcon aria-hidden />}
          <span className="aw-li__label">{plain(item.source.label)}</span>
          {item.source.link && (
            <button type="button" className="aw-li__open" onClick={() => void openExternal(item.source.link!)}>
              {openLabel(item)}
              <ExternalLink aria-hidden />
            </button>
          )}
          {item.flags?.newSender && <Badge tone="warm">New sender</Badge>}
        </p>

        {readOnly && <p className="aw-li__meta">Read-only list. Make changes in {service}.</p>}
        {linked(item) && !readOnly && !done && (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setTitle(original); setDate(day); setEditing(true); }}>Manage in {service}</Button>
            <Sheet open={editing} onClose={() => setEditing(false)} title={`Manage in ${service}`} size="sm"
              description="These changes affect the original task. To hide it only in Host-Caster, use Dismiss instead.">
              <div className="aw-list">
                <TextField label="Task name" value={title} onChange={setTitle} maxLength={160} />
                {item.connectedTask?.canDate !== false && item.notionTask?.canDate !== false && <TextField label="Due date" type="date" value={date} onChange={setDate} />}
                <Button variant="primary" loading={busy} disabled={!title.trim() || (title.trim() === original && date === day)}
                  onClick={() => void runAction(() => change('edit', {
                    ...(title.trim() === original ? {} : { title: title.trim() }), ...(date === day ? {} : { due: date || null }),
                  }))}>Update in {service}</Button>
                <Button disabled={busy} onClick={() => void runAction(() => change('delete'))}>Delete from {service}…</Button>
              </div>
            </Sheet>
          </>
        )}
        {item.flags?.careful && (
          <p className="aw-li__careful" role="note">
            <ShieldAlert aria-hidden />
            <span>
              <strong>Be careful, check it's real.</strong>
              {item.flags.why ? ` ${plain(item.flags.why)}` : ' Do not pay, sign in or share a code from this message until you have checked it another way.'}
            </span>
          </p>
        )}

        {item.suggestDone && !readOnly && !done && (
          <div className="aw-li__suggest" role="status">
            <span>
              Looks done: {plain(item.suggestDone.why).replace(/\.$/, '')}. Tick it off?
            </span>
            <span className="aw-li__suggest-actions">
              <Button size="sm" variant="primary" icon={Check} onClick={() => void tick()}>
                Tick it off
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void runAction(() => updateItem(item.id, { suggestDone: undefined }))}>
                Not yet
              </Button>
            </span>
          </div>
        )}

        {snoozing && (
          <div className="aw-li__snooze" role="group" aria-label="Snooze until">
            {snoozeChoices(now).map((c) => (
              <Chip key={c.label} size="sm" icon={Clock} onClick={() => void later(c.until)}>
                {c.label}
              </Chip>
            ))}
            <Chip size="sm" onClick={() => setSnoozing(false)}>
              Cancel
            </Chip>
          </div>
        )}
      </div>

      <div className="aw-li__end">
        {done ? (
          <Button size="sm" variant="ghost" icon={RotateCcw} disabled={busy || readOnly} onClick={() => void tick()}>
            {linked(item) ? 'Reopen' : 'Undo done'}
          </Button>
        ) : snoozed ? (
          <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => void runAction(() => reopen(item.id))}>
            Bring back
          </Button>
        ) : (
          <IconButton size="sm" icon={Clock} label="Snooze" active={snoozing} onClick={() => setSnoozing((s) => !s)} />
        )}
        {!done && <IconButton size="sm" icon={X} label="Dismiss" onClick={() => void drop()} />}
      </div>
    </div>
  );
}
