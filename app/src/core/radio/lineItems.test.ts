import { describe, expect, it, vi } from 'vitest';
import type { Brain } from '../types';
import { writeBuiltinBreak } from './builtin';
import { hosts, NOW, packet, station } from './fixtures';
import { mentionedIn, tagLines, takeTags, taggedListLines } from './lineItems';
import { planBreak } from './planner';
import { buildScriptPrompt, buildTurnPrompt } from './prompt';
import { parseScript } from './script';

const answers: string[] = [];
vi.mock('../ai/generate', () => ({ generate: vi.fn(async () => answers.shift() ?? '') }));
const { writeBreak } = await import('./writer');

const [maya, jules] = hosts(2) as [ReturnType<typeof hosts>[number], ReturnType<typeof hosts>[number]];
const list = {
  lines: ['- DUE SOON: Pay the electric bill, due today (in their Google Tasks).', '- FOLLOW UP: "Send the quotes to Dana" was due yesterday (they told you). Ask briefly if they got it done.'],
  ids: ['bill1', 'dana2'],
  spoken: ['On your list: Pay the electric bill, due today.', 'Did you get to this one? Send the quotes to Dana. It was due yesterday.'],
  asks: ['dana2'],
  about: ['Pay the electric bill', 'Send the quotes to Dana Dana Reyes'],
};

describe('line tags (which line brings up which Your list item)', () => {
  it('takes the tags out of what is said and keeps known items only', () => {
    expect(takeTags('Your electric bill is due today. [L1]', list.ids)).toEqual({ text: 'Your electric bill is due today.', items: ['bill1'] });
    expect(takeTags('Both of these (L1, L2) matter.', list.ids)).toEqual({ text: 'Both of these matter.', items: ['bill1', 'dana2'] });
    expect(takeTags('Something else [L7].', list.ids)).toEqual({ text: 'Something else.', items: [] });
    expect(takeTags('Nothing to see here.', list.ids)).toEqual({ text: 'Nothing to see here.', items: [] });
    expect(takeTags('Interstate [L A] traffic and the L1 bus.', list.ids).items).toEqual([]);
  });

  it('a parsed script carries the tags as items, never as words', () => {
    const raw = JSON.stringify({ lines: [
      { host: 'Maya', text: 'Quick one: your electric bill is due today. [L1]' },
      { host: 'Jules', text: 'And Dana, did those quotes go out? [L2]' },
      { host: 'Jules', text: 'Here is Dreams.', items: ['L1'] },
    ] });
    const out = parseScript(raw, [maya, jules], 10, list.ids);
    expect(out.map((l) => l.text)).toEqual(['Quick one: your electric bill is due today.', 'And Dana, did those quotes go out? Here is Dreams.']);
    expect(out.map((l) => l.items)).toEqual([['bill1'], ['dana2', 'bill1']]);
    expect(out.some((l) => /\[|L\d/.test(l.text))).toBe(false);
    // no list: tags are still never spoken
    expect(parseScript(raw, [maya, jules])[0]).toEqual({ hostId: maya.id, text: 'Quick one: your electric bill is due today.' });
  });

  it('falls back to the item words when the writer tagged nothing; a line about nothing gets nothing', () => {
    const lines = [
      { hostId: maya.id, text: 'Good evening, night owls!' },
      { hostId: jules.id, text: "Don't forget, the electric bill is due today." },
      { hostId: maya.id, text: 'And did the quotes for Dana go out yet?' },
      { hostId: jules.id, text: 'Here is Dreams by Fleetwood Mac.' },
    ];
    const out = tagLines(lines, list);
    expect(out.map((l) => l.items)).toEqual([undefined, ['bill1'], ['dana2'], undefined]);
    expect(out[2]!.asks).toEqual(['dana2']);
    expect(out[1]!.asks).toBeUndefined();
  });

  it('keeps the writer tags over the fallback, drops unknown ids, and strips items with no list', () => {
    const lines = [
      { hostId: maya.id, text: 'The electric bill is due today.', items: ['dana2'] },
      { hostId: jules.id, text: 'Pay that electric bill!', items: ['nope'] },
    ];
    const out = tagLines(lines, list);
    // dana2 was tagged by the writer (kept there); bill1 was not: its words find both lines
    expect(out.map((l) => l.items)).toEqual([['dana2', 'bill1'], ['bill1']]);
    expect(tagLines(lines, undefined)).toEqual(lines.map(({ hostId, text }) => ({ hostId, text })));
  });

  it('needs two words of an item (or its one telling word); generic words alone never match', () => {
    expect(mentionedIn('Check your email today', ['Reply to the email from Sam about the trip'])).toEqual([]);
    expect(mentionedIn('Sam wrote about the trip', ['Reply to the email from Sam about the trip'])).toEqual([0]);
    expect(mentionedIn('Remember the dentist', ['Dentist'])).toEqual([0]);
    expect(mentionedIn('Sam says hi', ['Reply to the email from Sam about the trip'])).toEqual([]);
    expect(mentionedIn('Sam says hi', ['Reply to the email from Sam about the trip'], true)).toEqual([0]);
  });

  it('an ask with no question mark on its line is an ask on all its lines', () => {
    const out = tagLines([{ hostId: maya.id, text: 'Let me know if the quotes to Dana went out.' }], list);
    expect(out[0]!.asks).toEqual(['dana2']);
  });

  it('the scripted fallback tags its own Your list lines', () => {
    const p = packet({ tracker: list });
    const plan = planBreak(station(), p, [], { now: NOW, rand: () => 0 });
    const out = tagLines(writeBuiltinBreak(station(), [maya, jules], plan, p, { rand: () => 0.3 }), list);
    const bill = out.find((l) => l.text.includes('electric bill'));
    const dana = out.find((l) => l.text.includes('quotes to Dana'));
    expect(bill?.items).toContain('bill1');
    expect(dana?.items).toContain('dana2');
    expect(dana?.asks).toEqual(['dana2']);
  });

  it('the prompts tell the writer the tags', () => {
    expect(taggedListLines(list)[0]).toBe('- [L1] DUE SOON: Pay the electric bill, due today (in their Google Tasks).');
    const p = packet({ tracker: list });
    const plan = planBreak(station(), p, [], { now: NOW, rand: () => 0 });
    const script = buildScriptPrompt(station(), [maya, jules], plan, p);
    expect(script.user).toContain('- [L2] FOLLOW UP:');
    expect(script.system).toMatch(/put its tag at the very end of the line/);
    const turn = buildTurnPrompt(station(), [maya, jules], maya, plan, p, [], 0);
    expect(turn.user).toContain('[L1]');
    expect(buildScriptPrompt(station(), [maya, jules], plan, packet()).system).not.toMatch(/\[L1\]/);
  });

  it('a whole break from an AI brain: tagged, and turn by turn too', async () => {
    const brain: Brain = { id: 'b1', name: 'Local', kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', transport: 'device', createdAt: 0, updatedAt: 0 };
    const p = packet({ tracker: list });
    const plan = planBreak(station(), p, [], { now: NOW, rand: () => 0 });
    const hs = hosts(2).map((h) => ({ ...h, brainId: brain.id }));
    answers.push('{"lines":[{"host":"Maya","text":"Your electric bill is due today. [L1]"},{"host":"Jules","text":"Here is Dreams by Fleetwood Mac."}]}');
    const one = await writeBreak({ station: station(), hosts: [hs[0]!], brains: new Map([[brain.id, brain]]), plan, packet: p });
    expect(one.lines[0]).toMatchObject({ text: 'Your electric bill is due today.', items: ['bill1'] });
    const other: Brain = { ...brain, id: 'b2' };
    const mixed = [{ ...hs[0]!, brainId: brain.id }, { ...hs[1]!, brainId: other.id }];
    answers.push('Did the quotes for Dana go out? [L2]', 'Here is Dreams by Fleetwood Mac.', 'Okay.', 'Sure.', 'Right.', 'Yes.');
    const turns = await writeBreak({ station: station(), hosts: mixed, brains: new Map([[brain.id, brain], [other.id, other]]), plan, packet: p });
    expect(turns.mode).toBe('turns');
    expect(turns.lines[0]).toMatchObject({ text: 'Did the quotes for Dana go out?', items: ['dana2'] });
  });
});
