// Thinking stays on (src/ai/thinking.js): nothing asks a model not to think; a model that may think gets room for its
// thoughts on top of the reply's length.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { REASONING_ALLOWANCE, isOpenAIReasoningModel, mayThink, nameThinks, noteThinker, resetThinkingMemory, tokenBudget } from '../src/ai/thinking.js';

const cloud = (model) => ({ kind: 'openai', preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model });

describe('thinking on the server', () => {
  beforeEach(() => resetThinkingMemory());

  it('names that think, and ones that do not', () => {
    for (const m of ['qwen/qwen3-235b-a22b', 'deepseek/deepseek-r1', 'google/gemma-4-26b', 'openai/gpt-oss-120b', 'openai/gpt-5-mini', 'o4-mini', 'qwq-32b', 'some-thinking-model', 'magistral-medium'])
      assert.equal(nameThinks(m), true, m);
    for (const m of ['meta-llama/llama-4-maverick', 'mixtral-8x7b', 'gpt-4o-mini', 'openai/gpt-5-chat', 'anthropic/claude-haiku-5.5'])
      assert.equal(nameThinks(m), false, m);
    assert.equal(isOpenAIReasoningModel('openai/gpt-6-luna'), true);
  });

  it('a local server, a thinking name, or a model seen thinking gets the allowance; others the reply length', () => {
    const local = { kind: 'openai', preset: 'lmstudio', baseUrl: 'http://localhost:1234/v1', model: 'plain-8b' };
    assert.equal(mayThink(local), true);
    assert.equal(mayThink(cloud('qwen/qwen3-32b')), true);
    const llama = cloud('meta-llama/llama-4-maverick');
    assert.equal(mayThink(llama), false);
    assert.equal(tokenBudget(100, mayThink(llama)), 100);
    noteThinker(llama);
    assert.equal(mayThink(llama), true);
    assert.equal(tokenBudget(100, mayThink(llama)), 100 + REASONING_ALLOWANCE);
  });
});
