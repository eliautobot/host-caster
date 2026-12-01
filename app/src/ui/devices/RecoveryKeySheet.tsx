// The recovery key, shown once after Set up, New recovery key and Start over: big groups, Copy, Download as .txt,
// and "I saved my recovery key" before Done. Mounted app-wide (DevicesLayer) so a route change does not lose it.
// Closing (X, Escape, outside) before the box is ticked says why it stays open instead of losing the key.
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { Check, Copy, Download } from 'lucide-react';
import { api } from '@/core/api';
import { Button, Sheet, toast } from '../components';
import { Checkbox } from './parts';
import { RECOVERY_KEY_FILE_NAME, recoveryKeyFile, recoveryKeyGroups } from './view';
import './devices.css';

export type RecoveryKeyReason = 'setup' | 'new' | 'start-over';

interface RecoveryKeyStore {
  key?: string;
  reason?: RecoveryKeyReason;
  at?: number;
}

const useRecoveryKey = create<RecoveryKeyStore>(() => ({}));

/** Shows the recovery key sheet (the text is kept only while the sheet is open). */
export function showRecoveryKey(key: string, reason: RecoveryKeyReason): void {
  useRecoveryKey.setState({ key, reason, at: Date.now() });
}

const INTRO: Record<RecoveryKeyReason, string> = {
  setup: 'Your devices is set up on this device. Keep this key somewhere safe, like a password manager.',
  new: 'Your old recovery key no longer works. Keep this new one somewhere safe, like a password manager.',
  'start-over': 'You started over with a new key. Approve your other devices again. Keep this key somewhere safe.',
};

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // older WebViews: select-and-copy fallback
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

function downloadText(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function RecoveryKeySheet() {
  const { key, reason, at } = useRecoveryKey();
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [nudge, setNudge] = useState(false);
  // keep the last key on screen while the sheet animates out
  const [shown, setShown] = useState<RecoveryKeyStore>({});
  useEffect(() => {
    if (key) {
      setShown({ key, reason, at });
      setSaved(false);
      setCopied(false);
      setNudge(false);
    }
  }, [key, reason, at]);

  const open = Boolean(key);
  const text = shown.key ?? '';
  const groups = recoveryKeyGroups(text);
  const close = () => {
    if (!saved) {
      setNudge(true);
      return;
    }
    useRecoveryKey.setState({ key: undefined, reason: undefined });
    // the text goes away with the sheet
    setTimeout(() => setShown((s) => (useRecoveryKey.getState().key ? s : {})), 400);
  };

  return (
    <Sheet
      open={open}
      onClose={close}
      size="sm"
      title="Your recovery key"
      description={INTRO[shown.reason ?? 'setup']}
      className="aw-devs-rk"
      footer={
        <Button variant="primary" block disabled={!saved} onClick={close}>
          Done
        </Button>
      }
    >
      <p className="sr-only">{`Recovery key: ${groups.map((g) => g.split('').join(' ')).join(', ')}`}</p>
      <div className="aw-devs-rk__key" data-testid="recovery-key" aria-hidden>
        {groups.map((g, i) => (
          <span key={i} className="aw-devs-rk__group">
            {g}
          </span>
        ))}
      </div>
      <div className="aw-devs-rk__tools">
        <Button
          icon={copied ? Check : Copy}
          data-autofocus
          onClick={async () => {
            await copyText(groups.join('-'));
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button
          icon={Download}
          onClick={() => {
            downloadText(recoveryKeyFile(text, { account: api.session?.user.email, at: shown.at ?? Date.now() }), RECOVERY_KEY_FILE_NAME);
            toast({ title: `Saved ${RECOVERY_KEY_FILE_NAME}`, description: 'Move it somewhere safe, like a password manager.' });
          }}
        >
          Download as .txt
        </Button>
      </div>
      <p className="aw-devs-rk__note">
        It connects a new device when none of your others is at hand. Host-Caster cannot show it again or get it back for you.
      </p>
      <Checkbox
        checked={saved}
        onChange={(on) => {
          setSaved(on);
          if (on) setNudge(false);
        }}
        className={nudge ? 'is-nudged' : undefined}
      >
        I saved my recovery key
      </Checkbox>
      {nudge && (
        <p className="aw-devs-rk__nudge" role="alert">
          Save the key first (Copy or Download), then tick the box.
        </p>
      )}
    </Sheet>
  );
}
