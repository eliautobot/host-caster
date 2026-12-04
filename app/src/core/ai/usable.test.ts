// brainUsable: why a brain cannot answer for this person right now (signed out, not on the plan, used up).
import { afterEach, describe, expect, it } from 'vitest';
import { api, setLastPlan, type BillingStatus } from '../api';
import { backupChoices, brainUsable } from './usable';

const hc = { id: 'hc', name: 'Host-Caster AI', kind: 'hostcaster' };
const gpt = { id: 'gpt', name: 'ChatGPT', kind: 'chatgpt' };
const plan = (extra: Partial<BillingStatus> = {}): BillingStatus =>
  ({ enabled: true, freePlan: false, plan: 'brain', status: 'active', includes: { brain: true, voices: false }, cancelAtPeriodEnd: false, plans: [], meters: {}, ...extra }) as BillingStatus;
const signIn = (id = 'u1') => {
  api.session = { kind: 'web', user: { id, name: 'Sam', email: 's@example.com' } } as typeof api.session;
  api.available = true;
  api.config = { edition: 'online' } as typeof api.config;
};

afterEach(() => {
  api.session = undefined;
  api.available = false;
  api.config = undefined;
  setLastPlan(undefined);
});

describe('brainUsable', () => {
  it('a model with an address, the scripted lines: always', () => {
    expect(brainUsable({ id: 'g', name: 'Groq', kind: 'openai' })).toBeUndefined();
    expect(brainUsable({ id: 'builtin', name: 'Scripted', kind: 'builtin' })).toBeUndefined();
    expect(brainUsable({ id: 'c', name: 'Notes app', kind: 'connector' })).toMatch(/does not answer/);
  });

  it('Host-Caster AI: signed in, on the plan, not used up, not paused', () => {
    expect(brainUsable(hc)).toBe('Host-Caster AI needs you signed in to Host-Caster');
    signIn();
    // the plan not read yet: the server decides
    expect(brainUsable(hc)).toBeUndefined();
    setLastPlan(plan({ includes: { brain: false, voices: true } }));
    expect(brainUsable(hc)).toBe('Host-Caster AI is not on your plan');
    setLastPlan(plan());
    expect(brainUsable(hc)).toBeUndefined();
    setLastPlan(plan({ meters: { brain: { usedUsd: 5, budgetUsd: 5, percent: 100, state: 'reached' } as never } }));
    expect(brainUsable(hc)).toBe('Host-Caster AI is used up for this month');
    setLastPlan(plan({ paused: true }));
    expect(brainUsable(hc)).toMatch(/short break/);
    api.available = false;
    expect(brainUsable(hc)).toMatch(/not reachable/);
  });

  it("another account's plan does not count; a self-hosted server has no Host-Caster AI", () => {
    signIn('u1');
    setLastPlan(plan());
    signIn('u2');
    expect(brainUsable(hc)).toBeUndefined();
    setLastPlan(plan({ includes: { brain: false, voices: true } }));
    expect(brainUsable(hc)).toBe('Host-Caster AI is not on your plan');
    api.config = { edition: 'selfhosted' } as typeof api.config;
    expect(brainUsable(hc)).toMatch(/only on the Host-Caster online service/);
  });

  it('the ChatGPT plan needs the Host-Caster server sign-in (outside the desktop app)', () => {
    expect(brainUsable(gpt)).toMatch(/signed in to your Host-Caster server/);
    signIn();
    expect(brainUsable(gpt)).toBeUndefined();
  });
});

describe('backupChoices ("When <device> can\'t be reached")', () => {
  it('a brain that cannot stand in is disabled with its reason; the one already picked stays selectable', () => {
    signIn();
    setLastPlan(plan({ includes: { brain: false, voices: true } }));
    const groq = { id: 'groq', name: 'Groq', kind: 'openai' };
    expect(backupChoices([groq, hc], undefined)).toEqual({
      options: [
        { value: 'groq', label: 'Use Groq' },
        { value: 'hc', label: 'Use Host-Caster AI (Host-Caster AI is not on your plan)', disabled: true },
      ],
      pickedWhy: undefined,
    });
    const picked = backupChoices([groq, hc], 'hc');
    expect(picked.options[1]!.disabled).toBeUndefined();
    expect(picked.pickedWhy).toBe('Host-Caster AI is not on your plan');
  });
});
