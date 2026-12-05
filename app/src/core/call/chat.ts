// "Message the hosts": a chat thread with the station's hosts while the music plays. The lead host answers right away
// in text with the same powers as a call (lookups, memory, Your list, actions with a Yes/No card, song requests).
// The thread lasts for this listening session (kept on the device for 12 hours) and the listener's words go in the
// journal like a call-in. Off by default: "Hosts may mention our chat on air" lets the next break bring it up.
import { getBrain, getHost, getSettings, getStation, kvGet, kvSet } from '../db';
import { radio } from '../radio';
import { summarize } from '../context/context';
import { createEmitter } from '../util/emitter';
import { hostsBrain, wakeHostsBrain, type HostsBrain } from './brain';
import { focusTurnLine } from '../radio/focusLines';
import { onFocusOffer } from '../radio/focusStore';
import { answerFocusOffer } from '../radio/focusTake';
import type { CallLine, FocusOfferView } from './session';
import { applyActivity, newLiveTurn, reasonedMs, type LiveTurn } from './liveTurn';

export interface ChatMessage {
  id: number;
  who: 'you' | 'host';
  hostId?: string;
  text: string;
  at: number;
  /** the host is writing it (the typing dots), or it is still coming in */
  pending?: boolean;
  /** a question waiting for yes or no: the card under the message */
  actionId?: string;
  /** the AI did not answer properly */
  notice?: string;
  /** the model reasoned for this answer: its words when it showed them, and for how long (ms) */
  thought?: { text: string; ms?: number };
  /** what the hosts now remember ("remember that ...") */
  remembered?: string;
  /** the hosts offered the whole library for an artist or album: Yes/No buttons under the message */
  offer?: FocusOfferView;
}

export interface ChatState {
  messages: ChatMessage[];
  /** host messages the listener has not seen (the panel was closed) */
  unread: number;
  open: boolean;
  busy: boolean;
  /** what the hosts' brain is doing for the answer being written, as it happens (core/call/liveTurn.ts) */
  live?: LiveTurn;
  /** the next breaks may bring up the chat */
  onAir: boolean;
  /** first host message after a send: ms from send to its first words (measured) */
  lastReplyMs?: number;
}

import { CHAT_KEY as KEY, CHAT_ON_AIR_KEY as ON_AIR_KEY } from './onair';
const KEEP_MS = 12 * 3600_000;
const MAX_KEEP = 80;
const BRAIN_TTL_MS = 10 * 60_000;

/** What the station's hosts and their brains are right now (their records' update times): a change means a new brain. */
async function brainSignature(stationId: string): Promise<string> {
  const station = await getStation(stationId);
  if (!station) return '';
  const hosts = await Promise.all(station.hostIds.map((h) => getHost(h)));
  const brains = await Promise.all([...new Set(hosts.map((h) => h?.brainId).filter((x): x is string => Boolean(x)))].map((b) => getBrain(b)));
  return [station.updatedAt, ...hosts.map((h) => `${h?.id}:${h?.updatedAt}:${h?.brainId ?? ''}`), ...brains.map((x) => `${x?.id}:${x?.updatedAt}`)].join('|');
}

class HostChat {
  private emitter = createEmitter<{ state: ChatState }>();
  private _state: ChatState = { messages: [], unread: 0, open: false, busy: false, onAir: false };
  private seq = 0;
  private brain?: { station: string; sig: string; at: number; p: Promise<HostsBrain> };
  private loaded?: Promise<void>;
  private controller?: AbortController;

  constructor() {
    // the hosts' offer of the whole library ended another way (the next message, a newer offer, 15 minutes)
    onFocusOffer((e) => e.outcome && this.offerEnded(e.outcome.id, e.outcome.is));
  }

  get state(): ChatState {
    return this._state;
  }

  on(cb: (s: ChatState) => void): () => void {
    return this.emitter.on('state', cb);
  }

  private set(patch: Partial<ChatState>) {
    this._state = { ...this._state, ...patch };
    this.emitter.emit('state', this._state);
  }

  /** The thread kept from earlier in this session (and the on-air switch). */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const row = (await kvGet<{ at: number; messages: ChatMessage[] }>(KEY).catch(() => undefined))?.value;
      const onAir = (await kvGet<boolean>(ON_AIR_KEY).catch(() => undefined))?.value === true;
      const messages = row && Date.now() - row.at < KEEP_MS ? row.messages.filter((m) => !m.pending) : [];
      this.seq = Math.max(0, ...messages.map((m) => m.id));
      this.set({ messages: [...messages, ...this._state.messages], onAir });
    })();
    return this.loaded;
  }

  private save() {
    const messages = this._state.messages.filter((m) => !m.pending).slice(-MAX_KEEP);
    void kvSet(KEY, { at: Date.now(), messages }).catch(() => undefined);
  }

  setOpen(open: boolean): void {
    this.set({ open, ...(open ? { unread: 0 } : {}) });
    if (open) {
      void this.load();
      // a local model takes a while to load: it starts waking while the listener types
      void this.wake().catch(() => undefined);
    }
  }

  /** Wakes the hosts' model when it is local (the hosts built for the last message, else just the station's brain). */
  private async wake(): Promise<void> {
    const id = radio.state.stationId ?? (await getSettings()).activeStationId;
    if (!id) return;
    const b = this.brain;
    if (b && b.station === id && Date.now() - b.at < BRAIN_TTL_MS) return (await b.p).warm();
    const station = await getStation(id);
    if (station) await wakeHostsBrain(station);
  }

  async setOnAir(on: boolean): Promise<void> {
    this.set({ onAir: on });
    await kvSet(ON_AIR_KEY, on);
  }

  clear(): void {
    this.controller?.abort();
    this.set({ messages: [], unread: 0, busy: false, live: undefined });
    this.save();
  }

  private async hosts(): Promise<HostsBrain> {
    const id = radio.state.stationId ?? (await getSettings()).activeStationId;
    if (!id) throw new Error('Pick a station first, then message its hosts.');
    const b = this.brain;
    // a host, the station's line-up or a host's brain changed (on this device or synced from another): the next
    // message already goes to the new brain, not the one kept from before
    const sig = await brainSignature(id);
    if (b && b.station === id && b.sig === sig && Date.now() - b.at < BRAIN_TTL_MS) return b.p;
    const p = (async () => {
      const station = await getStation(id);
      if (!station) throw new Error('Pick a station first, then message its hosts.');
      return hostsBrain(station, 'text', { requestSong: (said) => radio.requestSong(said), nowPlaying: () => summarize(radio.nowPlaying), music: radio.musicHooks() });
    })();
    this.brain = { station: id, sig, at: Date.now(), p };
    p.catch(() => {
      if (this.brain?.p === p) this.brain = undefined;
    });
    return p;
  }

  private add(m: Omit<ChatMessage, 'id' | 'at'>): ChatMessage {
    const msg = { ...m, id: ++this.seq, at: Date.now() };
    this.set({ messages: [...this._state.messages, msg] });
    return msg;
  }

  private patch(id: number, patch: Partial<ChatMessage>) {
    this.set({ messages: this._state.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) });
  }

  /** The listener sends a message; the host answers right away (the music keeps playing). */
  async send(text: string): Promise<void> {
    const said = text.trim();
    if (!said) return;
    await this.load();
    const t0 = Date.now();
    const history: CallLine[] = this._state.messages.filter((m) => !m.pending).slice(-14).map((m) => ({ id: m.id, who: m.who, hostId: m.hostId, text: m.text, at: m.at }));
    this.add({ who: 'you', text: said });
    history.push({ id: this.seq, who: 'you', text: said, at: Date.now() });
    this.save();
    // one answer at a time: a new message while the host writes waits for it
    while (this._state.busy) await new Promise((r) => setTimeout(r, 150));
    const typing = this.add({ who: 'host', text: '', pending: true });
    const controller = (this.controller = new AbortController());
    this.set({ busy: true, live: newLiveTurn() });
    try {
      const hosts = await this.hosts();
      this.patch(typing.id, { hostId: hosts.lead.id });
      const reply = await hosts.reply(said, history, {
        signal: controller.signal,
        onLookup: () => undefined,
        // what the model does, as it does it: the bubble shows it (its reasoning, the tool it uses, its reply)
        activity: (a) => {
          if (this.controller === controller && this._state.live) this.set({ live: applyActivity(this._state.live, a) });
        },
        onLoading: (text) => {
          const live = this._state.live;
          if (this.controller === controller && live && !live.text && !live.reasoning) this.set({ live: { ...live, loading: text } });
        },
      });
      if (controller.signal.aborted) return;
      this.set({ lastReplyMs: Date.now() - t0, live: undefined });
      // no words (the AI failed): what really happened is the notice, no made-up host line
      const lines = reply.lines.length ? reply.lines : [{ hostId: hosts.lead.id, text: '' }];
      for (const [i, l] of lines.entries()) {
        const msg = i === 0 ? typing : this.add({ who: 'host', hostId: l.hostId, text: '', pending: true });
        const first = i === 0;
        const last = i === lines.length - 1;
        this.patch(msg.id, {
          hostId: l.hostId,
          text: l.text,
          pending: false,
          ...(first && reply.thought ? { thought: reply.thought } : {}),
          ...(last && reply.actionId ? { actionId: reply.actionId } : {}),
          ...(last && reply.offer ? { offer: reply.offer } : {}),
          ...(last && reply.notice ? { notice: reply.notice } : {}),
          ...(last && reply.remembered ? { remembered: reply.remembered } : {}),
        });
        if (!this._state.open && l.text) this.set({ unread: this._state.unread + 1 });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      this.patch(typing.id, { pending: false, text: '', notice: `Your hosts' AI did not answer (${err instanceof Error ? err.message : String(err)}).` });
    } finally {
      if (this.controller === controller) this.set({ busy: false, live: undefined });
      this.save();
    }
  }

  /** Stop: the answer being written ends where it is (what the model already wrote stays, marked stopped). */
  stop(): void {
    const controller = this.controller;
    if (!controller || !this._state.busy) return;
    const live = this._state.live;
    controller.abort();
    const pending = [...this._state.messages].reverse().find((m) => m.pending);
    if (pending) this.patch(pending.id, { pending: false, text: live?.text.trim() ?? '', notice: 'Stopped.', ...(live?.reasoning ? { thought: { text: live.reasoning, ms: reasonedMs(live) } } : {}) });
    this.set({ busy: false, live: undefined });
    this.save();
  }

  /** The Yes/No buttons under the hosts' offer of the whole library: the host answers in the thread. */
  async answerOffer(id: string, yes: boolean): Promise<void> {
    const msg = this._state.messages.find((m) => m.offer?.id === id);
    if (!msg?.offer || msg.offer.answer) return;
    const turn = await answerFocusOffer(id, yes).catch(() => undefined);
    this.offerEnded(id, turn ? (yes ? 'yes' : 'no') : 'gone');
    if (turn) this.add({ who: 'host', hostId: msg.hostId, text: focusTurnLine(turn) });
    this.save();
  }

  private offerEnded(id: string, answer: 'yes' | 'no' | 'gone') {
    const msg = this._state.messages.find((m) => m.offer?.id === id);
    if (msg?.offer && !msg.offer.answer) this.patch(msg.id, { offer: { ...msg.offer, answer } });
  }
}

export type { HostChat };
export const hostChat = new HostChat();
