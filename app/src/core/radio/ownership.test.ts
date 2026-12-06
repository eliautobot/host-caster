import { beforeEach, expect, it, vi } from 'vitest';
import { hosts, packet, station, NOW } from './fixtures';
import { planBreak } from './planner';
import { writeBreak } from './writer';
import { generate } from '../ai/generate';
import { choose, selected } from '../decisions/provider';
import { perspective, reaction } from './conversation';
import { directRecipient } from './recipient';
import { parseTurn } from './script';
import type { Brain, BreakLine } from '../types';
vi.mock('../ai/generate', () => ({ generate: vi.fn() }));
vi.mock('../decisions/provider', () => ({ choose: vi.fn(), selected: vi.fn(async () => ({ kind: 'included' })) }));
const brain: Brain = { id: 'shared', kind: 'openai', model: 'test', name: 'Shared', transport: 'device', createdAt: 0, updatedAt: 0 };
const [maya, jules, rex] = hosts(3).map((h) => ({ ...h, brainId: brain.id })) as [
  ReturnType<typeof hosts>[number],
  ReturnType<typeof hosts>[number],
  ReturnType<typeof hosts>[number],
];
const cast = [maya, rex, jules],
  p = packet(),
  st = station(),
  plan = { ...planBreak(st, p, [], { now: NOW }), kind: 'regular' as const, rundown: false, items: [], intro: false, lines: 3 };
const args = { station: st, hosts: cast, brains: new Map([[brain.id, brain]]), plan, packet: p };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(generate).mockReset();
  vi.mocked(choose).mockReset();
});
it('one shared model, separate host chats, direct before mentioned; follows the actual answer instead of lineup', async () => {
  vi.mocked(generate)
    .mockResolvedValueOnce('Jules, Rex hears drums. Do you agree? [show:ask]')
    .mockResolvedValueOnce('I hear bass. Rex, what about you? [show:ask]')
    .mockResolvedValueOnce('The drums, especially the snare.');
  const res = await writeBreak(args);
  expect(res.lines.map((l) => l.hostId)).toEqual([maya.id, jules.id, rex.id]);
  expect(res.lines.map((l) => l.addressedTo)).toEqual([jules.id, rex.id, undefined]);
  expect(choose).toHaveBeenCalledTimes(0);
  const j = vi.mocked(generate).mock.calls[1]![1];
  expect(j.system).toContain('You are Jules');
  expect(j.messages.some((m) => m.role === 'user' && m.content.includes('Heard Maya: Jules, Rex hears drums'))).toBe(true);
});
it('uses one decision for an implicit question, not another host generation on NO REPLY', async () => {
  vi.mocked(generate).mockResolvedValueOnce('What do you make of that?').mockResolvedValueOnce('The kick sounds dry.');
  vi.mocked(choose).mockResolvedValueOnce('h1').mockResolvedValueOnce('none');
  const res = await writeBreak(args);
  expect(res.lines.map((l) => l.hostId)).toEqual([maya.id, jules.id]);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(vi.mocked(choose).mock.calls[0]![1].candidates).toEqual(['Rex', 'Jules']);
});
it('safe failure defers an open group question; private listener material does not go to the decision service', async () => {
  vi.mocked(choose).mockRejectedValueOnce(Error('timeout'));
  const last: BreakLine = { hostId: maya.id, text: 'What about you?', showCue: 'ask' };
  expect(await reaction(cast, p, [last])).toBe('defer');
  expect(await reaction(cast, p, [{ ...last, items: ['private'] }])).toBeUndefined();
  expect(choose).toHaveBeenCalledTimes(1);
});
it('distinct station-host perspectives: own lines are assistant history, overheard lines are not; unknown audience excluded', () => {
  const ctx = packet({
    showBrief: {
      history: [
        { speaker: jules.id, name: 'Jules', text: 'My bass pick.', audience: [maya.id, jules.id] },
        { speaker: rex.id, name: 'Rex', text: 'Private to an earlier lineup.', audience: [rex.id] },
      ],
    },
  });
  expect(perspective(jules, cast, ctx, []).at(-1)).toEqual({ role: 'assistant', content: 'My bass pick.' });
  expect(perspective(maya, cast, ctx, [])).toEqual([{ role: 'user', content: 'Heard Jules: My bass pick.' }]);
  expect(directRecipient('I wonder if Rex knows?', cast)).toBeUndefined();
  expect(() => parseTurn('Rex: My vote is drums.', jules, cast)).toThrow();
});
it('a previous question gives its owner the first line even when the lead opens ordinary breaks', async () => {
  const q = {
    id: 'old',
    show: 'old',
    at: NOW,
    day: 'today',
    speaker: maya.id,
    name: maya.name,
    to: jules.id,
    kind: 'question' as const,
    text: 'Bass or drums?',
    quote: 'Bass or drums?',
  };
  vi.mocked(generate).mockResolvedValueOnce('Bass. [show:reply]');
  const res = await writeBreak({ ...args, plan: { ...plan, lines: 1 }, packet: packet({ showBrief: { question: q } }) });
  expect(res.lines[0]).toMatchObject({ hostId: jules.id, answersThread: 'old', showCue: 'reply' });
  expect(selected).not.toHaveBeenCalled();
});
