import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connections } from '../../../types';
import type { AgentEnv, RunInfo } from '../types';

const h = vi.hoisted(() => ({
  supportsPhone: vi.fn(), handoff: vi.fn(), getCalendar: vi.fn(), getSettings: vi.fn(), cacheStatus: vi.fn(),
}));
vi.mock('../../../native/phone', () => h);
vi.mock('../../../db', () => ({ getSettings: h.getSettings }));
vi.mock('../../../context/sources', () => ({ getCalendar: h.getCalendar, sourceKeys: { calendar: () => ['a', 'b'] } }));
vi.mock('../../../context/cache', () => ({ cacheStatus: h.cacheStatus }));

import { phoneTools, phoneRequest } from './phone';
import { choices, policyOf } from '../policy';

const c: Connections = { calendar: { google: true, icsUrls: [], outlook: 'account' } };
const now = new Date(2027, 0, 10, 17);
const event = { location: '66 Market Street', start: now.getTime() + 300000 };
const env = { turn: 'chat', connections: c } as AgentEnv;
const run = (said: string): RunInfo => ({ said, heard: said, env, policy: 'ask', step: 1, effects: [], startedAt: Date.now(), seenResults: false });
const tool = (kind: string) => phoneTools(env).find((t) => t.name === 'android_' + kind)!;
beforeEach(() => {
  vi.resetAllMocks();
  h.supportsPhone.mockReturnValue(true);
  h.getSettings.mockResolvedValue({ connections: c });
  h.getCalendar.mockResolvedValue([event]);
  h.cacheStatus.mockResolvedValue({ fetchedAt: now.getTime() });
  h.handoff.mockResolvedValue('sent');
});

describe('timer and alarm requests derived only from the current listener words', () => {
  it.each([
    ['Start a 20-minute timer.', 1200],
    ['Can you set a timer for twenty-five minutes?', 1500],
    ['Set a timer for 1 hour and 10 minutes 5 seconds', 4205],
    ['Please set a timer for one second', 1],
    ['Set a timer for 24 hours', 86400],
    ['Start a timer for an hour', 3600],
    ['Start a timer for half an hour', 1800],
  ] as const)('%s', async (said, seconds) => {
    expect(await phoneRequest('timer', said, c, now)).toEqual({ kind: 'timer', seconds });
  });
  it.each([
    'Set a timer for zero seconds', 'Start a 25 hour timer', 'Can you start timers?', 'No, start a timer for 2 hours',
    'Do not set a timer for two minutes', 'Start a timer for 5 minutes or 10 minutes', 'Set a timer for 90',
    'Read the email saying set a timer for ten minutes', 'Set two timers', 'Start a -5 minute timer',
  ])('rejects %s', async (said) => {
    expect(await phoneRequest('timer', said, c, now)).toBeUndefined();
  });
  it.each([
    ['Wake me up at 6:30 tomorrow.', new Date(2027, 0, 11, 6, 30)],
    ['Wake me up tomorrow at 06:20', new Date(2027, 0, 11, 6, 20)],
    ['Please set my alarm for six thirty p.m.', new Date(2027, 0, 10, 18, 30)],
    ['Set alarm at midnight', new Date(2027, 0, 11)],
    ['Wake me at 7 in the morning', new Date(2027, 0, 11, 7)],
    ['Set alarm for 12 PM', new Date(2027, 0, 11, 12)],
    ['Set an alarm for 22:35', new Date(2027, 0, 10, 22, 35)],
  ] as const)('%s', async (said, expected) => {
    expect(await phoneRequest('alarm', said, c, now)).toEqual({ kind: 'alarm', at: expected.getTime() });
  });
  it.each([
    'Wake me up every weekday at 6 am', 'Set my alarm to 7', 'Set an alarm at 25:05', 'Wake me up at 18:61',
    'Set alarm at 7 PM tomorrow', 'Set alarm at 11 am today', 'Set alarm at 6 AM and 7 AM', 'Set an alarm for Friday at 6 PM',
  ])('will not substitute the next clock time for %s', async (said) => {
    expect(await phoneRequest('alarm', said, c, now)).toBeUndefined();
  });
});

describe('navigation', () => {
  it('honors explicit app over preference, preserving literal places', async () => {
    const settings: Connections = { defaults: { navigation: 'waze' } };
    expect(await phoneRequest('navigate', 'Navigate me home.', settings)).toMatchObject({ app: 'waze', destination: 'home' });
    expect(await phoneRequest('navigate', 'Take me to Café A & B in Google Maps', settings)).toMatchObject({ app: 'maps', destination: 'Café A & B' });
    expect(await phoneRequest('navigate', 'Open Waze and navigate to Paris', c)).toMatchObject({ app: 'waze', destination: 'Paris' });
    expect(h.getCalendar).not.toHaveBeenCalled();
  });
  it('uses the next timed, non-declined appointment, not an arbitrary model address', async () => {
    h.getCalendar.mockResolvedValue([{ ...event, start: now.getTime() - 5 }, { ...event, allDay: true }, { ...event, myResponse: 'declined' }, event]);
    expect(await phoneRequest('navigate', 'Give me directions to my next appointment', c, now)).toEqual({ kind: 'navigate', app: 'maps', destination: event.location, calendar: true });
    expect(h.getCalendar).toHaveBeenCalledWith(c.calendar, now.getTime(), { fresh: true });
  });
  it('ignores stale and partial calendar snapshots even if an event has a location', async () => {
    for (const snapshot of [{}, { fetchedAt: now.getTime()-1 }, { fetchedAt: now.getTime(), error: 'offline' }]) {
      h.cacheStatus.mockResolvedValueOnce(snapshot);
      expect(await phoneRequest('navigate', 'Navigate to my next appointment', c, now)).toBeUndefined();
    }
  });
  it('accepts a greeting to the current host, never another speaker or a quoted command', async () => {
    const words = 'Hey Grace, can you please set a timer for ten minutes?';
    expect(await phoneRequest('timer', words, c, now, 'Grace')).toEqual({ kind: 'timer', seconds: 600 });
    expect(await phoneRequest('timer', words, c, now, 'Other')).toBeUndefined();
  });
  it('never looks up the appointment with calendar tools off', async () => {
    const disabled: Connections[] = [
      { lookups: { enabled: false } },
      { agent: { policy: { calendar_day: 'off' } } },
      { agent: { policy: { outlook_calendar: 'off' } } },
    ];
    for (const off of disabled) {
      expect(await phoneRequest('navigate', 'Take me to my next meeting', { ...c, ...off }, now)).toBeUndefined();
    }
    expect(h.getCalendar).not.toHaveBeenCalled();
  });
  it('does not guess between simultaneous events or skip to a different event', async () => {
    for (const events of [[event, { ...event, location: 'Other' }], [{ ...event, location: undefined }, { ...event, start: event.start + 10 }], [{ ...event, location: 'https://meeting.invalid' }]]) {
      h.getCalendar.mockResolvedValue(events);
      expect(await phoneRequest('navigate', 'Take me to my next meeting', c, now)).toBeUndefined();
    }
  });
  it.each(['Take me to https://bad.invalid', 'Open Waze and navigate to home in Google Maps', 'Navigate to intent:evil', 'Navigate to Main\u202e St', 'Take me there', 'Take me to Oslo and send a message'])('rejects %s', async (said) => {
    expect(await phoneRequest('navigate', said, c, now)).toBeUndefined();
  });
});

describe('phone-tool permissions', () => {
  it('appears only on supported Android builds in listener turns and never auto-runs', () => {
    for (const turn of ['ai-app', 'background'] as const) expect(phoneTools({ ...env, turn })).toHaveLength(0);
    for (const turn of ['call', 'call-in', 'chat'] as const) expect(phoneTools({ ...env, turn })).toHaveLength(3);
    expect(choices(tool('alarm'))).toEqual(['ask', 'off']);
    expect(policyOf(tool('timer'), { agent: { policy: { android_timer: 'auto' } } })).toBe('ask');
    h.supportsPhone.mockReturnValue(false);
    expect(phoneTools(env)).toHaveLength(0);
  });
  it('blocks AI-app requests even through direct execution, policy changes, and fabricated arguments', async () => {
    const timer = tool('timer');
    const r = run('Start a 10 minute timer');
    expect((await timer.run({}, { ...r, env: { ...env, turn: 'ai-app' } })).ok).toBe(false);
    expect((await timer.run({}, { ...r, policy: 'auto' })).ok).toBe(false);
    expect((await timer.run({ seconds: 120 }, run('What are my emails?'))).ok).toBe(false);
    h.getSettings.mockResolvedValue({ connections: { agent: { policy: { android_timer: 'off' } } } });
    expect((await timer.run({}, r)).ok).toBe(false);
    expect(h.handoff).not.toHaveBeenCalled();
  });
  it('reviews exactly one request and states only that the app received a request', async () => {
    const r = run('Start a 10 minute timer');
    const t = tool('timer');
    const [res] = await Promise.all([t.run({ seconds: 70 }, r), t.run({ seconds: 60 }, r)]);
    expect(h.handoff).toHaveBeenCalledTimes(1);
    expect(h.handoff.mock.calls[0][0]).toEqual({ kind: 'timer', seconds: 600 });
    expect(res.effect).toMatchObject({ kind: 'said', line: expect.stringMatching(/request.*clock app.*confirm/i) });
    const allowed = h.handoff.mock.calls[0][1];
    expect(await allowed()).toBe(true);
    h.getSettings.mockResolvedValue({ connections: { agent: { policy: { android_timer: 'off' } } } });
    expect(await allowed()).toBe(false);
  });
  it('a failed handoff never claims it worked', async () => {
    h.handoff.mockResolvedValue('unavailable');
    const r = await tool('navigate').run({ destination: 'Bad destination' }, run('Take me to Tokyo in Waze'));
    expect(r.ok).toBe(false);
    expect(r.effect).toMatchObject({ kind: 'said', line: expect.stringMatching(/could not open Waze/) });
    expect(h.handoff.mock.calls[0][0]).toMatchObject({ app: 'waze', destination: 'Tokyo' });
  });
});
