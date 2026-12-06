import { useEffect, useMemo, useState } from 'react';
import { matchesLanguage, voiceLanguageLabel } from '@/core/voice/languageLabel';
import { Play, Square } from 'lucide-react';
import { DEVICE_VOICE_ID, type Host, type HostVoice, type VoiceOption } from '@/core/types';
import { listVoices, previewVoice, stopPreview, voiceInstructions } from '@/core/voice';
import { useActiveStation } from '@/state/stations';
import { useBrains } from '@/state/brains';
import { Button, Link, Select, Slider, TextArea } from '../../components';
import { PremiumVoiceNote } from '../../online/parts';
import { FieldGrid, StatusLine } from '../form';

export function VoicePicker({ host, onChange }: { host: Host; onChange: (v: HostVoice) => void }) {
  const station = useActiveStation();
  const lead = Boolean(host.id && station?.hostIds[0] === host.id);
  const providers = useBrains((s) => s.voices);
  const v = host.voice;
  const provider = providers.find((p) => p.id === v.voiceProviderId);
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [secondLanguage, setSecondLanguage] = useState('');
  const [playing, setPlaying] = useState(false);

  const key = provider ? `${provider.id}:${provider.updatedAt}` : DEVICE_VOICE_ID;
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(undefined);
    listVoices(provider ?? DEVICE_VOICE_ID)
      .then((list) => live && setVoices(list))
      .catch((err: unknown) => live && (setVoices([]), setError(err instanceof Error ? err.message : String(err))))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload when the provider record changes
  }, [key]);

  // a retired Host-Caster voice shows (and speaks) as the voice that replaced it
  const listed = voices.some((o) => o.id === v.voiceId);
  const savedVoiceId = (v.voiceId && !listed && voices.find((o) => o.replaces?.includes(v.voiceId))?.id) || v.voiceId;
  const isHostCaster = provider?.kind === 'hostcaster';

  const providerBlocked = !lead && (provider?.kind === 'elevenlabs' || /^elevenlabs\//i.test(provider?.model ?? ''));
  const saved = voices.find(o => o.id === savedVoiceId);
  const elevenOption = (o: VoiceOption) => o.provider === 'ElevenLabs' || o.id.startsWith('eleven-');
  const voiceId = providerBlocked ? '' : isHostCaster && !lead && saved && elevenOption(saved) ? saved.standIn?.id ?? '' : savedVoiceId;
  const primary = host.language.split('-')[0]!.toLowerCase();
  const secondOptions = [...new Set(voices.filter(o => matchesLanguage(o, primary)).flatMap(o => o.languages ?? []))]
    .filter(code => !matchesLanguage({ id: '', name: '', language: code }, primary)).sort();
  const second = isHostCaster && secondOptions.includes(secondLanguage) ? secondLanguage : '';
  const options = useMemo(() => {
    const lang = host.language.split('-')[0]!.toLowerCase();
    const sorted = voices.filter(o => !providerBlocked && (!isHostCaster || lead || !elevenOption(o)) && (!second || (matchesLanguage(o, lang) && matchesLanguage(o, second)))).sort((a, b) => {
      const am = matchesLanguage(a, lang) ? 0 : 1;
      const bm = matchesLanguage(b, lang) ? 0 : 1;
      return am - bm || a.name.localeCompare(b.name);
    });
    const list = sorted.slice(0, 300).map((o) => ({
      value: o.id,
      label: [o.name, voiceLanguageLabel(o), o.gender && o.gender !== 'neutral' ? o.gender : '', o.premium ? 'Premium' : ''].filter(Boolean).join(' · '),
    }));
    if (voiceId && !list.some((o) => o.value === voiceId)) list.unshift({ value: voiceId, label: voices.some(o => o.id === voiceId) ? 'Current voice (outside filter)' : isHostCaster && !loading && voices.length ? 'Retired voice — choose a replacement' : voiceId });
    return [{ value: '', label: provider && !providerBlocked ? 'Provider default' : 'Best match for the language' }, ...list];
  }, [voices, voiceId, host.language, provider, loading, isHostCaster, second, lead, providerBlocked]);

  const preview = async () => {
    if (playing) {
      stopPreview();
      setPlaying(false);
      return;
    }
    setPlaying(true);
    setError(undefined);
    try {
      await previewVoice(host, undefined, station?.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlaying(false);
    }
  };

  const isDevice = !provider || provider.kind === 'device';
  return (
    <>
      <FieldGrid>
        <Select
          label="Speech engine"
          value={providerBlocked ? DEVICE_VOICE_ID : provider?.id ?? DEVICE_VOICE_ID}
          onChange={(id) => onChange({ ...v, voiceProviderId: id, voiceId: '' })}
          options={[{ value: DEVICE_VOICE_ID, label: 'This device (offline)' }, ...providers.filter(p => lead || (p.kind !== 'elevenlabs' && !/^elevenlabs\//i.test(p.model ?? ''))).map((p) => ({ value: p.id, label: p.name }))]}
          hint={
            <>
              Add OpenAI, ElevenLabs or Kokoro in{' '}
              <Link to="/settings/voices" className="aw-textlink">
                Voices
              </Link>
              .
            </>
          }
        />
        {isHostCaster && secondOptions.length > 0 && <Select
          label="Second language (voice filter)" value={second} onChange={setSecondLanguage}
          options={[{ value: '', label: 'Show all voices' }, ...secondOptions.map(code => ({ value: code, label: voiceLanguageLabel({ id: '', name: '', language: code }) }))]}
          hint="Find voices that support both host languages. This does not translate the script."
        />}
        <Select label="Voice" value={voiceId} onChange={(id) => onChange({ ...v, voiceId: id })} options={options} disabled={loading || providerBlocked} hint={loading ? 'Loading voices...' : undefined} />
      </FieldGrid>
      {!lead && <p>ElevenLabs is reserved for the first host in this station’s lineup.</p>}
      {lead && isHostCaster && !loading && <PremiumVoiceNote voice={voices.find((o) => o.id === voiceId)} hasPremiumVoices={voices.some((o) => o.premium)} />}
      <FieldGrid>
        <Slider label="Speed" showLabel thumb min={0.7} max={1.4} step={0.02} value={v.speed} format={(x) => `${x.toFixed(2)}x`} onChange={(speed) => onChange({ ...v, speed })} />
        {isDevice ? (
          <Slider label="Pitch" showLabel thumb min={0.6} max={1.4} step={0.02} value={v.pitch} format={(x) => x.toFixed(2)} onChange={(pitch) => onChange({ ...v, pitch })} />
        ) : (
          <div />
        )}
      </FieldGrid>
      {provider?.kind === 'openai' && (
        <TextArea
          label="Speaking style"
          rows={2}
          autoResize
          value={v.instructions ?? ''}
          placeholder={voiceInstructions({ ...host, voice: { ...v, instructions: '' } })}
          onChange={(instructions) => onChange({ ...v, instructions })}
          hint="Leave empty to use the host's style. OpenAI voices follow this direction."
        />
      )}
      <div className="aw-hstack">
        <Button icon={playing ? Square : Play} onClick={preview}>
          {playing ? 'Stop' : 'Preview voice'}
        </Button>
        {error && <StatusLine tone="error">{error}</StatusLine>}
      </div>
    </>
  );
}
