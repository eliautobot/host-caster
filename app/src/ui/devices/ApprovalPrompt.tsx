// App-wide: on a device that has the key, a device of the account that asked to join in the last 15 minutes is
// put in front of the person: the two devices pair (both online), the same 6-digit code shows on both, and Approve
// appears only then; Not now / Deny. "Not now" is remembered per device in kv ui:devices:dismissed (device data) and
// stops the pairing (the other device stops showing the code). Not shown on Settings > Your devices (the page lists the
// ask itself).
import { useEffect, useState } from 'react';
import { kvGet, kvSet } from '@/core/db';
import type { AccountDevice } from '@/core/devices/types';
import { useRoute } from '@/state/router';
import { Button, Sheet, toast } from '../components';
import { ApprovalCheck, canApprove, useApproval } from './approval';
import { DeviceTile } from './parts';
import { errorText, useDevicesApi, useDevicesState } from './source';
import { useNow } from './useNow';
import { askedText, DISMISSED_KEY, PLATFORM_LABEL, promptCandidates, withDismissal, type Dismissed } from './view';
import './devices.css';

/** the person's "Not now" answers, loaded once */
function useDismissed(): [Dismissed | undefined, (deviceId: string) => void] {
  const [dismissed, setDismissed] = useState<Dismissed>();
  useEffect(() => {
    let live = true;
    void kvGet<Dismissed>(DISMISSED_KEY)
      .then((rec) => live && setDismissed(rec?.value ?? {}))
      .catch(() => live && setDismissed({}));
    return () => {
      live = false;
    };
  }, []);
  const dismiss = (deviceId: string) => {
    const next = withDismissal(dismissed ?? {}, deviceId);
    setDismissed(next);
    void kvSet(DISMISSED_KEY, next).catch(() => undefined);
  };
  return [dismissed, dismiss];
}

export function ApprovalPrompt() {
  const state = useDevicesState();
  const api = useDevicesApi();
  const path = useRoute((r) => r.path);
  const [dismissed, dismiss] = useDismissed();
  const hasPending = state.phase === 'ready' && state.devices.some((d) => d.status === 'pending');
  const now = useNow(hasPending);
  const [handled, setHandled] = useState<string[]>([]);
  const candidates = dismissed ? promptCandidates(state, dismissed, now).filter((d) => !handled.includes(d.id)) : [];
  const ask = candidates[0];
  const onPage = path === '/settings/devices';

  // keep the last ask on screen while the sheet animates out
  const [shown, setShown] = useState<AccountDevice>();
  useEffect(() => {
    if (ask) setShown(ask);
  }, [ask]);
  const d = ask ?? shown;

  const open = Boolean(ask) && !onPage;
  const { approval, retry } = useApproval(open ? d : undefined);
  const ready = canApprove(approval);
  const notNow = () => {
    if (!d) return;
    api.cancelPair(d.id);
    dismiss(d.id);
  };

  const [busy, setBusy] = useState<'approve' | 'deny'>();
  const [error, setError] = useState<string>();
  useEffect(() => setError(undefined), [d?.id]);

  const act = (kind: 'approve' | 'deny') => async () => {
    if (!d) return;
    setBusy(kind);
    setError(undefined);
    try {
      if (kind === 'approve') {
        await api.approve(d.id);
        toast.success(`${d.name} can play your music now`, 'It has the key to your devices.');
      } else {
        await api.deny(d.id);
        toast({ title: `${d.name} was not approved`, description: 'Its request is gone. It can ask again.' });
      }
      setHandled((h) => [...h, d.id]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={() => !busy && notNow()}
      size="sm"
      title={d ? `${d.name} wants to play your music` : undefined}
      description={d ? `${PLATFORM_LABEL[d.platform]} · ${askedText(d.requestedAt, now)}` : undefined}
      className="aw-devs-ask"
      footer={
        <div className="aw-devs-ask__actions">
          <Button variant="ghost" className="aw-devs-ask__deny" disabled={Boolean(busy)} loading={busy === 'deny'} onClick={act('deny')}>
            Deny
          </Button>
          <span className="aw-devs-ask__spacer" />
          <Button variant="ghost" disabled={Boolean(busy)} onClick={notNow}>
            Not now
          </Button>
          {ready && (
            <Button variant="primary" disabled={Boolean(busy)} loading={busy === 'approve'} onClick={act('approve')} data-autofocus>
              Approve
            </Button>
          )}
        </div>
      }
    >
      {d && (
        <div className="aw-devs-ask__body" data-testid="device-approval">
          <DeviceTile platform={d.platform} size="lg" tone="pending" />
          <ApprovalCheck device={d} approval={approval} onRetry={retry} />
          {ready && (
            <p className="aw-devs-ask__note">
              Approve only if it does. {d.name} can then play the music your devices share{d.platform === 'desktop' || d.platform === 'android' ? ', and share its own' : ''}.
            </p>
          )}
          {error && (
            <p className="aw-devs-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </Sheet>
  );
}
