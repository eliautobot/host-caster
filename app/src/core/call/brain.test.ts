import { describe, expect, it } from 'vitest';
import type { Host } from '../types';
import { actionsSheet, callFacts, callSystem, replyLines, transcript } from './brain';

const host = (id: string, name: string) => ({ id, name, topics: [], catchphrases: [], avoid: [], energy: 3, humor: 3, verbosity: 2 }) as unknown as Host;
const maya = host('maya', 'Maya');
const jules = host('jules', 'Jules');

describe('the calendar in the facts', () => {
  const now = new Date(2026, 11, 26, 10).getTime(); // a Saturday morning
  const facts = (p: Record<string, unknown>) => callFacts({ recentBreaks: [], upcomingSongs: [], ...p } as never, [], now).filter((f) => f.startsWith('CALENDAR'));
  const event = { id: 'e', title: 'Gym', start: now + 3 * 3600_000, end: now + 4 * 3600_000, allDay: false, source: 'google' };

  it('nothing on it is said for the time that was read only, and later days need a look-up', () => {
    const [soon, later] = facts({ calendarChecked: true });
    expect(soon).toMatch(/^CALENDAR, .* \(complete\): nothing on it\.$/);
    expect(later).toMatch(/^CALENDAR, LATER DAYS: not in these facts\..*call calendar_day first/);
    expect(facts({ calendarChecked: true, calendar: [event] })).toEqual([expect.stringMatching(/\(complete\):\n- Gym/), later]);
  });

  it('one that could not be read is never called empty, and without a calendar there is no line about it', () => {
    const [soon] = facts({ calendarChecked: true, calendarPartial: true });
    expect(soon).toMatch(/could not be read completely/);
    expect(soon).not.toMatch(/nothing on it/);
    expect(facts({})).toEqual([]);
  });
});

describe("the hosts' side of a call", () => {
  it('reply lines: the lead by default, a "Name:" line for the co-host, labels and stage directions dropped', () => {
    expect(replyLines('Maya: Sure thing, Sam!\nJules: And I approve. *laughs*', maya, [maya, jules])).toEqual([
      { hostId: 'maya', text: 'Sure thing, Sam!' },
      { hostId: 'jules', text: 'And I approve.' },
    ]);
    expect(replyLines('Tomorrow you have the dentist at 3.\nThat is it.', maya, [maya, jules])).toEqual([{ hostId: 'maya', text: 'Tomorrow you have the dentist at 3. That is it.' }]);
    expect(replyLines('', maya, [maya])).toEqual([]);
  });

  it('the real status of what the hosts offered to do: never "done" unless it is', () => {
    const sheet = actionsSheet([
      { summary: 'Add "Lunch with Sam" to your Google Calendar on Saturday', status: 'cancelled' },
      { summary: 'Add "Dentist" to your Google Calendar on Friday', status: 'done' },
      { summary: 'Add "Gym" to your Google Calendar on Monday', status: 'proposed' },
    ]);
    expect(sheet).toMatch(/Lunch with Sam.*NOT done \(the listener said no\)/);
    expect(sheet).toMatch(/Dentist.*: done/);
    expect(sheet).toMatch(/Gym.*NOT done/);
    expect(actionsSheet([])).toBe('');
    expect(callSystem('text', { name: 'Test FM' } as never, maya, 'Sam')).toMatch(/Never say something was added, booked/);
  });

  it('the conversation so far, newest last, with names', () => {
    const t = transcript(
      [
        { id: 1, who: 'host', hostId: 'maya', text: 'Hey Sam!', at: 1 },
        { id: 2, who: 'you', text: 'hi', at: 2 },
      ],
      new Map([['maya', 'Maya']]),
      'Sam',
    );
    expect(t).toBe('Maya: Hey Sam!\nSam: hi');
  });

  it('voice and chat prompts: short spoken turns vs short texts, the call never ended by the host', () => {
    const v = callSystem('voice', { name: 'Test FM' } as never, maya, 'Sam', jules);
    expect(v).toMatch(/live on the phone/);
    expect(v).toMatch(/Never say goodbye or end the call yourself/);
    expect(v).toMatch(/co-host Jules/);
    expect(callSystem('text', { name: 'Test FM' } as never, maya, 'Sam')).toMatch(/no em dashes/);
  });
});
