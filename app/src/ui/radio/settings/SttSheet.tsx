import { useEffect, useRef, useState } from 'react';
import { Cloud, HardDrive, Mic, Square, Trash2 } from 'lucide-react';
import { placeForSave, runsOnOf } from '@/core/ai/place';
import { LISTENING, openMic, RecordedEars } from '@/core/call';
import { getSttPreset, STT_PRESETS, transcribe, type SttPreset } from '@/core/stt';
import type { Draft, SttProvider } from '@/core/types';
import { useBrains } from '@/state/brains';
import { useDevicesState } from '../../devices/source';
import { runAction } from '../../actions';
import { Button, IconButton, Sheet, TextField, toast } from '../../components';
import { FieldGrid, StatusLine } from '../form';
import { KeyField } from './fields';
import { FallbackField } from './ModelPlace';
import { RunsOnField, useDefaultRunsOn, useMyDeviceId } from './RunsOn';

type SttDraft = Draft<SttProvider> & { preset?: string };

function fromPreset(p: SttPreset): SttDraft {
  return { name: p.name, kind: p.kind, baseUrl: p.baseUrl, model: p.model, apiKey: '', transport: 'device', preset: p.id };
}

const sameModel = (a: Partial<SttProvider>, b: Partial<SttProvider>) => a.kind === b.kind && (a.baseUrl ?? '').trim() === (b.baseUrl ?? '').trim() && (a.model ?? '') === (b.model ?? '');

/** Add or edit a speech-to-text engine: preset, address, key, model, where it runs, a test with a short recording. */
export function SttSheet({ open, onClose, provider }: { open: boolean; onClose: () => void; provider?: SttProvider }) {
  const { saveStt, removeStt, stt: all } = useBrains();
  const devices = useDevicesState().devices;
  const me = useMyDeviceId();
  const [draft, setDraft] = useState<SttDraft | undefined>(provider);
  const [status, setStatus] = useState<{ tone: 'ok' | 'error' | 'muted'; text: string }>();
  const [recording, setRecording] = useState(false);
  const test = useRef<{ stop: AbortController; finish: AbortController } | undefined>(undefined);

  useEffect(() => {
    if (open) {
      setDraft(provider);
      setStatus(undefined);
    } else test.current?.stop.abort();
  }, [open, provider]);

  const preset = getSttPreset(draft?.preset);
  const set = (patch: Partial<SttDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const placed = useDefaultRunsOn('stt', open, draft, setDraft);
  const asProvider = (): SttProvider => ({ id: provider?.id ?? 'draft', createdAt: 0, updatedAt: 0, ...(provider ?? {}), ...draft!, transport: 'device' });
  // a model on another device is reached through that device's own saved copy: an unsaved change cannot be tried there
  const at = draft ? runsOnOf('stt', draft) : undefined;
  const elsewhere = at && at.deviceId !== me ? (devices.find((d) => d.id === at.deviceId)?.name ?? 'the device it runs on') : undefined;
  const untestable = elsewhere && (!provider || !sameModel(provider, draft ?? {}) || provider.runsOn?.deviceId !== at?.deviceId);

  const runTest = async () => {
    if (!draft) return;
    const p = asProvider();
    const stop = new AbortController();
    const finish = new AbortController();
    test.current = { stop, finish };
    setRecording(true);
    setStatus({ tone: 'muted', text: 'Say a few words...' });
    const t0 = { at: 0 };
    const ears = new RecordedEars({
      name: p.name,
      openMic,
      transcribe: (audio, signal) => {
        t0.at = Date.now();
        setStatus({ tone: 'muted', text: elsewhere ? `Turning it into text on ${elsewhere}...` : 'Turning it into text...' });
        return transcribe(p, audio, { signal, language: typeof navigator !== 'undefined' ? navigator.language : undefined });
      },
      overlap: false,
      keepOpenMs: 0,
    });
    try {
      const text = await ears.listen({ signal: stop.signal, finish: finish.signal, maxMs: 12_000, onPartial: (t) => setStatus({ tone: 'muted', text: t === LISTENING ? 'Listening...' : t }) });
      const secs = t0.at ? Math.max(0.1, (Date.now() - t0.at) / 1000).toFixed(1) : undefined;
      setStatus(text ? { tone: 'ok', text: `Heard “${text}”${secs ? ` in ${secs} s` : ''}.` } : { tone: 'error', text: 'Nothing heard. Tap Test and say a few words.' });
    } catch (err) {
      if (!stop.signal.aborted) {
        const e = err as { note?: string; name?: string; message?: string };
        setStatus({ tone: 'error', text: e.name === 'MicBlocked' ? 'Allow the microphone for Host-Caster, then try again.' : (e.note ?? e.message ?? String(err)) });
      }
    } finally {
      ears.release();
      setRecording(false);
      if (test.current?.stop === stop) test.current = undefined;
    }
  };

  const save = () =>
    runAction(async () => {
      if (!draft) return;
      if (draft.kind !== 'openai' && !draft.baseUrl?.trim()) throw new Error('Add the server address');
      const { preset: _p, ...rec } = draft;
      await saveStt(placeForSave('stt', { ...(provider ?? {}), ...rec, transport: 'device' as const, name: rec.name.trim() || 'Speech to text', baseUrl: rec.baseUrl?.trim(), model: rec.model?.trim() }));
      toast.success(`${rec.name} saved`, 'Pick it under "Listen with" for a device.');
      onClose();
    });

  const remove = () =>
    runAction(async () => {
      if (!provider) return;
      if (!confirm(`Delete ${provider.name}? Devices that listen with it go back to their own speech recognition.`)) return;
      await removeStt(provider.id);
      onClose();
    });

  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="md"
      title={provider ? provider.name : draft ? `Connect ${preset?.name ?? draft.name}` : 'Add a speech-to-text engine'}
      description={draft ? (preset?.note ?? 'Speech-to-text settings') : 'Turns your words into text when you call the station: free on your own computer, or in the cloud.'}
      footer={
        draft && (
          <>
            {provider && <IconButton icon={Trash2} label="Delete speech-to-text engine" onClick={remove} />}
            {!provider && (
              <Button variant="ghost" onClick={() => setDraft(undefined)}>
                Back
              </Button>
            )}
            <Button variant="primary" onClick={save}>
              Save
            </Button>
          </>
        )
      }
    >
      {!draft ? (
        <div className="aw-presetgrid">
          {STT_PRESETS.map((p) => (
            <button key={p.id} type="button" className="aw-preset" data-preset={p.id} onClick={() => setDraft(fromPreset(p))}>
              <span className="aw-preset__icon">{p.keyRequired ? <Cloud aria-hidden /> : <HardDrive aria-hidden />}</span>
              <span className="aw-preset__text">
                <span className="aw-preset__title">{p.name}</span>
                <span className="aw-preset__desc">{p.keyRequired ? 'Cloud, API key' : p.id === 'custom' ? 'Self-hosted' : 'Free, local'}</span>
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="aw-fsec__body aw-sheetform">
          <FieldGrid>
            <TextField label="Name" value={draft.name} onChange={(name) => set({ name })} />
            <TextField label="Server address" value={draft.baseUrl ?? ''} placeholder="http://192.168.1.20:8000/v1" spellCheck={false} onChange={(baseUrl) => set({ baseUrl })} />
          </FieldGrid>
          <FieldGrid>
            <KeyField
              value={draft.apiKey ?? ''}
              onChange={(apiKey) => set({ apiKey })}
              keyUrl={preset?.keyUrl}
              required={preset?.keyRequired}
              note="Sent only to this engine. When it runs on another of your devices, that device adds it."
            />
            <TextField label="Model" value={draft.model ?? ''} placeholder="whisper-1" spellCheck={false} onChange={(model) => set({ model })} />
          </FieldGrid>
          <RunsOnField
            kind="stt"
            draft={draft}
            onChange={(runsOn) => {
              placed();
              set({ runsOn });
            }}
          />
          <FallbackField kind="stt" draft={{ ...draft, id: provider?.id ?? 'draft' }} providers={all} onChange={(fallbackId) => set({ fallbackId })} />
          <div className="aw-modelrow">
            <div className="aw-field">
              <span className="aw-field__label">Test</span>
              <p className="aw-field__hint">{untestable ? `Save first: the test goes through ${elsewhere}.` : 'Tap Test and say a short sentence.'}</p>
            </div>
            {recording ? (
              <Button icon={Square} onClick={() => test.current?.finish.abort()}>
                Done
              </Button>
            ) : (
              <Button icon={Mic} variant="primary" disabled={Boolean(untestable)} onClick={() => void runTest()} data-stt-test>
                Test
              </Button>
            )}
          </div>
          {status && <StatusLine tone={status.tone}>{status.text}</StatusLine>}
        </div>
      )}
    </Sheet>
  );
}
