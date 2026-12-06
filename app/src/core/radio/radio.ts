import { privateOverlap, publicShow, rememberAired } from './showMemory';
// core/radio: drives a station on top of `player`. Decides breaks, prepares them before the song ends (context,
// script, voice), airs them between songs. Never leaves silence: anything late or failed is skipped.
import { reportNowPlaying } from '../api';
import { addBreak, getSettings, getStation, saveSettings } from '../db';
import { markInboxUsed } from '../context/sources';
import { anyApp, mediaNotification, type AnyAppNowPlaying } from '../native';
import { player } from '../player';
import type { Break, BreakLine, HeadsUp, RadioEventName, RadioEvents, RadioState, Station, Track, TrackSummary, VoiceClip } from '../types';
import { claim, headsUpWatch, listHeadsUps, markAired, pendingHeadsUps, release, snoozeLast } from '../agent/headsup';
import { deliveryFor, isAcknowledgement, scriptedSay } from '../agent/changes';
import { createEmitter } from '../util/emitter';
import { airBreak, type AirMode } from './air';
import { atOrigin, atDestination, type SongBoundary } from './songBoundary';
import { planTopicKeys, shouldBreakAfter, type BreakKind } from './planner';
import { skippedNotice, standInNotice } from './notice';
import { deviceStandIn, loadLineup, prepareBreak, warmUpBrains, type PreparedBreak } from './prepare';
import { speak } from '../voice/voice';
import { playOrder, stationQueue, type StationQueue } from './queue';
import { clearFocus, onFocusChange } from './focusStore';
import type { FocusTurn } from './focusLines';
import { takeFocusTurn } from './focusTake';
import { StationDevices } from './devicesBack';
import { DeviceOfflineError } from '../player/errors';
import { isMood, isSongRequest, nextInboxAsk, queueRequest, queueTrack, requestQuery, type InboxAsk, type SongRequest } from './requests';
import type { MusicHooks } from '../agent/kit/types';
import type { NotionWrite } from './notionAsk';
import { learnFromWords, memoryOnPlay, noteBreak, noteGotIt, noteHeadsUp, noteRequested, noteSaid, startMemory, takeMemoryCommand, type MemoryChange } from '../memory';
import { maybeNotionRecap, takeNotionWrite } from './notionWrite';
import { takeActionTurn, type ActionTurn } from '../actions/callin';
import { addItem } from '../tracker/store';
import { markListAired } from '../tracker/brief';
import { answersTold } from '../tracker/quickAnswer';
import { breakOver as quickBreakOver, clearCards, lineEnded as quickLineEnded, lineStarted as quickLineStarted } from '../tracker/quick';
import { nextInboxTurn } from '../actions/inbox';
import type { FollowUp } from '../agent/followup';
import { callInTurn } from './callinAgent';
import { settleWithin, untilAborted } from '../util/abort';

/** start writing this long before the song ends (slow local models need the head start) ... */
const PREP_LEAD_MS = 80_000;
/** ... or earlier when recent breaks took long to get ready (a slow cloud voice): twice the slowest, plus this */
const PREP_MARGIN_MS = 20_000;
const PREP_LEAD_MAX_MS = 240_000;
/** a break that is not ready when its song ends gets this long, then the next song starts */
const HOLD_GRACE_MS = 2500;
/** a late break may still air over the first seconds of the next song */
const LATE_AIR_MS = 20_000;
/** a call-in on air with less than this left in the song stands in for that song's break (no second break after it) */
const CALLIN_COVERS_MS = 60_000;
const PREP_TIMEOUT_MS = 120_000;
/** the steps before a break is written (an AI app's song request or note) wait at most this long */
const INBOX_WAIT_MS = 60_000;
/** a break on air ends after this long whatever it waits for (a normal one takes 20 to 90 s) */
const AIR_MAX_MS = 300_000;
/** a stopped break gets this long to tidy up before the next one may start */
const AIR_SETTLE_MS = 3000;
/** a call-in answer that needs a live lookup and is not ready this long after it started: a host holds the line */
const HOLD_LINE_AFTER_MS = 2500;
const HOLD_LINES = [
  'One sec, let me pull that up.',
  'Good question. Give me a second to check.',
  "Hang on, I'm looking that up right now.",
  'Let me check that for you, one moment.',
];

interface Pending {
  slot?: SongBoundary;
  trackId: string;
  promise: Promise<PreparedBreak | undefined>;
  ready?: PreparedBreak;
  done: boolean;
  late: boolean;
  controller: AbortController;
}

class Radio {
  private emitter = createEmitter<RadioEvents>();
  private _state: RadioState = { onAir: false, nextBreakIn: 0, phase: 'off' };
  private station?: Station;
  private offs: (() => void)[] = [];
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private pending?: Pending;
  private songsSinceBreak = 0;
  private airedSinceTrack = false;
  private openingDone = false;
  private current?: Track;
  /** the song whose break a call-in already took (see coverBreak) */
  private coveredTrackId?: string;
  private airLock: Promise<void> = Promise.resolve();
  private session = 0;
  private live = false;
  private anyAppMode = false;
  private anyAppPrev?: TrackSummary;
  private anyAppKey = '';
  private nextStartAt = 0;
  /** the break on air (not in the log until it ends): the next break's writer must know what was just said */
  private onAirBreak?: Break;
  /** the segments of the break on air, and the last one a skip was noted for (core/memory journal) */
  private onAirSegments: string[] = [];
  private skipNoted?: string;
  private hostNames = new Map<string, string>();
  /** how long the last breaks took to get ready (ms), newest last */
  private prepTimes: number[] = [];
  /** heads-up lines voiced ahead for the break after this song (it was written before they came in) */
  private headsUpLines = new Map<string, { text: string; clip: Promise<VoiceClip> }>();
  /** a live call is on (core/call): nothing airs, the break on air stops */
  private inCall = false;
  /** Your devices: devices the station left out, and whether the music stopped only because one went offline */
  private away = new StationDevices({ onBack: () => void this.refreshQueue().catch(() => undefined) });
  private refreshing?: Promise<void>;
  private refreshAgain = false;
  private airing?: AbortController;
  /** an AI app's request set the focus while a break is being written: that break says so (no rewrite of it) */
  private focusInPrep = false;

  get state(): RadioState {
    return this._state;
  }

  on<E extends RadioEventName>(event: E, cb: (payload: RadioEvents[E]) => void): () => void {
    return this.emitter.on(event, cb);
  }

  private set(patch: Partial<RadioState>) {
    this._state = { ...this._state, ...patch };
    this.emitter.emit('state', this._state);
  }

  private later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  /** Tells the server what is on air (AI apps can ask over MCP). Best effort. */
  private report(speakingId?: string) {
    const t = this.current;
    void reportNowPlaying({
      playing: this._state.onAir,
      onAir: this._state.onAir,
      station: this.station?.name,
      track: t ? { title: t.title, artist: t.artist, album: t.album } : undefined,
      hosts: this.station?.hostIds.map((id) => this.hostNames.get(id) ?? '').filter(Boolean),
      speaking: speakingId ? this.hostNames.get(speakingId) : undefined,
    });
  }

  // ------------------------------------------------------------------------------------------------ start / stop

  async start(stationId: string, opts: { restart?: boolean } = {}): Promise<void> {
    if (this._state.onAir && this._state.stationId === stationId && !opts.restart) {
      if (player.state.status !== 'playing') await player.play();
      return;
    }
    this.stop();
    const station = await getStation(stationId);
    if (!station) throw new Error('That station was deleted');
    startMemory();
    const q = await stationQueue(station);
    if (q.anyApp) {
      if (!anyApp.available) throw new Error('Any music app mode needs the Host-Caster Android app');
      if (!(await anyApp.hasPermission()) && !(await anyApp.requestPermission())) {
        throw new Error('Allow notification access so Host-Caster can see what your music app is playing');
      }
    } else if (!q.tracks.length) {
      throw new Error('This station has no songs yet. Add music in your Library, or pick other sources for it.');
    }
    const session = ++this.session;
    this.station = station;
    if (!q.anyApp && !q.live) this.away.built(q);
    this.songsSinceBreak = 0;
    this.openingDone = false;
    this.airedSinceTrack = false;
    this.coveredTrackId = undefined;
    this.live = q.live;
    this.anyAppMode = q.anyApp;
    if ((await getSettings()).activeStationId !== station.id) await saveSettings({ activeStationId: station.id });
    this.hostNames = new Map((await loadLineup(station)).map((h) => [h.id, h.name]));
    void warmUpBrains(station);
    this.set({ stationId: station.id, onAir: true, phase: 'music', speakingHostId: undefined, caption: undefined, script: undefined, notice: undefined, noticeLink: undefined, nextBreakIn: 1 });
    this.subscribe(session);
    // heads-ups: the calendar and mail are checked every few minutes while the radio plays
    headsUpWatch.start(station, { playing: () => this.isPlaying(), deliver: (h) => this.deliverHeadsUp(h) });
    if (q.anyApp) {
      this.anyAppKey = '';
      this.anyAppPrev = undefined;
      // keeps the radio alive in the background while the other app plays
      void mediaNotification.update({ title: station.name, artist: 'Your hosts are on air' }, true, { ownAudio: false });
      const now = await anyApp.start();
      if (now?.playing) void this.onAnyAppTrack(now);
      return;
    }
    this.focusEnded(station, q);
    const queue = playOrder(q, station.shuffle);
    await player.load(queue, 0);
    await player.play();
  }

  /**
   * Builds what plays next again from the station, keeping the song on now (Your devices: a device the station left out,
   * or whose songs had left the queue while it was offline, is back). When the music had stopped only because a device
   * went offline, it plays again; a station the person paused stays paused. Nothing for a stream or any-app station, or
   * off air.
   */
  refreshQueue(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
      } while (this.refreshAgain);
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    const station = this.station;
    if (!this._state.onAir || !station || this.live || this.anyAppMode) return;
    const session = this.session;
    const q = await stationQueue(station);
    if (session !== this.session || q.live || q.anyApp || !q.tracks.length) return;
    this.away.built(q);
    this.focusEnded(station, q);
    const current = player.state.track?.id;
    const queue = playOrder(q, station.shuffle, { after: current });
    if (this.away.halted) {
      // it stopped only because a device went offline, while on air: it starts again by itself
      this.away.halted = false;
      await player.load(queue, 0);
      if (session === this.session) await player.play();
      return;
    }
    player.clearUpcoming();
    // a focus's order already goes on after the song on now (a one-song album plays again after it)
    await player.addToQueue(q.focus ? (queue[0]?.id === current ? queue.slice(1) : queue) : queue.filter((t) => t.id !== current));
  }

  /** The focus changed: what plays next is built again, and a break already written for the old next song is rewritten. */
  private async refocus(): Promise<void> {
    const session = this.session;
    const quiet = this.focusInPrep;
    await this.refreshQueue().catch(() => undefined);
    if (session === this.session && !quiet) this.rewritePending();
  }

  /** The station's focus (only an artist or album) has no songs left: it ends, and the station plays everything. */
  private focusEnded(station: Station, q: StationQueue) {
    if (q.focusEnded) void clearFocus(station.id, 'ended').catch(() => undefined);
  }

  stop(): void {
    this.session++;
    this.airing?.abort();
    // off air: no quick answers left on screen
    clearCards();
    this.away.stop();
    this.offs.forEach((off) => off());
    this.offs = [];
    this.timers.forEach((t) => clearTimeout(t));
    this.timers.clear();
    this.pending?.controller.abort();
    this.pending = undefined;
    headsUpWatch.stop();
    this.headsUpLines.clear();
    if (this._state.onAir && !this.anyAppMode) player.pause();
    if (this.anyAppMode) {
      void anyApp.stop();
      void mediaNotification.clear();
    }
    this.anyAppMode = false;
    player.stopVoice();
    if (this.station) void reportNowPlaying({ playing: false, onAir: false });
    this.station = undefined;
    this.current = undefined;
    this.set({ onAir: false, phase: 'off', speakingHostId: undefined, caption: undefined, script: undefined, lineIndex: undefined, nextBreakIn: 0 });
  }

  /**
   * Picks up edits to the station on air (hosts, talk settings, segments) from the next break on, without
   * restarting the music. A change of music source needs a restart, so that is left to the caller.
   */
  async reload(): Promise<void> {
    const id = this.station?.id;
    if (!id || !this._state.onAir) return;
    const fresh = await getStation(id);
    if (!fresh || this.station?.id !== id) return;
    this.station = fresh;
    this.hostNames = new Map((await loadLineup(fresh)).map((h) => [h.id, h.name]));
  }

  /** "Talk to the host": a call-in that breaks in right away (starts the tuned station when off air). */
  async talkNow(prompt?: string): Promise<void> {
    if (!this._state.onAir) {
      const id = this._state.stationId ?? (await getSettings()).activeStationId;
      if (!id) throw new Error('Pick a station first');
      await this.start(id);
    }
    const station = this.station;
    if (!station) return;
    const session = this.session;
    const said = prompt?.trim() || 'Just checking in. What is going on?';
    // "got it, thanks" after a heads-up: that item is not told again (no reminder on top of it)
    if (isAcknowledgement(said)) {
      await snoozeLast().catch(() => undefined);
      void noteGotIt(said);
    }
    // what they said goes in the journal
    if (prompt?.trim()) void noteSaid(said);
    this.set({ phase: 'preparing', speakingHostId: undefined, caption: undefined, notice: undefined, noticeLink: undefined });
    // the song under the call-in, so the hosts can name what is playing
    const under = this.anyAppMode ? this.anyAppPrev : this.current;
    // a question that needs a live lookup: if the answer is not ready in a moment, a host says so first
    let hold: Promise<void> | undefined;
    let settled = false;
    const onLookup = () =>
      this.later(() => {
        if (!settled && !hold && session === this.session) hold = this.sayHoldLine(station).catch(() => undefined);
      }, HOLD_LINE_AFTER_MS);
    // only an artist or album, everything again, a yes to the whole library: done by code first (focusTake.ts)
    const focus = prompt?.trim() ? await takeFocusTurn(said, station).catch(() => undefined) : undefined;
    // with an AI brain, one agent turn does what they asked with the hosts' tools and writes the answer (agent/kit)
    const turn = prompt?.trim() && !focus ? await callInTurn(station, said, { music: this.musicHooks(), onLookup }).catch(() => undefined) : undefined;
    let { memory, request, notion, action } = turn ?? {};
    if (!turn && !focus && prompt?.trim()) {
      // the scripted fallback's plain command reader: "remember that ...", "play ...", a Notion note, Your list
      memory = await takeMemoryCommand(said, 'call').catch(() => undefined);
      request = memory ? undefined : await this.takeRequest(said);
      // words about the calendar, Google Tasks or an invitation are for the actions engine, never a Notion note
      const forActions = /\b(calendar|google tasks?|invite|invitation|rsvp)\b/i.test(said) && !/\bnotion\b/i.test(said);
      notion = memory || request || forActions ? undefined : await takeNotionWrite(said, station).catch(() => undefined);
      // a Notion to-do is also on Your list (the listener's own words)
      if (notion?.ok && notion.kind === 'todo') void addItem({ what: notion.text, kind: 'todo', source: { type: 'you', label: 'You said it on a call-in (also in Notion)' } }).catch(() => undefined);
      // Your list ("remind me to ...", "I sent the quotes") and a yes or no to what the hosts asked before
      action = !memory && !request && !notion ? await takeActionTurn({ said, origin: 'call-in' }).catch(() => undefined) : undefined;
    }
    const ready = await this.prepare(station, 'callin', said, new AbortController(), under, undefined, undefined, request, undefined, notion, onLookup, memory, action, turn?.answer, focus);
    settled = true;
    // anything else worth remembering: learned while the answer airs (never in the way of it)
    if (prompt?.trim() && !memory) void learnFromWords(said, 'call', { stationId: station.id });
    if (hold) await hold;
    if (!ready || session !== this.session) {
      if (session === this.session) this.set({ phase: 'music' });
      if (!ready) throw new Error('Your hosts could not pick up right now. Check the Brains page.');
      return;
    }
    await this.air(ready, this.anyAppMode ? 'anyapp' : 'over', undefined, { chime: !hold });
  }

  /**
   * A live call (core/call) starts or ends. While it is on, no break, call-in answer or heads-up airs (a break
   * that is on air stops now); breaks are prepared as usual and the music is held by the call.
   */
  setCall(on: boolean): void {
    this.inCall = on;
    if (!on) return;
    this.airing?.abort();
    player.stopVoice();
    if (this._state.phase === 'talking') this.set({ phase: 'music', speakingHostId: undefined, caption: undefined, script: undefined, lineIndex: undefined });
  }

  /** The radio follows another music app (Android any-app mode). */
  get anyAppActive(): boolean {
    return this.anyAppMode;
  }

  /** The song under the hosts right now (the other app's in any-app mode). */
  get nowPlaying(): Track | TrackSummary | undefined {
    return this.anyAppMode ? this.anyAppPrev : this.current;
  }

  /** A song request from a live call or chat: queued to play next (after the call), or not found. */
  requestSong(said: string): Promise<SongRequest | undefined> {
    return this.takeRequest(said);
  }

  /** "One sec, let me pull that up": the lead host holds the line over the music while an answer is looked up. */
  private async sayHoldLine(station: Station): Promise<void> {
    const host = (await loadLineup(station))[0];
    if (!host) return;
    const text = HOLD_LINES[Math.floor(Math.random() * HOLD_LINES.length)]!;
    const clip = await speak(host, text, { stationId: station.id, timeoutMs: 6000 }).catch(() => speak(deviceStandIn(host), text));
    const session = this.session;
    const mini = {
      station,
      hosts: [host],
      plan: { kind: 'callin', topics: [], items: [], lines: 1, outro: false, intro: false, mix: 0 },
      packet: {} as PreparedBreak['packet'],
      lines: [{ hostId: host.id, text }],
      clips: [clip],
      mode: 'builtin',
      tookMs: 0,
    } satisfies PreparedBreak;
    const run = async () => {
      if (session !== this.session || this.inCall) return;
      this.set({ phase: 'talking', speakingHostId: host.id, caption: text });
      try {
        await airBreak(mini, this.anyAppMode ? 'anyapp' : 'over', { chime: true, onLine: () => undefined });
      } finally {
        if (session === this.session) this.set({ phase: 'preparing', speakingHostId: undefined, caption: undefined });
      }
    };
    const next = this.airLock.then(run, run);
    this.airLock = next.catch(() => undefined);
    await next;
  }

  /** Skips the break on air (or the one being prepared). */
  skipBreak(): void {
    this.noteSkippedBreak();
    this.airing?.abort();
    this.pending?.controller.abort();
    this.pending = undefined;
    player.stopVoice();
  }

  // ------------------------------------------------------------------------------------------------ events

  private subscribe(session: number) {
    const live = () => session === this.session;
    if (this.anyAppMode) {
      this.offs.push(anyApp.on('trackchange', (t) => live() && void this.onAnyAppTrack(t)));
      return;
    }
    this.offs.push(
      player.on('trackstart', (t) => live() && this.onTrackStart(t)),
      player.on('nearend', (t) => live() && this.onNearEnd(t)),
      player.on('userskip', () => {
        if (!live()) return;
        this.pending?.controller.abort();
        this.pending = undefined;
      }),
      player.on('breakskip', () => live() && this.noteSkippedBreak()),
      // Your devices: songs of a device that went offline left (or did not start); the station takes them back later
      player.on('leftout', () => live() && this.away.offline()),
      player.on('skipped', (e) => live() && e.track.source === 'remote' && this.away.offline(e.track)),
      player.on('error', (err) => live() && err instanceof DeviceOfflineError && this.away.offline(player.state.track)),
      player.on('trackend', () => live() && this.away.ended()),
      player.on('state', (st) => live() && this.away.state(st.status)),
      // only an artist or album (focusStore.ts): what plays next is built again, the song on now plays on
      onFocusChange((c) => live() && c.why !== 'ended' && c.stationId === this.station?.id && void this.refocus()),
    );
  }

  private onTrackStart(track: Track) {
    const station = this.station;
    if (!station) return;
    const p = this.pending;
    if (p?.slot && !atOrigin(p.slot, player) && !(p.late && atDestination(p.slot, player))) {
      p.controller.abort();
      this.pending = undefined;
    }
    const first = !this.current;
    if (!first && !this.airedSinceTrack) this.songsSinceBreak++;
    this.airedSinceTrack = false;
    this.coveredTrackId = undefined;
    this.current = track;
    this.nextStartAt = Date.now();
    this.report();
    memoryOnPlay(station);
    if (this.live || track.source === 'stream' || player.state.live) return this.scheduleStreamBreak(station);
    const due = !this.openingDone || shouldBreakAfter(station, this.songsSinceBreak);
    this.set({ nextBreakIn: due ? 1 : Math.max(1, station.talkEvery - this.songsSinceBreak) });
    if (!due || !station.hostIds.length) return;
    const dur = track.durationMs || player.state.durationMs;
    const wait = dur > 0 ? Math.max(0, dur - this.prepLead()) : 0;
    const visit = player.playbackVisit;
    this.later(() => player.playbackVisit === visit && this.current?.id === track.id && this.startPrep(track), wait);
  }

  private onNearEnd(track: Track) {
    if (this.current?.id === track.id && this._state.nextBreakIn <= 1) this.startPrep(track);
  }

  /** How long before a song's end its break starts getting ready: longer when recent breaks were slow. */
  prepLead(): number {
    const slowest = Math.max(0, ...this.prepTimes);
    return Math.min(PREP_LEAD_MAX_MS, Math.max(PREP_LEAD_MS, slowest * 2 + PREP_MARGIN_MS));
  }

  private notePrep(ms: number) {
    this.prepTimes = [...this.prepTimes, ms].slice(-5);
  }

  /** Starts writing the break that follows `track` and books its slot after the song. */
  private startPrep(track: Track) {
    const station = this.station;
    if (!station || player.state.track?.id !== track.id || this.pending?.trackId === track.id || this.coveredTrackId === track.id) return;
    const kind: BreakKind = this.openingDone ? 'regular' : 'opening';
    const controller = new AbortController();
    const entry: Pending = { trackId: track.id, done: false, late: false, controller, promise: Promise.resolve(undefined) };
    const visit = player.playbackVisit;
    const s0 = player.state;
    const left = s0.track?.id === track.id ? (s0.durationMs || track.durationMs) - s0.positionMs : track.durationMs;
    const deadline = left > 0 ? Date.now() + left : undefined;
    entry.promise = (async () => {
      // a song an AI app asked for (request_song over MCP) is queued next and announced in this break (or only an
      // artist or album: Up next is built again before this break names the next song)
      const ask = await this.beforeBreak(this.inboxRequest(), controller.signal);
      // an AI app asked the hosts to do something (the agent, or the plain reader without AI): Your list or Notion now,
      // anything in another account asked in this break (only the listener's yes runs it)
      const inbox = await this.beforeBreak(nextInboxTurn(station), controller.signal);
      if (controller.signal.aborted) return undefined;
      const notion = inbox?.notion;
      const action = inbox?.action;
      // songs that cannot play here (checked ahead by the player) leave the queue before the host names one
      await player.aheadReady(4000);
      if (controller.signal.aborted || player.playbackVisit !== visit) return undefined;
      const q = player.state;
      entry.slot = { visit, from: track.id, to: player.followingTrack };
      return this.prepare(station, kind, undefined, controller, track, entry.slot.to, q.queue.slice(q.index + 1, q.index + 4), ask?.request, deadline, notion, undefined, undefined, action, undefined, ask?.focus);
    })().then((b) => {
      entry.done = true;
      entry.ready = b;
      if (b && entry.late) void this.airLate(entry, b);
      return b;
    });
    this.pending = entry;
    const book = () => this.pending === entry && player.holdAfterCurrent((signal) => this.hold(entry, signal));
    // talk over the intro: this song started while the last break is still on air. A hold booked now would run
    // right after that break (same boundary), so book it once the break is over.
    if (player.state.holding || this._state.phase === 'talking') void this.airLock.then(() => this.later(book, 0));
    else book();
  }

  /**
   * A step before a break is written (an AI app's song request or note): it gets INBOX_WAIT_MS and ends with the
   * break's own stop. Whatever it was waiting for, the break goes on without it rather than never coming.
   */
  private async beforeBreak<T>(step: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    return settleWithin(untilAborted(step, signal), INBOX_WAIT_MS, undefined).catch(() => undefined);
  }

  private async hold(entry: Pending, signal: AbortSignal) {
    if (entry !== this.pending || !this._state.onAir) return;
    let ready = entry.ready;
    if (!entry.done) {
      const cancel = () => {
        entry.controller.abort();
        if (this.pending === entry) this.pending = undefined;
      };
      if (signal.aborted) { cancel(); return; }
      signal.addEventListener('abort', cancel, { once: true });
      try {
        ready = await settleWithin(untilAborted(entry.promise, signal), HOLD_GRACE_MS, undefined).catch(() => undefined);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    }
    if (signal.aborted || entry !== this.pending) return;
    if (!ready) {
      // not ready: the next song starts now; the break may still air over its intro
      entry.late = !entry.done;
      return;
    }
    this.pending = undefined;
    await this.air(ready, 'hold', signal, { slot: entry.slot });
  }

  private async airLate(entry: Pending, b: PreparedBreak) {
    if (entry !== this.pending) return;
    this.pending = undefined;
    if (Date.now() - this.nextStartAt > LATE_AIR_MS || player.state.status !== 'playing') return;
    if (entry.slot && atDestination(entry.slot, player)) await this.air(b, 'over', entry.controller.signal, { slot: entry.slot });
  }

  private scheduleStreamBreak(station: Station) {
    if (!station.hostIds.length) return;
    const every = Math.max(4, Math.min(40, station.talkEvery * 4)) * 60_000;
    const session = this.session;
    this.set({ nextBreakIn: 1 });
    const run = async () => {
      if (session !== this.session) return;
      const b = await this.prepare(station, this.openingDone ? 'stream' : 'opening', undefined, new AbortController());
      if (b && session === this.session && player.state.status === 'playing') await this.air(b, 'over');
      if (session === this.session) this.later(() => void run(), every);
    };
    this.later(() => void run(), this.openingDone ? every : 25_000);
  }

  private async onAnyAppTrack(t: AnyAppNowPlaying) {
    const station = this.station;
    // '' = nothing playing; the same key again = a metadata refresh of the same song
    if (!station || !t.key || !t.title || t.key === this.anyAppKey) return;
    this.anyAppKey = t.key;
    const ready = this.pending?.ready;
    this.pending = undefined;
    if (ready) await this.air(ready, 'anyapp');
    else if (this.anyAppPrev) this.songsSinceBreak++;
    const now: TrackSummary = { id: `anyapp:${t.key}`, title: t.title, artist: t.artist ?? '', album: t.album ?? '', durationMs: t.durationMs ?? 0, source: 'stream' };
    this.anyAppPrev = now;
    void mediaNotification.update({ title: station.name, artist: `${now.title}${now.artist ? ` · ${now.artist}` : ''}` }, true, { ownAudio: false });
    const due = !this.openingDone || shouldBreakAfter(station, this.songsSinceBreak);
    this.set({ nextBreakIn: due ? 1 : Math.max(1, station.talkEvery - this.songsSinceBreak) });
    if (!due) return;
    // written now, aired when the next song starts (over its intro); the next song is unknown, so no intro
    const controller = new AbortController();
    const entry: Pending = { trackId: now.id, done: false, late: false, controller, promise: Promise.resolve(undefined) };
    entry.promise = this.prepare(station, this.openingDone ? 'regular' : 'opening', undefined, controller, now).then((b) => {
      entry.done = true;
      entry.ready = b;
      return b;
    });
    this.pending = entry;
  }

  // ------------------------------------------------------------------------------------------------ heads-ups

  /** On air and the music playing (heads-ups stay quiet while paused). */
  private isPlaying(): boolean {
    return this._state.onAir && (this.anyAppMode || player.state.status === 'playing');
  }

  /** Something urgent just changed: over the music now, right after this song, or first in the next break. */
  private async deliverHeadsUp(h: HeadsUp): Promise<void> {
    const station = this.station;
    if (!station || !this.isPlaying()) return;
    const cfg = (await getSettings()).connections.headsUps;
    const s = player.state;
    const cur = this.current;
    const music = Boolean(cur && !this.anyAppMode && !this.live && !s.live);
    const left = music ? (s.durationMs || cur!.durationMs) - s.positionMs : 0;
    const now = Date.now();
    const breakIns = (await listHeadsUps()).filter((x) => x.via === 'breakin' && x.airedAt && now - x.airedAt < 3_600_000).length;
    const booked = Boolean(cur && this.pending?.trackId === cur.id);
    const how = deliveryFor(h, { breakIn: cfg?.breakIn ?? 'now', breakInsLastHour: breakIns, songLeftMs: music && left > 0 ? left : undefined, breakAfterSong: booked || this._state.nextBreakIn <= 1 });
    if (how === 'breakin') return this.breakIn(h);
    if (how !== 'afterSong' || !music) return;
    // the break after this song is already being written: its line is voiced now and goes first in it
    if (booked) this.voiceAhead(h, now + Math.max(0, left));
    else this.breakAfterSong();
  }

  private voiceAhead(h: HeadsUp, at: number) {
    const station = this.station;
    if (!station || this.headsUpLines.has(h.id)) return;
    const text = h.say ?? scriptedSay(h, at);
    const clip = loadLineup(station).then(([lead]) => {
      if (!lead) throw new Error('This station has no hosts');
      return speak(lead, text, { stationId: station.id, timeoutMs: 20_000 }).catch(() => speak(deviceStandIn(lead), text));
    });
    clip.catch(() => undefined);
    this.headsUpLines.set(h.id, { text, clip });
  }

  /** A break right after the song on now, even when the station would play another song first. */
  private breakAfterSong() {
    const cur = this.current;
    if (!cur || this.pending?.trackId === cur.id || this.coveredTrackId === cur.id) return;
    const s = player.state;
    const left = (s.durationMs || cur.durationMs) - s.positionMs;
    this.set({ nextBreakIn: 1 });
    const visit = player.playbackVisit;
    this.later(() => player.playbackVisit === visit && this.current?.id === cur.id && this.startPrep(cur), Math.max(0, left - this.prepLead()));
  }

  /** "Quick heads-up: your 2 o'clock was just cancelled": the lead host over the ducked music, then the song goes on. */
  private async breakIn(h: HeadsUp): Promise<void> {
    const station = this.station;
    if (!station || !claim(h.id)) return;
    try {
      const host = (await loadLineup(station))[0];
      if (!host) return;
      const ahead = this.headsUpLines.get(h.id);
      const text = ahead?.text ?? h.say ?? scriptedSay(h, Date.now());
      const clip = await (ahead?.clip ?? speak(host, text, { stationId: station.id, timeoutMs: 15_000 })).catch(() => speak(deviceStandIn(host), text));
      // paused meanwhile: it waits for the music
      if (!this.isPlaying() || station !== this.station) return;
      const b: PreparedBreak = {
        station,
        hosts: [host],
        plan: { kind: 'headsup', topics: ['headsUp'], items: [{ segment: 'headsUp', key: `headsup:${h.id}` }], lines: 1, outro: false, intro: false, mix: 0 },
        packet: {} as PreparedBreak['packet'],
        lines: [{ hostId: host.id, text }],
        clips: [clip],
        mode: 'builtin',
        tookMs: 0,
      };
      await this.air(b, this.anyAppMode ? 'anyapp' : 'over');
    } finally {
      release(h.id);
    }
  }

  /** Heads-ups that came in after this break was written go first in it, said by the lead host. */
  private async addHeadsUpLines(b: PreparedBreak): Promise<void> {
    if (b.plan.kind === 'callin' || b.plan.kind === 'headsup') return;
    const planned = new Set(b.plan.items.map((i) => i.key));
    const seg = b.station.segments;
    const waiting = (await pendingHeadsUps().catch(() => [])).filter((h) => !planned.has(`headsup:${h.id}`) && (h.mailId ? seg.email : seg.calendar)).slice(0, 2);
    const lead = b.hosts[0];
    if (!waiting.length || !lead) return;
    const now = Date.now();
    const add = waiting.map((h) => {
      const ahead = this.headsUpLines.get(h.id);
      const text = ahead?.text ?? h.say ?? scriptedSay(h, now);
      const clip = ahead?.clip ?? speak(lead, text, { stationId: b.station.id, timeoutMs: 15_000 }).catch(() => speak(deviceStandIn(lead), text));
      return { h, text, clip };
    });
    const n = add.length;
    b.lines.unshift(...add.map((a) => ({ hostId: lead.id, text: a.text })));
    b.clips.unshift(...add.map((a) => a.clip));
    if (b.timeLine) b.timeLine = { ...b.timeLine, index: b.timeLine.index + n };
    if (b.relative) b.relative = Object.fromEntries(Object.entries(b.relative).map(([k, v]) => [Number(k) + n, v]));
    b.plan = { ...b.plan, items: [...add.map((a) => ({ segment: 'headsUp' as const, key: `headsup:${a.h.id}` })), ...b.plan.items] };
  }

  // ------------------------------------------------------------------------------------------------ song requests

  /**
   * A call-in that asks for a song: find it and play it next. A break already written for this song would
   * introduce the old next song, so it is written again. Live streams and other apps cannot take a request.
   */
  private async takeRequest(said: string): Promise<SongRequest | undefined> {
    if (this.anyAppMode || this.live || player.state.live || !isSongRequest(said)) return undefined;
    const query = requestQuery(said);
    if (isMood(query)) return undefined;
    return this.queued(await queueRequest(query, this.current?.id));
  }

  /** The hosts' play_song tool (core/agent/kit): a song plays next with the app's own player, never over another app. */
  musicHooks(): MusicHooks {
    return {
      canQueue: () =>
        this.anyAppMode ? 'Another music app is playing, so songs cannot be queued from here' : this.live || player.state.live ? 'A live radio stream is playing, so songs cannot be queued' : true,
      queue: async (query, trackId) => (this.anyAppMode || this.live || player.state.live ? undefined : this.queued(await queueTrack(trackId, query, this.current?.id))),
    };
  }

  /** After a request is queued: noted, and a break already written for the old next song is written again. */
  private queued(request: SongRequest): SongRequest {
    if (request.found) void noteRequested(request.found);
    if (request.found) this.rewritePending();
    return request;
  }

  /** A break already written for the song on now would introduce the old next song: it is written again. */
  private rewritePending() {
    const cur = this.current;
    if (cur && this.pending?.trackId === cur.id) {
      this.pending.controller.abort();
      this.pending = undefined;
      this.startPrep(cur);
    }
  }

  /** The oldest song request from an AI app (MCP inbox): a song queued next, or only an artist or album (focusTake.ts). */
  private async inboxRequest(): Promise<InboxAsk | undefined> {
    if (this.anyAppMode || this.live || player.state.live) return undefined;
    const station = this.station;
    this.focusInPrep = true;
    let ask: InboxAsk | undefined;
    try {
      ask = await nextInboxAsk(this.current?.id, (text) => takeFocusTurn(text, station, { from: 'app', intent: true }));
    } finally {
      this.focusInPrep = false;
    }
    // the focus changed: what plays next is built before the break names it
    if (ask?.focus) await this.refreshQueue().catch(() => undefined);
    return ask;
  }

  // ------------------------------------------------------------------------------------------------ prepare / air

  private async prepare(
    station: Station,
    kind: BreakKind,
    callIn: string | undefined,
    controller: AbortController,
    songBefore?: Track | TrackSummary,
    songAfter?: Track,
    upcoming?: Track[],
    request?: SongRequest,
    deadline?: number,
    notion?: NotionWrite,
    onLookup?: () => void,
    memory?: MemoryChange,
    action?: ActionTurn,
    answer?: FollowUp,
    focus?: FocusTurn,
  ): Promise<PreparedBreak | undefined> {
    const session = this.session;
    const showPrep = kind === 'callin';
    if (showPrep) this.set({ phase: 'preparing' });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('The break took too long to write'));
    }, PREP_TIMEOUT_MS);
    try {
      // the race: a break is never left waiting on work that ignores the stop (it is retried with the next song)
      const b = await untilAborted(
        prepareBreak({ station, kind, callIn, songBefore, songAfter, upcoming, request, notion, deadline, signal: controller.signal, onAir: this.onAirBreak, onLookup, memory, action, answer, focus }),
        controller.signal,
      );
      if (session === this.session && kind !== 'callin') this.notePrep(b.tookMs);
      return session === this.session && !controller.signal.aborted ? b : undefined;
    } catch (err) {
      if (session !== this.session) return undefined;
      if (controller.signal.aborted && !timedOut) return undefined;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[hostcaster] break skipped:', msg);
      const code = (err as { code?: unknown }).code;
      this.set({ ...skippedNotice(msg, typeof code === 'string' ? code : undefined), phase: this._state.phase === 'preparing' ? 'music' : this._state.phase });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** One break on air at a time. */
  private air(b: PreparedBreak, mode: AirMode, signal?: AbortSignal, opts: { chime?: boolean; slot?: SongBoundary } = {}): Promise<void> {
    const session = this.session;
    const slot = opts.slot;
    const eligible = () => session === this.session && !signal?.aborted && this._state.onAir && !this.inCall &&
      (!slot || (mode === 'hold' ? atOrigin(slot, player) : atDestination(slot, player) && Date.now() - this.nextStartAt <= LATE_AIR_MS));
    const run = async () => {
      if (!eligible()) return;
      await this.addHeadsUpLines(b).catch(() => undefined);
      if (!eligible()) return;
      const airing = (this.airing = new AbortController());
      const abort = () => airing.abort();
      signal?.addEventListener('abort', abort, { once: true });
      // breaks air one at a time: one that never ends (a voice that never reports done) would hold every later break
      const cap = setTimeout(() => airing.abort(new Error('The break ran too long')), AIR_MAX_MS);
      this.set({ phase: 'talking', script: b.lines, lineIndex: undefined, notice: undefined, noticeLink: undefined });
      // a heads-up break-in is not a break: the station's song count goes on
      if (b.plan.kind === 'callin') this.coverBreak(b);
      else if (b.plan.kind !== 'headsup') this.countBreak(b);
      const now = Date.now();
      this.onAirSegments = b.plan.items.map((i) => i.segment);
      this.onAirBreak = { id: `on-air-${now}`, createdAt: now, updatedAt: now, stationId: b.station.id, at: now, lines: [], topics: planTopicKeys(b.plan), songBefore: b.songBefore, songAfter: b.songAfter };
      let aired: Promise<void> | undefined;
      // quick answers: a break stopped before its last line was said takes its cards away
      let saidAll = false;
      try {
        aired = airBreak(b, mode, {
          signal: airing.signal,
          slot, onStale: abort,
          chime: opts.chime !== false,
          onLine: (line: BreakLine, i: number) => {
            if (session !== this.session) return;
            this.set({ speakingHostId: line.hostId, caption: line.text, lineIndex: i });
            this.emitter.emit('line', line);
            if (i === 0) this.report(line.hostId);
            if (line.items?.length) void quickLineStarted(line);
          },
          onConfirmed: (line, i) => {
            if (session !== this.session || airing.signal.aborted || !this.onAirBreak) return;
            this.onAirBreak.lines.push({...line});
            void rememberAired({station:b.station.id, show:this.onAirBreak.id, index:i, at:Date.now(), cast:b.hosts,
              line, publicTalk:publicShow(b.plan) && !privateOverlap(line.text,b.packet), brief:b.packet.showBrief}).catch(()=>undefined);
          },
          onLineEnd: (line: BreakLine, i: number) => {
            if (session !== this.session) return;
            quickLineEnded(line);
            if (i === b.lines.length - 1) saidAll = true;
          },
        });
        await untilAborted(aired, airing.signal);
        if (session !== this.session || airing.signal.aborted) return;
        if (!b.lines.some(line => line.text)) return;
        if (slot && atOrigin(slot, player) && player.followingTrack?.id !== slot.to?.id) b.songAfter = undefined;
        await this.record(b);
        this.journalBreak(b);
        if (b.plan.kind !== 'headsup') void maybeNotionRecap(b.station).catch(() => undefined);
      } catch (err) {
        if (!airing.signal.aborted) console.warn('[hostcaster] break failed on air', err);
        // stopped: it tidies up (the music back to full) before the next break, but never holds it for long
        else if (aired) await settleWithin(aired.catch(() => undefined), AIR_SETTLE_MS, undefined);
      } finally {
        clearTimeout(cap);
        signal?.removeEventListener('abort', abort);
        if (this.airing === airing) this.airing = undefined;
        this.onAirBreak = undefined;
        quickBreakOver(airing.signal.aborted && !saidAll);
        if (session === this.session) {
          const notice = standInNotice(b);
          this.set({ phase: 'music', speakingHostId: undefined, caption: undefined, script: undefined, lineIndex: undefined, ...notice });
        }
      }
    };
    const next = this.airLock.then(run, run);
    this.airLock = next.catch(() => undefined);
    return next;
  }

  /**
   * A regular break goes on air: reset the song count now, not after it aired. With talk over the intro the next
   * song starts while the hosts still talk, and its trackstart must already see this break (no second opening).
   */
  private countBreak(b: PreparedBreak) {
    this.songsSinceBreak = 0;
    this.airedSinceTrack = true;
    this.openingDone = true;
    this.set({ nextBreakIn: Math.max(1, b.station.talkEvery) });
    // a late break airs over the next song: a break already booked after that song would follow it too soon
    const p = this.pending;
    if (p && p.trackId === this.current?.id && (this.station?.talkEvery ?? 1) > 1) {
      p.controller.abort();
      this.pending = undefined;
    }
  }

  /**
   * A call-in near the end of a song is that song's break: the hosts already talked (and announced a requested
   * song), so the break booked after the song would only repeat them right after.
   */
  private coverBreak(b: PreparedBreak) {
    const cur = this.current;
    const s = player.state;
    if (!cur || this.anyAppMode || this.live || s.live) return;
    const left = (s.durationMs || cur.durationMs) - s.positionMs;
    if (!(left > 0 && left < CALLIN_COVERS_MS)) return;
    this.coveredTrackId = cur.id;
    if (this.pending?.trackId === cur.id) {
      this.pending.controller.abort();
      this.pending = undefined;
    }
    this.countBreak(b);
  }

  /** The listener pressed Next while the hosts talked: the journal keeps which segments (patterns: "skips the news"). */
  private noteSkippedBreak() {
    if (!this.onAirBreak || this.skipNoted === this.onAirBreak.id) return;
    this.skipNoted = this.onAirBreak.id;
    void noteBreak(this.onAirSegments, '', true, this.station?.id);
  }

  /** What a break covered, for the journal (headlines, events and emails by name). */
  private journalBreak(b: PreparedBreak) {
    if (b.plan.kind === 'headsup') {
      if (b.lines[0]?.text) void noteHeadsUp(b.lines[0].text);
      return;
    }
    const p = b.packet;
    const names = b.plan.items.flatMap((i) => {
      if (i.segment === 'calendar') return [p.calendar?.find((e) => `calendar:${e.id}` === i.key)?.title];
      if (i.segment === 'email') return [p.email?.find((m) => `email:${m.id}` === i.key)?.subject];
      if (i.segment === 'news') return [p.news?.find((h) => h.id === i.key)?.title];
      if (i.segment === 'headsUp') return [p.headsUps?.find((h) => `headsup:${h.id}` === i.key)?.fact];
      return [i.segment === 'time' ? undefined : i.segment];
    });
    const gist = names.filter(Boolean).join('; ');
    void noteBreak(b.plan.items.map((i) => i.segment), gist ? `Covered: ${gist}` : '', false, b.station.id);
  }

  private async record(b: PreparedBreak) {
    const station = b.station;
    const brk: Break = await addBreak({
      stationId: station.id,
      at: Date.now(),
      // a time-only line left out on air (its time was not ready) is not in the log either; the log keeps the words only
      lines: b.lines.filter((l) => l.text).map((l) => ({ hostId: l.hostId, text: l.text })),
      topics: planTopicKeys(b.plan),
      songBefore: b.songBefore,
      songAfter: b.songAfter,
    });
    await markInboxUsed(b.plan.items.filter((i) => i.segment === 'inbox').map((i) => i.key.slice('inbox:'.length)));
    if (b.packet.tracker?.ids.length) void markListAired(b.packet.tracker.ids, Date.now(), b.packet.tracker.asks).catch(() => undefined);
    // the quick answers it carried are told
    if (b.packet.listAnswers?.ids.length) answersTold(b.packet.listAnswers.ids);
    // told on air: never again
    const told = b.plan.items.filter((i) => i.segment === 'headsUp').map((i) => i.key.slice('headsup:'.length));
    if (told.length) {
      await markAired(told, b.plan.kind === 'headsup' ? 'breakin' : 'break', b.lines[0]?.text).catch(() => undefined);
      told.forEach((id) => this.headsUpLines.delete(id));
    }
    this.set({ lastBreak: brk });
    this.emitter.emit('break', brk);
  }
}

export type { Radio };
export const radio = new Radio();

if (typeof window !== 'undefined') {
  const w = window as unknown as { __hostcaster?: Record<string, unknown> };
  w.__hostcaster = { ...(w.__hostcaster ?? {}), radio };
  w.__hostcaster.agent = { ...((w.__hostcaster.agent as object) ?? {}), prepareBreak };
}
