// Can this person use this brain right now? A brain that cannot answer for a reason only they can fix (signed out,
// not on their plan, used up) is never picked as a backup: the backup would fail too and its error would hide the
// real reason. The settings use the same answer to say why a backup cannot be picked.
import { api, lastPlan } from '../api';
import { isDesktop } from '../native/desktop';
import type { Brain } from '../types';
import { isFallback } from './brains';

/** undefined = usable now; otherwise why not, in a few plain words ("Host-Caster AI is not on your plan"). */
export function brainUsable(brain: { id: string; kind: string; name: string }): string | undefined {
  if (isFallback(brain as Pick<Brain, 'id' | 'kind'>)) return undefined;
  if (brain.kind === 'connector') return `${brain.name} sends notes; it does not answer`;
  if (brain.kind === 'hostcaster') {
    if (api.config && api.config.edition !== 'online') return 'Host-Caster AI is only on the Host-Caster online service';
    if (!api.session) return 'Host-Caster AI needs you signed in to Host-Caster';
    if (!api.available) return 'Host-Caster AI runs through the Host-Caster server, which is not reachable right now';
    const plan = lastPlan();
    // not read yet: the server decides (it answers with a clear included_* code)
    if (!plan) return undefined;
    if (!plan.includes.brain) return 'Host-Caster AI is not on your plan';
    if (plan.paused) return 'Host-Caster AI is taking a short break today';
    if (plan.meters.brain?.state === 'reached') return 'Host-Caster AI is used up for this month';
    return undefined;
  }
  if (brain.kind === 'chatgpt') {
    // the desktop app runs it in its helper, which holds the ChatGPT sign-in on that computer
    if (isDesktop) return undefined;
    if (!api.session) return 'Your ChatGPT plan needs you signed in to your Host-Caster server';
    if (!api.available) return 'Your ChatGPT plan runs through your Host-Caster server, which is not reachable right now';
  }
  return undefined;
}

/**
 * The backups offered under "When <device> can't be reached" for a brain: each brain, the ones this person cannot use
 * now disabled with the reason. The one already picked stays selectable (`pickedWhy` says why it will not stand in).
 */
export function backupChoices(candidates: { id: string; kind: string; name: string }[], picked: string | undefined): { options: { value: string; label: string; disabled?: boolean }[]; pickedWhy?: string } {
  let pickedWhy: string | undefined;
  const options = candidates.map((p) => {
    const no = brainUsable(p);
    if (p.id === picked) pickedWhy = no;
    return { value: p.id, label: no ? `Use ${p.name} (${no})` : `Use ${p.name}`, ...(no && p.id !== picked ? { disabled: true } : {}) };
  });
  return { options, pickedWhy };
}
