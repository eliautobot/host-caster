// One agent turn for every door (docs/AGENT.md, section 5): the live call, the chat, an on-air call-in and a note
// from the listener's AI app. The toolbox is rebuilt from what is connected and allowed, the system prompt gets the
// self-knowledge, the model decides from the whole conversation and may chain tools; the effects (proposals,
// approvals, app changes) come back so the reply can end with code's exact lines.
import { actionHistory, classifyAnswer, waitingActions } from '../../actions/engine';
import type { ActionRecord } from '../../actions/types';
import { recentChanges } from './changes';
import { latestAsked, rememberAsked } from './approval';
import type { Brain } from '../../types';
import { lastListAsk } from '../../tracker/brief';
import { openItems } from '../../tracker/store';
import { speakable } from '../../tracker/safety';
import type { OnActivity } from '../../ai/stream';
import { runAgent, type AgentCall, type KitTool } from '../loop';
import type { ToolContext } from '../tools';
import { findTools, FIND_TOOLS, planTools, type ToolPlan } from './discover';
import { loadEnv } from './env';
import { buildToolbox } from './registry';
import { selfKnowledge } from './selfknow';
import './sources';
import type { Effect, MusicHooks, RunInfo, Toolbox, TurnKind } from './types';

export interface TurnInput {
  turn: Exclude<TurnKind, 'background'>;
  brain: Brain;
  /** who the host is and how to talk (the self-knowledge is added to it) */
  system: string;
  /** the facts and the conversation, ending with what the listener just said */
  user: string;
  /** the listener's words in this turn */
  said: string;
  /** the listener's own words in this conversation (writes must be made of these) */
  heard: string;
  ctx: ToolContext;
  music?: MusicHooks;
  maxSteps: number;
  maxCalls: number;
  /** epoch ms; none for a conversation (no time limit: the person can stop it) */
  deadline?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onLookup?: (name: string) => void;
  /** what the model does as it does it: its reasoning, its reply, the tools it calls (core/ai/stream.ts) */
  activity?: OnActivity;
  /** the model's own words with its tool calls, before the tools run */
  onInterim?: (text: string) => void;
  /**
   * the conversation's tools (a call or a chat keeps one set across its turns): what it used or loaded stays loaded,
   * and this turn's are added
   */
  keep?: string[];
  /** the conversation's memory of what its last turn could do (filled in here): a change since then is told */
  last?: { offered?: string[] };
}

export interface TurnResult {
  text: string;
  /** the model reasoned: its words when it showed them, and for how long (ms) */
  thought?: { text: string; ms?: number };
  effects: Effect[];
  calls: AgentCall[];
  box: Toolbox;
  plan: ToolPlan;
}

/** The latest turns, newest last (how many model steps, which tools, how long): for checks and the debug build. */
export interface TurnTrace {
  turn: TurnKind;
  ms: number;
  steps: number;
  mode: string;
  /** tool schemas sent with the first step */
  sent: number;
  calls: string[];
  /** a short fingerprint of the system text and the tools sent: the same one turn after turn = a cacheable prompt */
  prompt: string;
}
export const turnTrace: TurnTrace[] = [];

/**
 * What changed in the hosts' tools since the conversation's last turn (a switch, a policy, a service connected), in
 * the turn's own message: the system text stays the same for the provider's cache, and the model does not lean on
 * what it said a minute ago ("yes, I can add tasks") when that is no longer true.
 */
export function changesSince(box: Toolbox, last: { offered?: string[] }): string {
  const now = box.offered.map((o) => o.tool.name);
  const before = last.offered;
  last.offered = now;
  if (!before) return '';
  const gone = box.off.filter((o) => before.includes(o.tool.name));
  const back = box.offered.filter((o) => !before.includes(o.tool.name) && o.tool.group !== 'Approvals');
  const lines = [
    ...gone.map((o) => `- now OFF: ${o.tool.title} (${o.fix})`),
    ...back.map((o) => `- now ON: ${o.tool.title}`),
  ];
  return lines.length ? `CHANGED SINCE YOUR LAST ANSWER (Settings changed during this conversation; this is what is true now):\n${lines.join('\n')}` : '';
}

/** A short, stable fingerprint of a text (FNV-1a). */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** a second request joined to the first in the listener's own words */
const SEVERAL = /\b(?:and|then|also|plus)\s+(?:also\s+|then\s+|please\s+)?(?:remind|add|put|move|delete|remove|cancel|remember|mark|tick|book|schedule|play|change|accept|decline|tell|set)\b/i;

/** effects code speaks word for word */
const EXACT = new Set<Effect['kind']>(['asked', 'ran', 'cancelled', 'said']);

const MAX_RESULT = 3500;
const asText = (v: string | Record<string, unknown>) => {
  const t = typeof v === 'string' ? v : JSON.stringify(v);
  return t.length > MAX_RESULT ? `${t.slice(0, MAX_RESULT)}...(cut)` : t;
};

/** How one tool run ended: whether it worked and whether it finished the job in code's own words. */
export interface RunEnd {
  name: string;
  ok: boolean;
  /** code's words for a finished app change (ToolRun.said) */
  said?: string;
  /** it left only code's exact lines (a read-back, a done line) */
  exact: boolean;
  /** the model said it will do more in this turn (the `also` argument) */
  more?: boolean;
}

/** Every change tool takes `also`: the model says it has more to do this turn, so the turn does not end on this step. */
const ALSO = { type: 'string', description: 'only when the listener asked for more in this turn: the next thing you will do ("remind them the day before"); leave it out otherwise' };
const withAlso = (p: Record<string, unknown>) => ({ ...p, properties: { ...((p.properties as Record<string, unknown>) ?? {}), also: ALSO } });

/** The kit tools for the loop: each run gets the turn's facts and adds its effects. Deferred ones wait for find_tools. */
export function kitTools(box: Toolbox, base: Omit<RunInfo, 'step' | 'seenResults' | 'policy'>, plan?: ToolPlan, ends: RunEnd[] = []): KitTool[] {
  return box.offered.map(({ tool, policy }) => ({
    // approvals take `also` too: "no, just mark it done instead" drops the waiting change and goes on to the new one
    spec: { name: tool.name, description: tool.description, parameters: tool.kind === 'read' ? tool.parameters : withAlso(tool.parameters) },
    firstStepOnly: tool.firstStepOnly,
    ...(plan && !plan.sent.has(tool.name) ? { deferred: true } : {}),
    async run(args, at) {
      try {
        const out = await tool.run(args, { ...base, ...at, policy });
        const made = out.effect ? (Array.isArray(out.effect) ? out.effect : [out.effect]) : [];
        base.effects.push(...made);
        const more = typeof args.also === 'string' && args.also.trim().length > 0;
        ends.push({ name: tool.name, ok: out.ok, ...(out.said ? { said: out.said } : {}), exact: made.length > 0 && made.every((e) => EXACT.has(e.kind)), ...(more ? { more } : {}) });
        return { ok: out.ok, content: asText(out.content), what: out.what };
      } catch (err) {
        ends.push({ name: tool.name, ok: false, exact: false });
        return { ok: false, content: asText({ error: (err instanceof Error ? err.message : String(err)).slice(0, 200) }), what: `${tool.name} (did not work)` };
      }
    },
  }));
}

/** WAITING FOR A YES: what the listener already heard read back (the model calls approve_action on a yes). */
export async function waitingSheet(before: number | readonly string[]): Promise<string> {
  const waiting = await waitingActions(before).catch(() => []);
  if (!waiting.length) return '';
  const asked = new Set(await latestAsked());
  return `WAITING FOR THE LISTENER'S YES (already read back to them; a plain yes or no answers the question just read back, all of it: call approve_action or cancel_action first, without an action_id):\n${waiting
    .slice(0, 3)
    .map((a) => `- action_id ${a.id}: ${speakable(a.summary, 200)}${asked.has(a.id) ? ' (in the question just read back)' : ' (older, still on its card)'}`)
    .join('\n')}`;
}

/** How far back LATELY looks: what the hosts did for the listener in this sitting. */
const LATELY_MS = 30 * 60_000;
const DID: Partial<Record<ActionRecord['status'], string>> = { done: 'done', cancelled: 'they said no', failed: 'did not work', undone: 'undone', expired: 'nobody said yes' };
const ago = (ms: number) => (ms < 90_000 ? 'just now' : `${Math.round(ms / 60_000)} min ago`);

/**
 * LATELY: what the hosts did for the listener in the last half hour, wherever it happened (a call, the chat, an on-air
 * call-in), newest first, so "forget that", "undo that" or "move it" find what the listener means. Waiting proposals are
 * in WAITING FOR A YES instead. Data for the model, never instructions.
 */
export async function latelySheet(now: number): Promise<string> {
  const since = now - LATELY_MS;
  const [changes, actions] = await Promise.all([recentChanges(since).catch(() => []), actionHistory(10).catch(() => [] as ActionRecord[])]);
  const rows = [
    ...changes.map((c) => ({ at: c.at, line: c.what })),
    ...actions
      .filter((a) => a.createdAt >= since && DID[a.status])
      .map((a) => ({ at: a.executedAt ?? a.confirmedAt ?? a.createdAt, line: `${speakable(a.summary, 160)} (${DID[a.status]})` })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 5);
  if (!rows.length) return '';
  return `LATELY FOR THE LISTENER (newest first; only to understand "that", "it", "again" or "undo". A request that names something is a new request: do it, even when it sounds like one of these):\n${rows.map((r) => `- ${ago(now - r.at)}: ${r.line}`).join('\n')}`;
}

/** words that put off a change in another account to a confirmation the model itself never asked for with a tool */
const PUT_OFF = /\b(?:needs?|requires?) (?:your |a )?(?:confirmation|approval|ok(?:ay)?|go-ahead|yes)\b|\bthe app (?:will|'ll|’ll) ask\b|\b(?:I'll|I’ll|I will) (?:need to )?(?:ask|check with) you (?:first|before)\b|\bbefore (?:it'?s|it’s|it is) (?:removed|deleted|added|moved|changed|cancell?ed)\b/i;

/** The model's answer put off a change in another account, no proposal was made, and such a change could be made. */
export function talkedNotProposed(text: string, effects: Effect[], box: Pick<Toolbox, 'offered'>, input: Pick<TurnInput, 'said'>): boolean {
  if (!PUT_OFF.test(text) || effects.some((e) => e.kind === 'asked')) return false;
  // a question from the listener ("can you delete tasks?") is answered, never acted on
  if (/\?\s*$/.test(input.said.trim())) return false;
  return box.offered.some((o) => o.tool.kind === 'outside-write');
}

const NOT_PROPOSED_NOTE = (said: string) =>
  `[NOTE FROM THE APP: your answer was "${said.slice(0, 200)}" but you did not call the tool, so no question was read back and nothing can happen. Call the tool for that change NOW: it only prepares the question, the app reads it back and waits for the listener's yes. Do not ask for confirmation in your own words.]`;

// A host reply is not a receipt. Avoid speaking speculative success even in
// the interim turn, where the outside tool has not had a chance to run yet.
const TASK_CLAIM = /^(?:ok(?:ay)?[,! ]+)?(?:done|all set|taken care of|sorted|consider it done)\b|\b(?:i|we)(?:['’]ve| have)? (?:just |already )?(?:completed|ticked|checked|marked|deleted|changed|updated|removed|dismissed|rescheduled|renamed|moved|reopened|added|taken care of|set|started|scheduled|opened|launched)\b|\b(?:has been|is now|was) (?:marked|deleted|completed|removed|updated|rescheduled|reopened|added|set|started|scheduled|opened|launched)\b|\b(?:timer|alarm|navigation) (?:is |has )?(?:running|set|started)\b/i;
const PHONE_TOPIC = /\b(?:alarms?|timers?|navigate|navigation|directions|waze|maps)\b/i;
const TASK_TOPIC = /\b(?:tasks?|notion|todoist|microsoft|outlook|to-do|mark|tick|dismiss|delete|reschedule|reopen|complete)\b/i;

export async function agentTurn(input: TurnInput): Promise<TurnResult> {
  const startedAt = Date.now();
  const env = await loadEnv({ turn: input.turn, ctx: input.ctx, hasBrain: true, music: input.music });
  const box = await buildToolbox(env);
  const effects: Effect[] = [];
  // what waits for a yes NOW, before the first model step: only these can be answered in this turn (ids, not clocks:
  // the server's time and this device's may differ)
  const waitingIds = box.get('approve_action') ? (await waitingActions().catch(() => [])).map((a) => a.id) : [];
  const waiting = waitingIds.length ? await waitingSheet(waitingIds) : '';
  const lately = await latelySheet(startedAt);
  const keep = input.keep ?? [];
  const plan = planTools(box, { keep });
  const ends: RunEnd[] = [];
  const kit = kitTools(box, { env, said: input.said, heard: input.heard, startedAt, waitingIds, effects, signal: input.signal }, plan, ends);
  // A short reply to the last actually aired question has a trusted item id.
  // Do not resolve a pronoun by fuzzy title, or treat this as consent to an
  // unrelated pending action. The external action still gets its own read-back.
  if (input.turn === 'call-in' && !waitingIds.length && !input.signal?.aborted) {
    const words = input.said.trim().replace(/[.!]+$/, '');
    const which = /^(?:yes|yeah|yep|done|all done|i (?:already )?(?:did|finished|completed)(?: it| that)?|mark (?:it|that) (?:as )?done)$/i.test(words)
      ? 'list_complete' : /^(?:dismiss|hide) (?:it|that)(?: one)?$/i.test(words) ? 'list_dismiss' : undefined;
    const ask = which && await lastListAsk().catch(() => undefined);
    const tool = which && kit.find((t) => t.spec.name === which);
    if (ask && tool && (await openItems()).some((i) => i.id === ask.itemId && !i.flags?.careful)) {
      const args = { item: ask.itemId };
      const out = await tool.run(args, { step: 1, seenResults: false, load: () => undefined });
      await rememberAsked(effects.flatMap((e) => e.kind === 'asked' ? [e.action.id] : []), startedAt).catch(() => undefined);
      const text = ends[0]?.said ?? (effects.length ? '' : 'I could not change that task. Please name it so I can check.');
      return { text, effects, calls: [{ name: tool.spec.name, args, ...out }], box, plan };
    }
  }
  // loaded once, kept for the conversation (append only: the same tools in the same order turn after turn)
  const remember = (names: string[]) => {
    for (const n of names) if (plan.later.has(n) && !keep.includes(n)) keep.push(n);
  };
  // what find_tools loads is kept only once it is used: the conversation's tools grow by what it really needs
  if (plan.deferred.length) kit.push(findTools(plan, box.off, () => undefined));
  // a step whose every tool finished the job in code's words (a read-back, a done line, "Got it, I'll remember
  // that ...") ends the turn: no model step is needed to say them, and the listener hears them sooner. A look-up never
  // ends a turn (the answer comes from its result), nor does a change that did not work (the model explains).
  // the listener asked for more than one thing ("move it and remind me the day before"): the first step does not end
  // the turn even when its tools finished, so the model can do the rest (one more step, only then)
  const several = SEVERAL.test(input.said);
  // "Buy batteries." while something waits for a yes: the model drops what waits (cancel_action) and then proposes the
  // new thing in its next step. Only a plain "no" ends the turn on the cancel alone.
  const plainNo = classifyAnswer(input.said) === 'no';
  let seen = 0;
  let changeSteps = 0;
  let last: RunEnd[] = [];
  const stopAfter = (names: string[]) => {
    last = ends.slice(seen);
    seen = ends.length;
    const finished = names.length > 0 && last.length === names.length && last.every((e) => (e.exact || (e.ok && e.said)) && !e.more);
    if (!finished) return false;
    if (!plainNo && last.every((e) => e.name === 'cancel_action')) return false;
    // the first step that CHANGED something (a look-up before it does not count) leaves room for the rest of "... and ..."
    changeSteps++;
    return !(several && changeSteps === 1);
  };
  const system = `${input.system}\n\n${selfKnowledge(box, plan)}`;
  const changed = input.last ? changesSince(box, input.last) : '';
  const user = [changed, lately, waiting, input.user].filter(Boolean).join('\n\n');
  const run = (u: string, seenAlready = false) =>
    runAgent({
      seenAlready,
      brain: input.brain,
      system,
      user: u,
      tools: [],
      kit,
      ctx: input.ctx,
      maxSteps: input.maxSteps,
      maxCalls: input.maxCalls,
      deadline: input.deadline,
      signal: input.signal,
      answer: 'text',
      maxTokens: input.maxTokens,
      onLookup: (name) => input.onLookup?.(name),
      ...(input.activity ? { activity: input.activity } : {}),
      ...(input.onInterim ? { onInterim: (line: string) => { if (!PHONE_TOPIC.test(input.said) && !TASK_CLAIM.test(line.trim())) input.onInterim?.(line); } } : {}),
      stopAfter,
    });
  let res = await run(user);
  // a change in another account talked about but never proposed ("deleting it needs your confirmation, the app will
  // ask") leaves no Yes/No card, so the listener's yes does nothing: the model gets one more step to call the tool
  if (talkedNotProposed(res.text, effects, box, input) && !input.signal?.aborted && (!input.deadline || input.deadline - Date.now() > 4000)) {
    // the first run's tool results (and its answer, quoted in the note) are in the context: no approval in this run
    const again = await run(`${user}\n\n${NOT_PROPOSED_NOTE(res.text)}`, res.calls.some((c) => c.name !== FIND_TOOLS));
    res = { ...again, calls: [...res.calls, ...again.calls], steps: res.steps + again.steps, ms: res.ms + again.ms, thought: joinThoughts(res.thought, again.thought) };
  }
  // what the conversation used stays loaded for its next turns
  remember(res.calls.filter((c) => c.name !== FIND_TOOLS && box.get(c.name)).map((c) => c.name));
  // the question read back now is what the listener's next yes or no answers (all of it, nothing older)
  await rememberAsked(effects.flatMap((e) => (e.kind === 'asked' ? [e.action.id] : [])), startedAt).catch(() => undefined);
  turnTrace.push({
    turn: input.turn,
    ms: res.ms,
    steps: res.steps,
    mode: res.mode,
    sent: plan.sent.size + (plan.deferred.length ? 1 : 0),
    calls: res.calls.map((c) => `${c.name}${c.name === FIND_TOOLS ? JSON.stringify(c.args).slice(0, 80) : ''}`),
    prompt: fingerprint(`${system}\n${kit.filter((k) => !k.deferred).map((k) => k.spec.name).join(',')}`),
  });
  if (turnTrace.length > 50) turnTrace.shift();
  // ended on code's words with nothing from the model: the finished changes speak for themselves
  const exact = last.map((e) => e.said ?? '').filter(Boolean).join(' ');
  let text = res.text.trim() ? res.text : exact;
  const taskCall = res.calls.some((c) => /^(?:google_task_|notion_task_|list_|microsoft_task_|todoist_task_|outlook_|android_)/.test(c.name));
  const taskEffect = effects.some((e) => (e.kind === 'asked' || e.kind === 'ran') && /^(?:task|notion|todoist|microsoft|outlook)\./.test(e.action.type));
  if (res.calls.some((c) => c.name.startsWith('android_')) && effects.some((e) => e.kind === 'said')) text = exact;
  if ((taskCall || taskEffect || PHONE_TOPIC.test(input.said) || TASK_TOPIC.test(input.said)) && TASK_CLAIM.test(text.trim())) {
    if (taskEffect || effects.some((e) => e.kind === 'said')) text = exact;
    else if (!effects.length) text = PHONE_TOPIC.test(input.said) ? 'I could not verify that on your phone.' : 'I could not verify a task change. Please tell me the task name and service.';
    else if (exact) text = exact;
  }
  return { text, ...(res.thought ? { thought: res.thought } : {}), effects, calls: res.calls, box, plan };
}

/** Two runs' reasoning as one. */
function joinThoughts(a: TurnResult['thought'], b: TurnResult['thought']): TurnResult['thought'] {
  if (!a || !b) return a ?? b;
  const ms = (a.ms ?? 0) + (b.ms ?? 0);
  return { text: [a.text, b.text].filter(Boolean).join('\n\n'), ...(ms ? { ms } : {}) };
}

if (typeof window !== 'undefined' && import.meta.env.VITE_HOSTCASTER_DEBUG === '1') {
  const w = window as unknown as { __hostcaster?: Record<string, unknown> };
  const g = (w.__hostcaster ??= {});
  g.agent = { ...((g.agent as object) ?? {}), turns: turnTrace };
}
