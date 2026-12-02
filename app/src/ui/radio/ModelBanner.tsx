// Home: one line when a brain or voice the hosts on the mic use (on this device, after its choices), or the speech to
// text this device listens with on calls, runs on another device that cannot be reached right now, with what stands
// in and a Fix link. One banner (the first problem); a
// dismissal holds until that provider's status changes, so it never piles up.
import { useState } from 'react';
import { MonitorSmartphone, X } from 'lucide-react';
import { chosenBrainId, chosenVoiceId } from '@/core/ai/choices';
import { runsOnOf, type ModelKind } from '@/core/ai/place';
import { bannerText } from '@/core/ai/statusText';
import { pickEars } from '@/core/stt';
import { DEVICE_VOICE_ID, type Host } from '@/core/types';
import { useBrains } from '@/state/brains';
import { useModels } from '@/state/models';
import { navigate } from '@/state/router';
import { useSettings } from '@/state/settings';
import { Button, IconButton } from '../components';
import { useMyDeviceId } from './settings/RunsOn';
import { useOwnRecognizer, useThisDeviceChoice } from './settings/EarsChoice';
import './fallback.css';

const PAGE: Record<ModelKind, string> = { brain: '/settings/brains', voice: '/settings/voices', stt: '/settings/speech' };

export function ModelBanner({ hosts }: { hosts: Host[] }) {
  const { brains, voices, stt } = useBrains();
  const earsChoice = useThisDeviceChoice();
  const recognizer = useOwnRecognizer();
  const statuses = useModels((s) => s.statuses);
  const choices = useSettings((s) => s.settings.deviceChoices);
  const me = useMyDeviceId();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const seen = new Set<string>();
  let problem: { key: string; kind: ModelKind; text: string } | undefined;
  type Candidate = { kind: ModelKind; p: { id: string; name: string; kind: string; baseUrl?: string; runsOn?: { deviceId: string } | null; fallbackId?: string } | undefined };
  const check = ({ kind, p }: Candidate) => {
    if (!p || seen.has(`${kind}:${p.id}`) || !runsOnOf(kind, p)) return;
    seen.add(`${kind}:${p.id}`);
    const s = statuses[`${kind}:${p.id}`];
    if (!s || (s.state !== 'device-offline' && s.state !== 'unreachable')) return;
    const key = `${kind}:${p.id}:${s.state}:${s.route}`;
    if (dismissed.has(key)) return;
    const list: { id: string; name: string }[] = kind === 'brain' ? brains : kind === 'voice' ? voices : stt;
    const fallbackName = p.fallbackId ? list.find((x) => x.id === p.fallbackId)?.name : undefined;
    problem ??= { key, kind, text: bannerText(kind, p.name, s, fallbackName, recognizer) };
  };
  for (const h of hosts) {
    const bid = h.brainId ? (me ? chosenBrainId(choices, me, h.brainId) : h.brainId) : null;
    const vid = h.voice.voiceProviderId && h.voice.voiceProviderId !== DEVICE_VOICE_ID ? (me ? chosenVoiceId(choices, me, h.voice.voiceProviderId) : h.voice.voiceProviderId) : undefined;
    check({ kind: 'brain', p: brains.find((b) => b.id === bid) });
    check({ kind: 'voice', p: voices.find((v) => v.id === vid) });
  }
  // the speech to text this device listens with on calls
  const ears = recognizer === undefined ? undefined : pickEars({ choice: earsChoice, providers: stt, recognizer, me });
  if (ears?.kind === 'stt') check({ kind: 'stt', p: ears.provider });
  if (!problem) return null;
  const { key, kind, text } = problem;
  return (
    <div className="aw-fallback-banner" role="status" data-model-banner>
      <span className="aw-fallback-banner__icon" aria-hidden>
        <MonitorSmartphone />
      </span>
      <span className="aw-fallback-banner__text">{text}</span>
      <Button size="sm" variant="primary" onClick={() => navigate(PAGE[kind])}>
        Fix
      </Button>
      <IconButton icon={X} size="sm" label="Dismiss" onClick={() => setDismissed((d) => new Set(d).add(key))} />
    </div>
  );
}
