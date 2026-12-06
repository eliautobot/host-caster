import { useEffect, useState } from 'react';
import { activate, book, choose, defaults, remove, save, type Kind, type Profile } from '@/core/decisions/provider';
import { isOnline, api } from '@/core/api';
import { ProviderError } from '@/core/ai/http';
import { usePlan } from '@/state/plan';
import { Button, Card, Select, TextField } from '../../components';
import { KeyField } from '../../radio/settings/fields';
const labels: Record<Kind, string> = {
  off: 'Local rules only',
  included: 'Host-Caster Decisions · Jev',
  jev: 'TypeSafe · Jev',
  openai: 'OpenAI Decisions',
  compatible: 'Custom / local Decisions API',
  chat: 'Custom / local chat completions',
};
const samples = [
  { expected: 'h1', purpose: 'direct question', heard: [{ name: 'Maya', text: 'Jules, did you agree with Rex about the chorus?' }] },
  {
    expected: 'h1',
    purpose: 'follow-up using context',
    heard: [
      { name: 'Jules', text: 'I always listen for the bass.' },
      { name: 'Maya', text: 'You said bass. Do you agree with Rex about the drums, though?' },
    ],
  },
  {
    expected: 'none',
    purpose: 'question for listeners',
    heard: [{ name: 'Maya', text: 'Everyone listening at home, are you ready for tonight?' }],
  },
];
export default function Decisions() {
  const [b, setB] = useState<Awaited<ReturnType<typeof book>>>(),
    [draft, setDraft] = useState<Profile>(),
    [busy, setBusy] = useState(false),
    [note, setNote] = useState('');
  const plan = usePlan((s) => s.status);
  const included = isOnline() && api.signedIn && (!plan || Boolean(plan.plan));
  useEffect(() => {
    void book()
      .then(setB)
      .catch(() => setNote('Could not read saved decision models.'));
  }, []);
  const doIt = async (fn: () => Promise<string>) => {
    setBusy(true);
    setNote('');
    try {
      setNote(await fn());
      setB(await book());
    } catch (e) {
      // A custom provider can echo sensitive request details in an HTTP error body.
      setNote(
        e instanceof ProviderError && e.status > 0
          ? 'Provider returned HTTP ' + e.status + '. Check the model, URL and key.'
          : e instanceof Error
            ? e.message
            : 'Request failed.',
      );
    } finally {
      setBusy(false);
    }
  };
  const test = (p: Profile) =>
    doIt(async () => {
      const t = performance.now();
      const misses: string[] = [];
      for (const { expected, purpose, heard } of samples) {
        const choice = await choose(p, { candidates: ['Rex', 'Jules'], heard });
        if (choice !== expected) misses.push(purpose);
      }
      const elapsed = Math.round(performance.now() - t);
      return misses.length
        ? 'Connected, but missed: ' + misses.join('; ') + '. Try a different model.'
        : 'Test passed: all three routing decisions correct in ' + elapsed + ' ms total.';
    });
  const patch = (v: Partial<Profile>) => setDraft((d) => (d ? { ...d, ...v } : d));
  return (
    <div className="aw-fsec__body">
      <p>Choose who responds to public on-air dialogue. Hosts still write their own words. Explicit handoffs do not need a model.</p>
      {b && (
        <Select
          label="Active decision model"
          value={b.active}
          disabled={busy}
          options={[
            { value: 'off', label: labels.off },
            { value: 'included', label: labels.included + ' (all paid plans)', disabled: !included },
            ...b.profiles.map((p) => ({ value: p.id!, label: p.name || p.model })),
          ]}
          onChange={(id) =>
            void doIt(async () => {
              await activate(id);
              return 'Decision model switched.';
            })
          }
        />
      )}
      {b?.active === 'included' && (
        <Button disabled={busy || !included} onClick={() => void test({ kind: 'included', ...defaults.included })}>
          Test bundled Jev
        </Button>
      )}
      {b?.profiles.map((p) => (
        <div key={p.id}>
          <strong>{p.name || p.model}</strong> · {labels[p.kind]}{' '}
          <Button
            disabled={busy}
            onClick={() => {
              setDraft({ ...p });
              setNote('');
            }}
          >
            Edit
          </Button>{' '}
          <Button disabled={busy} onClick={() => void test(p)}>
            Test
          </Button>{' '}
          <Button
            disabled={busy}
            onClick={() =>
              void doIt(async () => {
                await remove(p.id!);
                setDraft(undefined);
                return 'Connection removed.';
              })
            }
          >
            Remove
          </Button>
        </div>
      ))}
      {!draft ? (
        <Button disabled={busy} onClick={() => setDraft({ kind: 'openai', ...defaults.openai })}>
          Add decision model
        </Button>
      ) : (
        <Card>
          <Select
            label="Provider protocol"
            value={draft.kind}
            options={(['openai', 'jev', 'compatible', 'chat'] as const).map((value) => ({ value, label: labels[value] }))}
            onChange={(s) => {
              const kind = s as Kind;
              setDraft({ id: draft.id, kind, ...defaults[kind] });
            }}
          />
          <TextField label="Connection name" value={draft.name ?? ''} onChange={(name) => patch({ name })} />
          {(draft.kind === 'compatible' || draft.kind === 'chat') && (
            <TextField
              label="Server base URL (including /v1)"
              value={draft.base}
              onChange={(base) => patch({ base, key: undefined })}
              placeholder="http://localhost:8000/v1"
            />
          )}
          <TextField label="Model ID" value={draft.model} onChange={(model) => patch({ model })} />
          <TextField
            label="Decision timeout (ms)"
            type="number"
            min={300}
            max={15000}
            value={draft.timeoutMs ?? 3500}
            onChange={(v) => patch({ timeoutMs: Number(v) })}
            hint="Shorter waits protect airtime. A local model may need longer to load."
          />
          {draft.kind === 'chat' && (
            <Select
              label="Decision model reasoning"
              value={draft.skipReasoning ? 'none' : 'default'}
              options={[
                { value: 'default', label: 'Provider default' },
                { value: 'none', label: 'Request no reasoning (faster, if supported)' },
              ]}
              onChange={(v) => patch({ skipReasoning: v === 'none' })}
            />
          )}
          <KeyField
            note="Stored on this device; never included in a backup."
            value={draft.key ?? ''}
            onChange={(key) => patch({ key })}
            required={draft.kind === 'openai' || draft.kind === 'jev'}
          />
          <Button disabled={busy} onClick={() => void test(draft)}>
            Test connection
          </Button>{' '}
          <Button
            disabled={busy}
            onClick={() =>
              void doIt(async () => {
                await save(draft);
                setDraft(undefined);
                return 'Saved and selected.';
              })
            }
          >
            Save and use
          </Button>{' '}
          <Button disabled={busy} onClick={() => setDraft(undefined)}>
            Cancel
          </Button>
        </Card>
      )}
      <p className="aw-field__hint">
        Custom connections run from this device. Keys stay on it. Tests send a short fictional exchange. If a decision is unavailable, the
        station can continue to music.
      </p>
      <p role="status">{note}</p>
    </div>
  );
}
