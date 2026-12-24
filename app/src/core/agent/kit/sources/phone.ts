// The model selects a phone tool, but supplies none of its data. Build the
// request from this listener utterance alone. The one indirect destination is
// a calendar location, reviewed in full before it can leave this device.
import { cacheStatus } from '../../../context/cache';
import { getCalendar, sourceKeys } from '../../../context/sources';
import { getSettings } from '../../../db';
import { handoff, supportsPhone, type PhoneAction, type Handoff } from '../../../native/phone';
import type { Connections } from '../../../types';
import { isListenerTurn, OK, off, type AgentEnv, type AgentTool, type RunInfo, type ToolRun } from '../types';

type Kind = PhoneAction['kind'];
const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');

function numeric(words: string): string {
  return words.toLowerCase()
    .replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](one|two|three|four|five|six|seven|eight|nine))?\b/g,
      (_, tens: string, ones?: string) => String((TENS.indexOf(tens) + 2) * 10 + (ones ? SMALL.indexOf(ones) : 0)))
    .replace(/\b[a-z]+\b/g, (w) => SMALL.includes(w) ? String(SMALL.indexOf(w)) : w);
}

function timer(words: string): PhoneAction | undefined {
  const duration = /^(?:set|start|create|run) (?:me )?(?:a |the |an )?(?:timer (?:for )?(.+)|(.+) timer)$/i.exec(words);
  if (!duration) return;
  const d = numeric((duration[1] ?? duration[2]!).replace(/^half (?:an? )?hour$/i, '30 minutes')
    .replace(/\b(?:an|a) (?=hour|minute|second)/gi, '1 '));
  const parts = /^((\d{1,5})[- ]?(?:hours?|hrs?|h))?(?: (?:and )?)?((\d{1,5})[- ]?(?:minutes?|mins?|m))?(?: (?:and )?)?((\d{1,5})[- ]?(?:seconds?|secs?|s))?$/.exec(d);
  if (!parts) return;
  const seconds = Number(parts[2] ?? 0) * 3600 + Number(parts[4] ?? 0) * 60 + Number(parts[6] ?? 0);
  if (seconds > 0 && seconds <= 86_400) return { kind: 'timer', seconds };
}

function alarm(words: string, now: Date): PhoneAction | undefined {
  const match = /^(wake me(?: up)?|(?:set|create|schedule) (?:me )?(?:an? |the |my )?alarm) (.+)$/i.exec(words);
  if (!match) return;
  const time = numeric(match[2]!.replace(/a\.m\.?/ig, 'am').replace(/p\.m\.?/ig, 'pm')
    .replace(/ in the morning$/i, ' am').replace(/ in the (?:afternoon|evening)$/i, ' pm'));
  const parts = /^(?:(?:at|for) )?(?:(today|tomorrow) (?:at )?)?(noon|midnight|(\d{1,2})(?:(?::| )(\d{2}))?(?: ?(am|pm))?)(?: (today|tomorrow))?$/.exec(time);
  if (!parts || (parts[1] && parts[6])) return;
  const day = parts[1] ?? parts[6];
  let hour = parts[2] === 'noon' ? 12 : parts[2] === 'midnight' ? 0 : Number(parts[3]);
  const minute = Number(parts[4] ?? 0);
  if (minute > 59 || hour > 23) return;
  if (parts[5]) {
    if (hour < 1 || hour > 12) return;
    hour = hour % 12 + (parts[5] === 'pm' ? 12 : 0);
  } else if (parts[3] && hour >= 1 && hour <= 12 && !parts[3].startsWith('0')) {
    // A wake-up request for tomorrow morning is read back with its exact date and time.
    if (!/^wake/i.test(match[1]!) || day !== 'tomorrow' || hour === 12) return;
  }
  const next = new Date(now);
  const passed = hour * 60 + minute <= now.getHours() * 60 + now.getMinutes();
  // AlarmClock accepts a wall time, not a future date. Do not accidentally
  // set today's alarm for someone who explicitly wanted tomorrow's.
  if ((day === 'tomorrow' && !passed) || (day === 'today' && passed)) return;
  if (passed) next.setDate(next.getDate() + 1);
  next.setHours(hour, minute, 0, 0);
  if (next.getHours() !== hour || next.getMinutes() !== minute || next.getTime() <= now.getTime()) return;
  return { kind: 'alarm', at: next.getTime() };
}

const canReadCalendar = (c: Connections) => c.lookups?.enabled !== false && c.agent?.policy?.calendar_search !== 'off' && c.agent?.policy?.calendar_day !== 'off' &&
  (!c.calendar?.outlook || c.agent?.policy?.outlook_calendar !== 'off');

async function navigation(words: string, c: Connections, now: Date): Promise<PhoneAction | undefined> {
  const request = /^(?:navigate(?: me)?|take me|drive me|route me|(?:give me |get |show me )?directions|start navigation|open (?:google maps|waze)(?: and navigate)?) (?:to )?(.+)$/i.exec(words);
  if (!request) return;
  const maps = /\bgoogle maps\b/i.test(words);
  const waze = /\bwaze\b/i.test(words);
  if (maps && waze) return;
  const app = waze ? 'waze' : maps ? 'maps' : c.defaults?.navigation ?? 'maps';
  let destination = request[1]!.replace(/ (?:in|on|using|with|via) (?:waze|google maps)$/i, '').trim();
  const calendar = /^(?:the address of )?(?:my |the )?next (?:appointment|meeting|event)$/i.test(destination);
  if (calendar) {
    if (!canReadCalendar(c)) return;
    const events = (await getCalendar(c.calendar, now.getTime(), { fresh: true }))
      .filter((e) => !e.allDay && e.start >= now.getTime() && e.myResponse !== 'declined');
    // Context normally falls back to old snapshots. A missing or stale
    // calendar could change which event is next: never route from that guess.
    const sources = await Promise.all(sourceKeys.calendar(c.calendar).map(cacheStatus));
    if (!sources.length || sources.some((s) => s.error || !s.fetchedAt || s.fetchedAt < now.getTime())) return;
    const next = events[0];
    if (!next?.location || events[1]?.start === next.start) return;
    destination = next.location.trim();
  }
  if (!destination || destination.length > 240 || /[\p{Cc}\p{Cf}]|:\/\/|www\.|\b(?:tel|intent|geo|mailto|javascript|data):|@/iu.test(destination)) return;
  if (/^(?:there|it|that|the address|to|my next\b.*|next\b.*)$/i.test(destination)) return;
  if (/\band (?:then |please )?(?:send|read|do|add|go|set|open|turn|delete|check|tell|start|navigate)\b/i.test(destination)) return;
  return { kind: 'navigate', app, destination, calendar };
}

export async function phoneRequest(kind: Kind, said: string, c: Connections, now = new Date(), host?: string): Promise<PhoneAction | undefined> {
  if (said.length > 450 || /[\p{Cc}\p{Cf}]/u.test(said)) return;
  let line = said.trim().replace(/\s+/g, ' ').replace(/[?!.]+$/, '').replace(/,? please$/i, '');
  if (host?.trim()) {
    const name = host.trim();
    const greeting = line.replace(/^(?:hi|hey|ok|okay)[, ]+/i, '');
    if (greeting.slice(0, name.length).toLowerCase() === name.toLowerCase() && /^[, ]/.test(greeting.slice(name.length))) {
      line = greeting.slice(name.length).replace(/^[, ]+/, '');
    }
  }
  const words = line
    .replace(/^(?:(?:could|can|would|will) you )?(?:please )?/i, '');
  if (/\b(?:no|not|never|don['’]?t|instead|or|then)\b|[;!?]/i.test(words)) return;
  if (kind === 'alarm') return alarm(words, now);
  if (kind === 'timer') return timer(words);
  return navigation(words, c, now);
}

const SPEC = {
  alarm: { label: 'Request an alarm', description: 'one alarm for the next occurrence of a stated local time, e.g. wake me at 6:30 AM tomorrow', clarification: 'Please give a single alarm time with AM or PM. I can only request the next occurrence.', keywords: ['alarm', 'wake'] },
  timer: { label: 'Request a timer', description: 'one countdown timer for a duration from 1 second to 24 hours', clarification: 'Please ask for one timer, from one second to 24 hours.', keywords: ['timer', 'countdown'] },
  navigate: { label: 'Open directions', description: 'directions to a named place or the next calendar appointment in Google Maps or Waze', clarification: 'Please say “navigate to” and the destination. I need one clear location.', keywords: ['directions', 'navigate', 'drive', 'waze', 'maps', 'navigation'] },
};

const attempted = new WeakSet<RunInfo['effects']>();

function reply(status: Handoff, line: string): ToolRun {
  return { ok: status === 'sent', content: { status, line }, what: 'Android: ' + status, effect: { kind: 'said', line, fact: line } };
}

async function runPhone(kind: Kind, name: string, run: RunInfo): Promise<ToolRun> {
  if (!isListenerTurn(run.env.turn) || run.policy !== 'ask' || !supportsPhone() || run.signal?.aborted) {
    return reply('blocked', 'I need your permission in the Android app for that.');
  }
  if (attempted.has(run.effects)) return { ok: true, content: { status: 'already_reviewed' }, what: 'One phone request at a time' };
  attempted.add(run.effects);
  const permitted = (c: Connections) => c.agent?.policy?.[name] !== 'off';
  try {
    const c = (await getSettings()).connections;
    if (!permitted(c)) return reply('blocked', 'That phone action is off under What your hosts can do.');
    const action = await phoneRequest(kind, run.said, c, new Date(), run.env.ctx?.host);
    if (!action) return reply('invalid', SPEC[kind].clarification + ' I did not send a request.');
    const allowed = async () => {
      const latest = (await getSettings()).connections;
      if (!permitted(latest)) return false;
      if (action.kind !== 'navigate') return true;
      if (c.defaults?.navigation !== latest.defaults?.navigation) return false;
      return !action.calendar || (canReadCalendar(latest) && JSON.stringify(c.calendar) === JSON.stringify(latest.calendar));
    };
    const status = await handoff(action, allowed, run.signal);
    const app = action.kind === 'navigate' ? (action.app === 'waze' ? 'Waze' : 'Google Maps') : 'your clock app';
    const lines: Record<Handoff, string> = {
      sent: 'I sent the request to ' + app + '. Check there to confirm.',
      cancelled: 'I left that alone. Nothing was sent.',
      busy: 'Please finish the other phone request first.',
      expired: 'The phone confirmation timed out. Nothing was sent.',
      foreground: 'Open and unlock Host-Caster on Android to review that request.',
      unavailable: 'I could not open ' + app + '. Check that it is installed and enabled.',
      blocked: 'Android did not allow that request.',
      invalid: SPEC[kind].clarification,
      unknown: 'I could not verify the handoff. Check ' + app + ' before trying again.',
    };
    return reply(status, lines[status]);
  } catch {
    return reply('blocked', 'I could not prepare that phone request.');
  }
}

export function phoneTools(env: AgentEnv): AgentTool[] {
  if (!supportsPhone() || !isListenerTurn(env.turn)) return [];
  return (Object.keys(SPEC) as Kind[]).map((kind) => {
    const spec = SPEC[kind];
    const name = 'android_' + kind;
    return {
      name, group: 'Android phone', title: spec.label, keywords: spec.keywords,
      kind: 'outside-write', level: 2, policies: ['ask', 'off'],
      description: 'Request ' + spec.description + ". Uses the listener's current words, never model-supplied values. Android asks for a tap. Never claim it was set or started.",
      parameters: { type: 'object', properties: {} },
      available: (e) => supportsPhone() && isListenerTurn(e.turn) ? OK : off('not-here', 'Use the Android app'),
      run: (_args, run) => runPhone(kind, name, run),
    };
  });
}
