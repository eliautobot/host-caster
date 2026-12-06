import { it, expect } from 'vitest';
import { choose, type Hearing } from './provider';
// Opt in with an existing model. Does not download models, edit its configuration or use real listener data.
const cases: { label: string; input: Hearing; expected: string }[] = [
  {
    label: 'addressed, not mentioned',
    input: { candidates: ['Rex', 'Jules'], heard: [{ name: 'Maya', text: 'Jules, did you hear what Rex said?' }] },
    expected: 'h1',
  },
  {
    label: 'continues a conversation',
    input: {
      candidates: ['Rex', 'Jules'],
      heard: [
        { name: 'Jules', text: 'I listen for the bass first.' },
        { name: 'Maya', text: 'You said bass. Do you agree with Rex about the drums, though?' },
      ],
    },
    expected: 'h1',
  },
  {
    label: 'question for the audience',
    input: { candidates: ['Rex', 'Jules'], heard: [{ name: 'Maya', text: 'Everyone listening at home, are you ready for tonight?' }] },
    expected: 'none',
  },
  {
    label: 'different lineup, continuation without a name',
    input: {
      candidates: ['Kit', 'Sol'],
      heard: [
        { name: 'Kit', text: 'I played the organ on that record.' },
        { name: 'Nia', text: 'Your part sounds gorgeous. What keyboard did you use?' },
      ],
    },
    expected: 'h0',
  },
];
it.skipIf(!process.env.HC_LOCAL_DECISION_MODEL).each(cases)(
  'local model: $label',
  async ({ input, expected, label }) => {
    const t = performance.now();
    const pick = await choose(
      {
        kind: 'chat',
        base: process.env.HC_LOCAL_DECISION_URL || 'http://127.0.0.1:11434/v1',
        model: process.env.HC_LOCAL_DECISION_MODEL!,
        skipReasoning: process.env.HC_LOCAL_DECISION_NO_THINKING === '1',
        timeoutMs: Number(process.env.HC_LOCAL_DECISION_TIMEOUT_MS || 3500),
      },
      input,
    );
    console.log(label, pick, Math.round(performance.now() - t), 'ms');
    expect(pick).toBe(expected);
  },
  20000,
);
