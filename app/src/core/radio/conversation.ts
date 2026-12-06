// There is no shared assistant session: project the public transcript from the selected host's point of view.
import { choose, selected } from '../decisions/provider';
import { checkCard } from '../memory/safety';
import type { BreakLine, ChatMessage, ContextPacket, Host } from '../types';
import { directRecipient } from './recipient';
import { privateOverlap } from './showMemory';

export function perspective(host: Host, cast: Host[], packet: ContextPacket, draft: BreakLine[]): ChatMessage[] {
  const history = (packet.showBrief?.history ?? []).filter((e) => e.speaker === host.id || e.audience?.includes(host.id));
  const lines = [...history, ...draft.map((l) => ({ speaker: l.hostId, name: cast.find((h) => h.id === l.hostId)?.name, text: l.text }))];
  const messages: ChatMessage[] = [];
  for (const l of lines) {
    const role = l.speaker === host.id ? 'assistant' : 'user';
    const content = role === 'assistant' ? l.text : 'Heard ' + l.name + ': ' + l.text;
    const last = messages.at(-1);
    if (last?.role === role) last.content += '\n' + content;
    else messages.push({ role, content });
  }
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: 'Previously on this station:' });
  return messages;
}

export async function reaction(
  cast: Host[],
  packet: ContextPacket,
  lines: BreakLine[],
  signal?: AbortSignal,
): Promise<Host | 'defer' | undefined> {
  const last = lines.at(-1)!;
  const available = cast.filter((h) => h.id !== last.hostId);
  const direct = directRecipient(last.text, available);
  if (direct) return direct;
  if (!available.length) return;
  const isQuestion = last.showCue === 'ask' || /[?？؟]/u.test(last.text);
  if (last.showCue === 'ask' && available.length === 1) return available[0];
  const history = (packet.showBrief?.history ?? []).filter((e) => cast.every((h) => h.id === e.speaker || e.audience?.includes(h.id)));
  const heard = [...history, ...lines.map((l) => ({ name: cast.find((h) => h.id === l.hostId)?.name ?? '', text: l.text }))]
    .slice(-8)
    .map((l) => ({ name: l.name.slice(0, 100), text: l.text.slice(0, 600) }));
  // Never ask a separate service to read private material, even when a music line happened to echo it.
  if (
    lines.some((l) => l.items?.length || l.asks?.length) ||
    heard.some((l) => !checkCard(l.text, { asked: false }).ok || privateOverlap(l.text, packet))
  )
    return;
  try {
    const p = await selected();
    if (p.kind === 'off') return last.showCue === 'ask' ? 'defer' : !isQuestion && lines.length === 1 ? available[0] : undefined;
    const pick = await choose(p, { candidates: available.map((h) => h.name), heard }, signal);
    if (pick === 'defer') return 'defer';
    return available.find((_, i) => 'h' + i === pick);
  } catch (e) {
    if (signal?.aborted) throw e;
    return last.showCue === 'ask' ? 'defer' : undefined;
  }
}
