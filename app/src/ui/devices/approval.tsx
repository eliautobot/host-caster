// Approving a pending device from one that has the key (the app-wide prompt and Settings > Your devices): the pairing
// starts when the ask is shown (both devices must be online), both screens show the same 6 digits, and Approve appears
// only once the code is there. Core: core/devices/pairing.ts (state.approvals).
import { useEffect, useRef } from 'react';
import { CircleAlert, RefreshCw, WifiOff } from 'lucide-react';
import { approvalProblemText } from '@/core/devices';
import type { AccountDevice, DeviceApproval } from '@/core/devices/types';
import { Button } from '../components';
import { ApprovalCode, Note } from './parts';
import { useDevicesApi, useDevicesState } from './source';

/** Starts (or keeps) the pairing with `device` while it is shown; once more when it comes online. */
export function useApproval(device: AccountDevice | undefined): { approval?: DeviceApproval; retry: () => void } {
  const api = useDevicesApi();
  const state = useDevicesState();
  const approval = device ? state.approvals?.[device.id] : undefined;
  const tried = useRef<string | undefined>(undefined);
  const id = device?.id;
  const online = device?.online;
  useEffect(() => {
    if (!id || state.phase !== 'ready') return;
    // one try per device and online state (an offline device is tried again when it shows up)
    const key = `${id}:${online ? 1 : 0}`;
    if (tried.current === key) return;
    tried.current = key;
    void api.pair(id).catch(() => undefined);
  }, [api, id, online, state.phase]);
  return { approval, retry: () => id && void api.pair(id).catch(() => undefined) };
}

/** The code to compare (or why there is none yet) for one pending device. */
export function ApprovalCheck({ device, approval, onRetry, size = 'lg' }: { device: AccountDevice; approval?: DeviceApproval; onRetry: () => void; size?: 'md' | 'lg' }) {
  if (approval?.stage === 'code') {
    return (
      <div className="aw-devs-check-code" data-stage="code">
        <ApprovalCode code={approval.code} size={size} label={`Code for ${device.name}`} />
        <p className="aw-devs-check-code__text">
          Check this code shows on <b>{device.name}</b>.
        </p>
      </div>
    );
  }
  if (approval?.stage === 'offline' || approval?.stage === 'failed') {
    const offline = approval.stage === 'offline';
    return (
      <div className="aw-devs-check-code" data-stage={approval.stage}>
        <Note
          tone={offline ? 'neutral' : 'warn'}
          icon={offline ? WifiOff : CircleAlert}
          action={
            offline ? undefined : (
              <Button size="sm" variant="ghost" icon={RefreshCw} onClick={onRetry}>
                Try again
              </Button>
            )
          }
        >
          {approvalProblemText(approval.problem, device.name)}
        </Note>
      </div>
    );
  }
  return (
    <div className="aw-devs-check-code" data-stage="connecting" aria-busy="true">
      <ApprovalCode size={size} label={`Code for ${device.name}`} />
      <p className="aw-devs-check-code__text aw-devs-check-code__text--quiet">Connecting to {device.name}…</p>
    </div>
  );
}

/** true when Approve may show: the code is on both screens */
export const canApprove = (approval: DeviceApproval | undefined): boolean => approval?.stage === 'code';
