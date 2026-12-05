import { useEffect, useRef, useState } from 'react';
import { BookHeart, Brain, Flag, LoaderCircle, MessageCircle, Search, Send, Square, X } from 'lucide-react';
import type { ActionRecord } from '@/core/actions';
import { hostChat, type ChatMessage } from '@/core/call';
import { reasonedMs, type LiveTurn } from '@/core/call/liveTurn';
import { useHostChat } from '@/state/call';
import { useHosts } from '@/state/hosts';
import { useActiveStation } from '@/state/stations';
import { useTracker } from '@/state/tracker';
import { useIsDesktop } from '../hooks/useMediaQuery';
import { ActionCard } from '../actions/ActionCard';
import { FocusOfferCard } from '../radio/focus/FocusOfferCard';
import { Avatar, AvatarStack, Chip, IconButton, Link, Sheet, TextArea, Toggle, cx } from '../components';
import { ReportBreakSheet, type ReportTarget } from '../radio/ReportBreakSheet';
import { lineup } from '../screens/parts/StationCard';
import './call.css';

const IDEAS = ["How's my day looking?", 'Play something upbeat next', 'Remember that I like jazz', 'Remind me to call Mom at 6'];

/** An action's Yes/No card; it arrives after its message, so it scrolls itself into view once. */
function NewCard({ action }: { action: ActionRecord }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, []);
  return (
    <div ref={box}>
      <ActionCard action={action} className="aw-chat__action" />
    </div>
  );
}

/** Re-renders every second while `on` (a running count). */
function useTick(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

const secs = (ms: number | undefined) => Math.max(1, Math.round((ms ?? 0) / 1000));

/**
 * The model's reasoning, only when it really reasoned: "Thinking… 12 s" while it streams its thoughts (open it to read
 * them as they come), "Thought for 12 s" after. A model that reasoned without showing its thoughts: the time only.
 */
export function ThoughtBlock({ text, ms, live }: { text: string; ms?: number; live?: boolean }) {
  // (an answer handed over whole, as Android's native HTTP does, has no timing worth showing)
  const label = live ? `Thinking… ${secs(ms)} s` : ms && ms >= 1000 ? `Thought for ${secs(ms)} s` : 'Thought';
  if (!text.trim()) {
    return (
      <span className={cx('aw-chat__thought aw-chat__thought--plain', live && 'aw-chat__thought--live')}>
        <Brain aria-hidden /> {label}
      </span>
    );
  }
  return (
    <details className={cx('aw-chat__thought', live && 'aw-chat__thought--live')}>
      <summary>
        <Brain aria-hidden /> <span aria-live={live ? 'off' : undefined}>{label}</span>
      </summary>
      <div className="aw-chat__thought-text">{text}</div>
    </details>
  );
}

/** The answer being written, as it happens: the model's own reasoning, the tool it uses, its reply as it comes. */
function LiveAnswer({ live, name }: { live: LiveTurn | undefined; name: string }) {
  const now = useTick(Boolean(live?.reasoningNow));
  if (!live) return null;
  const nothingYet = !live.reasoning && !live.text && !live.tool && !live.loading;
  return (
    <>
      {live.reasoning && <ThoughtBlock text={live.reasoning} ms={reasonedMs(live, now)} live={live.reasoningNow} />}
      {live.loading && (
        <span className="aw-chat__looking">
          <LoaderCircle aria-hidden className="aw-spin" /> {live.loading}
        </span>
      )}
      {live.tool && (
        <span className="aw-chat__looking">
          <Search aria-hidden /> {live.tool}…
        </span>
      )}
      {live.text.trim() ? (
        <span className="aw-chat__bubble aw-chat__bubble--live">
          {live.text}
          <span className="aw-chat__caret" aria-hidden />
        </span>
      ) : (
        nothingYet && (
          // waiting for the model's first word: nothing is claimed about what it is doing
          <span className="aw-chat__bubble aw-chat__typing" aria-label={`Waiting for ${name}`}>
            <span className="aw-chat__dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
          </span>
        )
      )}
    </>
  );
}

function Thread({ messages }: { messages: ChatMessage[] }) {
  const hosts = useHosts((h) => h.hosts);
  const live = useHostChat((s) => s.live);
  const pending = useTracker((t) => t.pending);
  const refreshPending = useTracker((t) => t.refreshPending);
  const station = useActiveStation();
  // the cards stay with their message after the yes or no (the card shows what happened)
  const [cards, setCards] = useState<Record<string, ActionRecord>>({});
  // "Report this reply": only this one reply (and a note) is sent, never the chat
  const [report, setReport] = useState<ReportTarget>();
  const asked = messages.filter((m) => m.actionId).map((m) => m.actionId!).join(',');
  useEffect(() => {
    if (asked) void refreshPending();
  }, [asked, refreshPending]);
  useEffect(() => {
    if (pending && asked.split(',').includes(pending.id) && !cards[pending.id]) setCards((c) => ({ ...c, [pending.id]: pending }));
  }, [pending, asked, cards]);
  return (
    <>
      {messages.map((m) => {
        const h = m.who === 'host' ? hosts.find((x) => x.id === m.hostId) : undefined;
        const card = m.actionId ? cards[m.actionId] : undefined;
        return (
          <div key={m.id} className={cx('aw-chat__msg', `aw-chat__msg--${m.who}`)}>
            {m.who === 'host' && <span className="aw-chat__avatar">{h && <Avatar avatar={h.avatar} name={h.name} size={28} />}</span>}
            <div className="aw-chat__body">
              {m.who === 'host' && (
                <span className="aw-chat__name">
                  {h?.name ?? 'Host'}
                  {!m.pending && m.text.trim() && (
                    <IconButton
                      icon={Flag}
                      size="sm"
                      label="Report this reply"
                      className="aw-chat__report"
                      onClick={() => setReport({ lines: [{ hostId: m.hostId ?? '', text: m.text }], at: m.at, stationName: station?.name, reply: 'chat' })}
                    />
                  )}
                </span>
              )}
              {m.pending ? (
                <LiveAnswer live={live} name={h?.name ?? 'the host'} />
              ) : (
                <>
                  {m.thought && <ThoughtBlock text={m.thought.text} ms={m.thought.ms} />}
                  {m.text.trim() && <span className="aw-chat__bubble">{m.text}</span>}
                </>
              )}
              {m.notice && <span className="aw-chat__notice">{m.notice}</span>}
              {m.remembered && (
                <span className="aw-chat__remembered" role="status">
                  <BookHeart aria-hidden />
                  <span>
                    Remembered: {m.remembered}.{' '}
                    <Link to="/settings/memory" onClick={() => hostChat.setOpen(false)}>
                      See what your hosts remember
                    </Link>
                  </span>
                </span>
              )}
              {card && <NewCard key={card.id} action={card} />}
              {m.offer && !m.pending && <FocusOfferCard offer={m.offer} className="aw-chat__action" />}
            </div>
          </div>
        );
      })}
      <ReportBreakSheet target={report} onClose={() => setReport(undefined)} />
    </>
  );
}

function ChatBody({ onClose, side }: { onClose: () => void; side: boolean }) {
  const s = useHostChat();
  const station = useActiveStation();
  const all = useHosts((h) => h.hosts);
  const hosts = station ? lineup(all, station.hostIds) : [];
  const names = hosts.map((h) => h.name).join(' & ') || 'your hosts';
  const [text, setText] = useState('');
  const log = useRef<HTMLDivElement>(null);
  const last = s.messages.at(-1);
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' });
  }, [s.messages.length, last?.text.length, s.live?.text.length, s.live?.reasoning.length, s.live?.tool]);
  const send = (msg = text) => {
    if (!msg.trim()) return;
    void hostChat.send(msg);
    setText('');
  };
  return (
    <div className={cx('aw-chat', side && 'aw-chat--side')}>
      {side && (
        <header className="aw-chat__head">
          {hosts.length > 0 && <AvatarStack people={hosts} size={30} />}
          <span className="aw-chat__title">
            <strong>Message the hosts</strong>
            <span className="aw-truncate">{names}</span>
          </span>
          <IconButton icon={X} label="Close the chat" onClick={onClose} />
        </header>
      )}
      <div className="aw-chat__log" ref={log} role="log" aria-label="Chat with the hosts">
        {s.messages.length === 0 ? (
          <div className="aw-chat__empty">
            <MessageCircle aria-hidden />
            <p>
              Write to {names}. They answer right away, and the music keeps playing.
            </p>
            <div className="aw-chat__ideas">
              {IDEAS.map((i) => (
                <Chip key={i} size="sm" onClick={() => send(i)}>
                  {i}
                </Chip>
              ))}
            </div>
          </div>
        ) : (
          <Thread messages={s.messages} />
        )}
      </div>
      <form
        className="aw-chat__compose"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <TextArea
          aria-label="Message"
          className="aw-chat__input"
          placeholder={`Message ${hosts[0]?.name ?? 'the hosts'}...`}
          value={text}
          onChange={setText}
          rows={1}
          autoResize
          data-autofocus
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        {s.busy && <IconButton icon={Square} label="Stop the answer" onClick={() => hostChat.stop()} />}
        <IconButton icon={Send} label="Send" variant="primary" type="submit" disabled={!text.trim()} />
      </form>
      <div className="aw-chat__foot">
        <Toggle size="sm" checked={s.onAir} onChange={(on) => void hostChat.setOnAir(on)} label="Hosts may mention our chat on air" />
      </div>
    </div>
  );
}

/** "Message the hosts": a bottom sheet on phones, a side panel next to the app on computers. */
export function ChatPanel() {
  const open = useHostChat((s) => s.open);
  const isDesktop = useIsDesktop();
  const close = () => hostChat.setOpen(false);
  if (isDesktop) {
    if (!open) return null;
    return (
      <aside className="aw-chat-side" aria-label="Message the hosts">
        <ChatBody onClose={close} side />
      </aside>
    );
  }
  return (
    <Sheet open={open} onClose={close} size="md" title="Message the hosts" className="aw-chat-sheet">
      <ChatBody onClose={close} side={false} />
    </Sheet>
  );
}
