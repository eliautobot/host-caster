// Settings > Your devices: every state of DevicesState.phase (contract: .work/device-share.md, "UI").
// off: explain + Set up; join: Connect this device; pending: the code an approving device pairs with (6 digits),
// recovery key, Cancel request; ready: this device (rename, Share music from this device), the other devices (asks
// with their pairing code and Approve once it shows, deny, rename, remove), the server's library, New recovery key,
// Start over; reset: who reset Your devices, Connect this device again; error: Try again; signed-out / unsupported:
// why not.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  BadgeCheck,
  CircleAlert,
  Clock,
  Ellipsis,
  HardDrive,
  KeyRound,
  Library,
  Lock,
  MonitorSmartphone,
  Pencil,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { serverLibraryAvailable } from '@/core/library';
import type { AccountDevice, DevicesState } from '@/core/devices/types';
import { navigate } from '@/state/router';
import { Badge, Button, Card, IconButton, Sheet, Skeleton, TextField, Toggle, cx, toast } from '../components';
import { ModelsShare } from '../radio/settings/ModelsShare';
import { ActionMenu, type MenuItem } from '../library/ActionMenu';
import { Actions, ConfirmSheet, Hint, SectionCard } from '../screens/settings/account/parts';
import { ApprovalCheck, canApprove, useApproval } from './approval';
import { ApprovalCode, DeviceTile, Note, Presence } from './parts';
import { showRecoveryKey } from './RecoveryKeySheet';
import { errorText, useDevicesApi, useDevicesState } from './source';
import { useNow } from './useNow';
import {
  askedText,
  checkRecoveryKey,
  namesText,
  onlineNowText,
  otherDevices,
  PLATFORM_LABEL,
  presenceText,
  resetWhenText,
  servesNote,
  sharesText,
  songsText,
} from './view';
import './devices.css';

/** runs one action at a time; the failure in plain words */
function useAction() {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const run = async (key: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setError(undefined);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  return { busy, error, setError, run };
}

function ErrorLine({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <p className="aw-devs-error" role="alert">
      <CircleAlert aria-hidden />
      <span>{children}</span>
    </p>
  );
}

export function DevicesSettings() {
  const state = useDevicesState();
  // a refresh that failed while a state stays shown (offline, server error): say so above it
  const stale = state.error && state.phase !== 'error' && state.phase !== 'unsupported' && state.phase !== 'signed-out';
  return (
    <div className="aw-devs" data-phase={state.phase} data-testid="devices-settings">
      {stale && <StaleBanner message={state.error!} clock={Boolean(state.clockOffMinutes)} />}
      <Phase state={state} />
    </div>
  );
}

function StaleBanner({ message, clock }: { message: string; clock?: boolean }) {
  const api = useDevicesApi();
  const a = useAction();
  if (clock) {
    return (
      <div className="aw-devs-stale aw-devs-stale--clock" role="status" data-testid="devices-clock">
        <Clock aria-hidden />
        <p>{message}</p>
      </div>
    );
  }
  return (
    <div className="aw-devs-stale" role="status">
      <CircleAlert aria-hidden />
      <p>
        <b>Your devices may be out of date.</b> {message}
      </p>
      <Button size="sm" variant="ghost" icon={RefreshCw} loading={a.busy === 'retry'} onClick={() => void a.run('retry', () => api.refresh())}>
        Try again
      </Button>
    </div>
  );
}

function Phase({ state }: { state: DevicesState }) {
  switch (state.phase) {
    case 'signed-out':
      return <SignedOut />;
    case 'unsupported':
      return <Unsupported message={state.error} />;
    case 'loading':
      return <Loading />;
    case 'off':
      return <SetUp />;
    case 'join':
      return <Join state={state} />;
    case 'pending':
      return <Pending state={state} />;
    case 'ready':
      return <Ready state={state} />;
    case 'reset':
      return <Reset state={state} />;
    case 'error':
    default:
      return <Failed message={state.error} />;
  }
}

// ---------------------------------------------------------------------------------------------------------------

function SignedOut() {
  return (
    <SectionCard
      icon={MonitorSmartphone}
      tone="signal"
      title="Sign in to use Your devices"
      status="Computers and phones signed in to the same account can play each other's music."
    >
      <Actions>
        <Button variant="primary" onClick={() => navigate('/sign-in')}>
          Sign in
        </Button>
      </Actions>
    </SectionCard>
  );
}

function Unsupported({ message }: { message?: string }) {
  // the server (an older self-hosted one) has no Your devices
  if (message) {
    return (
      <SectionCard icon={ShieldAlert} title="Your devices isn't available on this server" status={message}>
        <Hint>The person who runs your Host-Caster server can update it to the latest version to turn it on.</Hint>
      </SectionCard>
    );
  }
  return (
    <SectionCard icon={ShieldAlert} title="Your devices can't run here" status="It needs a secure (https) address and a browser that can make direct connections.">
      <Hint>
        Open Host-Caster at its https address, use a recent Chrome, Edge, Firefox or Safari, or use the Host-Caster app for your computer or
        phone.
      </Hint>
    </SectionCard>
  );
}

function Loading() {
  return (
    <Card className="aw-devs-loading" aria-busy="true" aria-label="Loading your devices">
      <div className="aw-devs-loading__head">
        <Skeleton width={44} height={44} radius={12} />
        <div className="aw-devs-loading__lines">
          <Skeleton width="46%" height={16} />
          <Skeleton width="72%" height={12} />
        </div>
      </div>
      <Skeleton width="100%" height={56} radius={12} />
      <Skeleton width="100%" height={56} radius={12} />
    </Card>
  );
}

function Failed({ message }: { message?: string }) {
  const api = useDevicesApi();
  const a = useAction();
  return (
    <SectionCard icon={CircleAlert} title="Couldn't load your devices" status={message || 'Something went wrong while loading them.'}>
      <Actions>
        <Button icon={RefreshCw} loading={a.busy === 'retry'} onClick={() => void a.run('retry', () => api.refresh())}>
          Try again
        </Button>
      </Actions>
      <ErrorLine>{a.error}</ErrorLine>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------------------------------------------

function Points() {
  return (
    <ul className="aw-devs-points">
      <li>
        <span className="aw-devs-points__icon" aria-hidden>
          <HardDrive />
        </span>
        <span>Your music stays on your devices. Nothing is uploaded.</span>
      </li>
      <li>
        <span className="aw-devs-points__icon" aria-hidden>
          <Lock />
        </span>
        <span>Encrypted, so only your devices can read your song list.</span>
      </li>
      <li>
        <span className="aw-devs-points__icon" aria-hidden>
          <BadgeCheck />
        </span>
        <span>You approve each new device from one you already use.</span>
      </li>
    </ul>
  );
}

function SetUp() {
  const api = useDevicesApi();
  const a = useAction();
  const setup = () =>
    a.run('setup', async () => {
      const { recoveryKey } = await api.setup();
      showRecoveryKey(recoveryKey, 'setup');
    });
  return (
    <SectionCard icon={MonitorSmartphone} tone="signal" title="Play your music on all your devices" status="Your computer's and phone's music, wherever you use Host-Caster.">
      <Points />
      <Actions>
        <Button variant="primary" icon={KeyRound} loading={a.busy === 'setup'} onClick={() => void setup()}>
          Set up on this device
        </Button>
      </Actions>
      <ErrorLine>{a.error}</ErrorLine>
      <Hint>You get a recovery key to keep somewhere safe. It connects a new device when none of your others is at hand.</Hint>
    </SectionCard>
  );
}

function Join({ state }: { state: DevicesState }) {
  const api = useDevicesApi();
  const a = useAction();
  const now = useNow();
  const { approved } = otherDevices(state);
  const names = approved.map((d) => d.name);
  return (
    <SectionCard
      icon={MonitorSmartphone}
      tone="signal"
      title="Connect this device"
      status={names.length ? `Your account uses Your devices on ${namesText(names)}.` : 'Your account already uses Your devices.'}
    >
      <p className="aw-devs-text">Connect, then approve this device on one of your others by checking that a code matches. Or use your recovery key.</p>
      <Actions>
        <Button variant="primary" icon={MonitorSmartphone} loading={a.busy === 'join'} onClick={() => void a.run('join', () => api.join())}>
          Connect this device
        </Button>
      </Actions>
      <ErrorLine>{a.error}</ErrorLine>
      {approved.length > 0 && (
        <div className="aw-devs-list aw-devs-list--quiet" aria-label="Your devices">
          {approved.map((d) => (
            <div key={d.id} className="aw-devs-row">
              <DeviceTile platform={d.platform} online={d.online} size="sm" />
              <div className="aw-devs-row__text">
                <p className="aw-devs-row__name aw-truncate">{d.name}</p>
                <p className="aw-devs-row__meta">
                  <Presence online={d.online}>{presenceText(d, now)}</Presence>
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------------------------------------------

function Pending({ state }: { state: DevicesState }) {
  const api = useDevicesApi();
  const a = useAction();
  const now = useNow();
  const [useKey, setUseKey] = useState(false);
  const [startOver, setStartOver] = useState(false);
  const { approved } = otherDevices(state);
  const online = approved.filter((d) => d.online);
  const pairing = state.pairing;
  const from = pairing ? (state.devices.find((d) => d.id === pairing.from)?.name ?? 'your other device') : undefined;
  return (
    <>
      <Card className="aw-devs-pending" data-testid="devices-pending" data-pairing={pairing?.stage ?? 'none'}>
        <div className="aw-devs-pending__top">
          <Badge tone="warm" dot="live">
            Waiting for approval
          </Badge>
        </div>
        {pairing?.stage === 'code' ? (
          <>
            <p className="aw-devs-pending__label" id="devs-code-label">
              Check this code shows on {from}
            </p>
            <ApprovalCode code={pairing.code} label={`Code shown on ${from}`} />
            <p className="aw-devs-pending__text">If it does, approve this device on {from}. If the codes differ, don't approve.</p>
          </>
        ) : pairing ? (
          <>
            <p className="aw-devs-pending__label">Connecting to {from}…</p>
            <ApprovalCode label="Code" />
            <p className="aw-devs-pending__text">The code shows here and on {from} in a moment.</p>
          </>
        ) : (
          <>
            <span className="aw-devs-pending__icon" aria-hidden>
              <MonitorSmartphone />
            </span>
            <p className="aw-devs-pending__text">
              Open Host-Caster on one of your devices to approve this one. Keep both online: a code shows on both. Or use your recovery key.
            </p>
          </>
        )}
        {state.pairingError && (
          <Note tone="warn" icon={CircleAlert}>
            {state.pairingError}
          </Note>
        )}
        {approved.length > 0 && !pairing && (
          <p className="aw-devs-pending__where">
            {online.length ? (
              <>
                <span className="aw-devs-inline-dot is-on" aria-hidden />
                {onlineNowText(online.map((d) => d.name))}
              </>
            ) : (
              <>Your devices: {approved.map((d) => `${d.name} (${presenceText(d, now).toLowerCase()})`).join(', ')}.</>
            )}
          </p>
        )}
        {!useKey && (
          <Actions>
            <Button icon={KeyRound} onClick={() => setUseKey(true)}>
              Use recovery key
            </Button>
            <Button variant="ghost" loading={a.busy === 'cancel'} onClick={() => void a.run('cancel', () => api.cancelJoin())}>
              Cancel request
            </Button>
          </Actions>
        )}
        <ErrorLine>{a.error}</ErrorLine>
        {useKey && <RecoveryKeyForm onCancel={() => setUseKey(false)} onStartOver={() => setStartOver(true)} />}
      </Card>
      <StartOverSheet open={startOver} onClose={() => setStartOver(false)} fromPending />
    </>
  );
}

/** This device held the account key and Your devices was reset (Start over, from here or elsewhere). */
function Reset({ state }: { state: DevicesState }) {
  const api = useDevicesApi();
  const a = useAction();
  const now = useNow();
  const from = state.resetBy ?? 'another device';
  return (
    <SectionCard icon={ShieldAlert} tone="warm" title="Your devices was reset" status={state.resetAt ? resetWhenText(state.resetAt, now) : undefined}>
      <div className="aw-devs-reset" data-testid="devices-reset">
        <p className="aw-devs-reset__warn" role="alert">
          Your devices was reset from {from}. If this wasn&apos;t you, change your password.
        </p>
        <p className="aw-devs-text">
          This device keeps its music, but it stays disconnected from your other devices until you connect it again here. Then approve it on one of your
          devices, or use the new recovery key.
        </p>
      </div>
      <Actions>
        <Button variant="primary" icon={MonitorSmartphone} loading={a.busy === 'join'} onClick={() => void a.run('join', () => api.join())}>
          Connect this device again
        </Button>
        <Button variant="ghost" icon={KeyRound} onClick={() => navigate('/settings/account')}>
          Change password
        </Button>
      </Actions>
      <ErrorLine>{a.error}</ErrorLine>
    </SectionCard>
  );
}

function RecoveryKeyForm({ onCancel, onStartOver }: { onCancel: () => void; onStartOver: () => void }) {
  const api = useDevicesApi();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const check = checkRecoveryKey(value);
    if (!check.ok) {
      setError(check.message);
      input.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api.recover(check.key);
      toast.success('This device is connected', 'It can play the music your devices share.');
    } catch (err) {
      setError(errorText(err));
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="aw-devs-rkform" onSubmit={(e) => void submit(e)} noValidate>
      <TextField
        ref={input}
        label="Recovery key"
        value={value}
        onChange={(v) => {
          setValue(v);
          if (error) setError(undefined);
        }}
        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        className="aw-devs-rkform__field"
        hint="24 letters and numbers. Dashes and spaces are fine."
        error={error}
      />
      <Actions>
        <Button variant="primary" type="submit" icon={KeyRound} loading={busy}>
          Connect with recovery key
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </Actions>
      <p className="aw-devs-lost">
        Lost your recovery key and every device that has the key?{' '}
        <button type="button" className="aw-devs-link" onClick={onStartOver}>
          Start over
        </button>
      </p>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------

function Ready({ state }: { state: DevicesState }) {
  const me = state.me;
  return (
    <>
      {me && <ThisDevice state={state} me={me} />}
      <OtherDevices state={state} />
      <RecoveryCard />
    </>
  );
}

function ThisDevice({ state, me }: { state: DevicesState; me: AccountDevice }) {
  const api = useDevicesApi();
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const serving = me.serves;
  const setServing = async (on: boolean) => {
    setBusy(true);
    try {
      await api.setServing(on);
      toast(on ? { tone: 'success', title: 'Sharing music from this device', description: 'Your other devices can play its songs now.' } : { title: 'Stopped sharing', description: 'Your other devices no longer see this device’s songs.' });
    } catch (err) {
      toast.error(on ? "Couldn't start sharing" : "Couldn't stop sharing", errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="aw-devs-me" data-testid="this-device">
      <div className="aw-devs-me__head">
        <DeviceTile platform={me.platform} online={state.connected} size="lg" tone="signal" />
        <div className="aw-devs-me__titles">
          <p className="aw-devs-me__eyebrow">This device</p>
          <h3 className="aw-devs-me__name aw-truncate">{me.name}</h3>
          <p className="aw-devs-me__meta">
            {PLATFORM_LABEL[me.platform]} · <Presence online={state.connected}>{state.connected ? 'Connected' : 'Connecting…'}</Presence>
          </p>
        </div>
        <IconButton icon={Pencil} label="Rename this device" variant="solid" size="sm" onClick={() => setRenaming(true)} />
      </div>
      {state.canServe ? (
        <div className="aw-devs-me__share">
          <Toggle label="Share music from this device" description={servesNote(me.platform)} checked={serving} disabled={busy} onChange={(on) => void setServing(on)} />
          {serving && (
            <p className="aw-devs-me__stat" aria-live="polite">
              {state.sharedSongs ? `Sharing ${songsText(state.sharedSongs)}` : 'Getting your song list ready…'}
              {state.activeStreams > 0 && (
                <span className="aw-devs-me__live">
                  <Presence online>{state.activeStreams === 1 ? 'Playing on another device now' : `${state.activeStreams} songs playing on your other devices`}</Presence>
                </span>
              )}
            </p>
          )}
        </div>
      ) : (
        <Hint icon={MonitorSmartphone}>{servesNote('web')}</Hint>
      )}
      <ModelsShare />
      <RenameSheet device={renaming ? me : undefined} onClose={() => setRenaming(false)} self />
    </Card>
  );
}

function OtherDevices({ state }: { state: DevicesState }) {
  const now = useNow();
  const { pending, approved } = otherDevices(state);
  const [renaming, setRenaming] = useState<AccountDevice>();
  const [removing, setRemoving] = useState<AccountDevice>();
  const server = serverLibraryAvailable();
  const empty = !pending.length && !approved.length;
  return (
    <section className="aw-devs-section" aria-labelledby="devs-others">
      <div className="aw-devs-section__head">
        <h3 className="aw-devs-section__title" id="devs-others">
          Your other devices
        </h3>
        {approved.length > 0 && (
          <span className="aw-devs-section__count">
            {approved.filter((d) => d.online).length} of {approved.length} online
          </span>
        )}
      </div>
      {pending.map((d) => (
        <PendingAsk key={d.id} device={d} now={now} />
      ))}
      {(approved.length > 0 || server) && (
        <div className="aw-devs-list" role="list" aria-label="Your other devices">
          {approved.map((d) => (
            <DeviceRow key={d.id} device={d} now={now} onRename={() => setRenaming(d)} onRemove={() => setRemoving(d)} />
          ))}
          {server && <ServerLibraryRow />}
        </div>
      )}
      {empty && (
        <div className="aw-devs-empty">
          <span className="aw-devs-empty__icon" aria-hidden>
            <MonitorSmartphone />
          </span>
          <p className="aw-devs-empty__title">No other devices yet</p>
          <p className="aw-devs-empty__text">
            Sign in to Host-Caster on your computer or phone with this account. Then open Settings, Your devices, and tap Connect this device.
          </p>
        </div>
      )}
      <RenameSheet device={renaming} onClose={() => setRenaming(undefined)} />
      <RemoveSheet device={removing} onClose={() => setRemoving(undefined)} />
    </section>
  );
}

function DeviceRow({ device: d, now, onRename, onRemove }: { device: AccountDevice; now: number; onRename: () => void; onRemove: () => void }) {
  const [menu, setMenu] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const items: MenuItem[] = [
    { icon: Library, label: 'Show its music', onSelect: () => navigate(`/library/devices/${d.id}`), hidden: !d.serves },
    { icon: Pencil, label: 'Rename', onSelect: onRename },
    { icon: Trash2, label: 'Remove', onSelect: onRemove, danger: true },
  ];
  return (
    <div className="aw-devs-row" role="listitem" data-testid="device-row">
      <DeviceTile platform={d.platform} online={d.online} />
      <div className="aw-devs-row__text">
        <p className="aw-devs-row__name aw-truncate">{d.name}</p>
        <p className="aw-devs-row__meta">
          <Presence online={d.online}>{presenceText(d, now)}</Presence>
          <span className="aw-devs-row__sep" aria-hidden>
            ·
          </span>
          <span className={cx('aw-devs-row__shares', !d.serves && 'is-off')}>{sharesText(d)}</span>
        </p>
      </div>
      <IconButton
        ref={anchor}
        icon={Ellipsis}
        size="sm"
        label={`More for ${d.name}`}
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu((m) => !m)}
      />
      <ActionMenu
        open={menu}
        onClose={() => setMenu(false)}
        anchor={anchor.current}
        items={items}
        label={d.name}
        header={
          <div className="aw-devs-menuhead">
            <DeviceTile platform={d.platform} online={d.online} size="sm" />
            <div>
              <p className="aw-devs-row__name">{d.name}</p>
              <p className="aw-devs-row__meta">{presenceText(d, now)}</p>
            </div>
          </div>
        }
      />
    </div>
  );
}

function ServerLibraryRow() {
  return (
    <a
      href="#/library?source=server"
      className="aw-devs-row aw-devs-row--link"
      role="listitem"
      onClick={(e) => {
        e.preventDefault();
        navigate('/library?source=server');
      }}
    >
      <span className="aw-devs-tile aw-devs-tile--md" aria-hidden>
        <Server />
        <span className="aw-devs-dot is-on" />
      </span>
      <div className="aw-devs-row__text">
        <p className="aw-devs-row__name">This server's library, always on</p>
        <p className="aw-devs-row__meta">The music folder of your Host-Caster server</p>
      </div>
    </a>
  );
}

function PendingAsk({ device: d, now }: { device: AccountDevice; now: number }) {
  const api = useDevicesApi();
  const a = useAction();
  const { approval, retry } = useApproval(d);
  const ready = canApprove(approval);
  return (
    <div className="aw-devs-ask-row" data-testid="pending-device" data-stage={approval?.stage ?? 'connecting'}>
      <div className="aw-devs-ask-row__head">
        <DeviceTile platform={d.platform} online={d.online} size="md" tone="pending" />
        <div className="aw-devs-row__text">
          <p className="aw-devs-row__name aw-truncate">{d.name} wants to join</p>
          <p className="aw-devs-row__meta">
            {PLATFORM_LABEL[d.platform]} · {askedText(d.requestedAt, now)}
          </p>
        </div>
      </div>
      <div className="aw-devs-ask-row__code">
        <ApprovalCheck device={d} approval={approval} onRetry={retry} size="md" />
      </div>
      <ErrorLine>{a.error}</ErrorLine>
      <div className="aw-devs-ask-row__actions">
        <Button
          variant="ghost"
          size="sm"
          icon={X}
          disabled={Boolean(a.busy)}
          loading={a.busy === 'deny'}
          onClick={() =>
            void a.run('deny', async () => {
              await api.deny(d.id);
              toast({ title: `${d.name} was not approved`, description: 'Its request is gone. It can ask again.' });
            })
          }
        >
          Deny
        </Button>
        {ready && (
          <Button
            variant="primary"
            size="sm"
            disabled={Boolean(a.busy)}
            loading={a.busy === 'approve'}
            onClick={() =>
              void a.run('approve', async () => {
                await api.approve(d.id);
                toast.success(`${d.name} can play your music now`, 'It has the key to your devices.');
              })
            }
          >
            Approve
          </Button>
        )}
      </div>
    </div>
  );
}

function RecoveryCard() {
  const api = useDevicesApi();
  const [confirmNew, setConfirmNew] = useState(false);
  const [startOver, setStartOver] = useState(false);
  return (
    <SectionCard icon={KeyRound} title="Recovery key" status="Connects a new device when none of your others is at hand.">
      <Actions>
        <Button icon={RotateCcw} onClick={() => setConfirmNew(true)}>
          New recovery key
        </Button>
        <Button variant="ghost" className="aw-devs-danger-text" onClick={() => setStartOver(true)}>
          Start over
        </Button>
      </Actions>
      <ConfirmSheet
        open={confirmNew}
        onClose={() => setConfirmNew(false)}
        title="Make a new recovery key?"
        description="Your current recovery key stops working. You see the new one once, to save it."
        confirmLabel="Make a new key"
        onConfirm={async () => {
          try {
            const key = await api.newRecoveryKey();
            setConfirmNew(false);
            showRecoveryKey(key, 'new');
          } catch (err) {
            toast.error("Couldn't make a new recovery key", errorText(err));
          }
        }}
      />
      <StartOverSheet open={startOver} onClose={() => setStartOver(false)} />
    </SectionCard>
  );
}

function StartOverSheet({ open, onClose, fromPending }: { open: boolean; onClose: () => void; fromPending?: boolean }) {
  const api = useDevicesApi();
  return (
    <ConfirmSheet
      open={open}
      onClose={onClose}
      title="Start over with a new key?"
      description={
        fromPending
          ? 'This device makes a new key for your account. Every other device then has to be approved again. Your music files are not touched.'
          : 'Your devices get a new key. Every other device has to be approved again, and their song lists are gone until they share again. Your music files are not touched.'
      }
      confirmLabel="Start over"
      danger
      onConfirm={async () => {
        try {
          const { recoveryKey } = await api.resetKey();
          onClose();
          showRecoveryKey(recoveryKey, 'start-over');
        } catch (err) {
          toast.error("Couldn't start over", errorText(err));
        }
      }}
    >
      <Hint icon={ShieldAlert}>Use this when you lost your recovery key and no device has the key, or when you think someone else has it.</Hint>
    </ConfirmSheet>
  );
}

function RenameSheet({ device, onClose, self }: { device?: AccountDevice; onClose: () => void; self?: boolean }) {
  const api = useDevicesApi();
  const [name, setName] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<AccountDevice>();
  useEffect(() => {
    if (device) {
      setShown(device);
      setName(device.name);
      setError(undefined);
    }
  }, [device]);
  const save = async () => {
    const clean = name.trim();
    if (!clean) return setError('Give it a name.');
    if (clean.length > 60) return setError('Use 60 characters or fewer.');
    if (!shown) return;
    if (clean === shown.name) return onClose();
    setBusy(true);
    setError(undefined);
    try {
      await api.rename(shown.id, clean);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={Boolean(device)}
      onClose={() => !busy && onClose()}
      size="sm"
      title={self ? 'Rename this device' : `Rename ${shown?.name ?? 'device'}`}
      description="Your devices show this name, for example in “On Living room PC”."
      footer={
        <div className="aw-acct-sheet-actions">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            Save
          </Button>
        </div>
      }
    >
      <form
        className="aw-form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <TextField label="Name" value={name} onChange={setName} maxLength={60} error={error} data-autofocus autoComplete="off" />
      </form>
    </Sheet>
  );
}

function RemoveSheet({ device, onClose }: { device?: AccountDevice; onClose: () => void }) {
  const api = useDevicesApi();
  const [shown, setShown] = useState<AccountDevice>();
  useEffect(() => {
    if (device) setShown(device);
  }, [device]);
  return (
    <ConfirmSheet
      open={Boolean(device)}
      onClose={onClose}
      title={`Remove ${shown?.name ?? 'this device'}?`}
      description={`${shown?.name ?? 'It'} will no longer play your music or share its own. To use it again, connect it and approve it.`}
      confirmLabel="Remove"
      danger
      onConfirm={async () => {
        if (!shown) return;
        try {
          await api.remove(shown.id);
          onClose();
          toast({ title: `Removed ${shown.name}`, description: 'Its songs are gone from your other devices.' });
        } catch (err) {
          toast.error(`Couldn't remove ${shown.name}`, errorText(err));
        }
      }}
    />
  );
}
