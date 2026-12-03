// The hosts and the quick answers: the next break's facts carry what the listener tapped, the writer is told never to
// ask again, the scripted fallback says thanks, and an answered item is not brought up again (until it is undone).
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db/db';
import { listBrief } from '../tracker/brief';
import { lineEnded, lineStarted, resetQuick } from '../tracker/quick';
import { answerFacts, answerQuick, answersTold, resetAnswers, undoQuick } from '../tracker/quickAnswer';
import { addItem } from '../tracker/store';
import { writeBuiltinBreak } from './builtin';
import { hosts, NOW, packet, station } from './fixtures';
import { planBreak } from './planner';
import { buildScriptPrompt } from './prompt';

const you = { type: 'you' as const, label: 'You said it on a call-in' };

beforeEach(async () => {
  resetQuick();
  resetAnswers();
  await db.tracker.clear();
  await db.kv.clear();
});

async function answered(what: string, a: Parameters<typeof answerQuick>[1], due?: string) {
  const { item } = await addItem({ what, kind: 'bill', source: you, ...(due ? { due, dueAllDay: true } : {}) });
  await lineStarted({ items: [item.id] });
  lineEnded({ items: [item.id] });
  expect(await answerQuick(item.id, a)).toBe(true);
  return item;
}

describe('quick answers in the next break', () => {
  it('the facts carry the answers, the rule says never ask again; the scripted fallback says thanks', async () => {
    await answered('Pay the electric bill', 'done');
    await answered('Renew the car insurance', 'snooze');
    const facts = answerFacts();
    expect(facts.lines).toEqual([
      '- "Pay the electric bill": they tapped Done. It is ticked off.',
      '- "Renew the car insurance": they tapped Snooze: leave it until tomorrow.',
    ]);
    const p = packet({ listAnswers: facts });
    const plan = planBreak(station(), p, [], { now: NOW, rand: () => 0 });
    const prompt = buildScriptPrompt(station(), hosts(2), plan, p);
    expect(prompt.user).toContain('QUICK ANSWERS (the listener tapped these on the screen since the last break');
    expect(prompt.user).toContain('"Pay the electric bill": they tapped Done.');
    expect(prompt.system).toMatch(/QUICK ANSWERS are settled: never ask about them again/);
    expect(buildScriptPrompt(station(), hosts(2), plan, packet()).system).not.toMatch(/QUICK ANSWERS/);
    const lines = writeBuiltinBreak(station(), hosts(2), plan, p, { rand: () => 0.3 });
    expect(lines.map((l) => l.text).join(' ')).toContain('Thanks for letting me know: Pay the electric bill is ticked off.');
    expect(lines.map((l) => l.text).join(' ')).not.toContain('car insurance');
    // told once: the break that carried them aired
    answersTold(facts.ids);
    expect(answerFacts().lines).toEqual([]);
  });

  it('an answered item is not brought up again; undone, it can be', async () => {
    const today = new Date();
    const due = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const item = await answered('Pay the water bill', 'dismiss', due);
    expect(await listBrief({ now: Date.now() })).toBeUndefined();
    await undoQuick();
    expect((await listBrief({ now: Date.now() }))?.ids).toEqual([item.id]);
    expect(answerFacts().lines).toEqual([]);
  });
});
