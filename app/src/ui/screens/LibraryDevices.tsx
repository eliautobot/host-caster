// Library > Your devices (#/library/devices): the account's other devices and the server's library; tap one for its
// songs. Owner: UI builder (ui/devices).
import { useMemo } from 'react';
import { ChevronRight, MonitorSmartphone, Server, Settings2 } from 'lucide-react';
import { serverLibraryAvailable } from '@/core/library';
import type { AccountDevice, DevicesState } from '@/core/devices/types';
import { useLibrary } from '@/state/library';
import { navigate } from '@/state/router';
import { Button, EmptyState, IconButton, Skeleton } from '../components';
import { Page } from '../layout/Page';
import { DeviceTile, Presence } from '../devices/parts';
import { useDevicesState } from '../devices/source';
import { useNow } from '../devices/useNow';
import { isRemoteTrack, musicDevices, otherDevices, PLATFORM_LABEL, presenceText, remoteDeviceId, sharesText, songsText } from '../devices/view';
import type { ScreenProps } from '.';
import '../devices/devices.css';

export default function LibraryDevices(_: ScreenProps) {
  const state = useDevicesState();
  const tracks = useLibrary((s) => s.tracks);
  const now = useNow();
  // browsers only play: the list is the computers and phones that can share
  const approved = musicDevices(otherDevices(state).approved);
  const server = serverLibraryAvailable();
  // songs of each device that are in this library now (pulled from its catalog)
  const here = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of tracks) {
      if (!isRemoteTrack(t)) continue;
      const id = remoteDeviceId(t.ref);
      if (id) m.set(id, (m.get(id) ?? 0) + 1);
    }
    return m;
  }, [tracks]);
  const online = approved.filter((d) => d.online);
  const subtitle =
    state.phase === 'ready' && approved.length
      ? `${online.length} of ${approved.length} online · ${songsText(approved.reduce((n, d) => n + (d.serves ? (here.get(d.id) ?? d.catalog?.count ?? 0) : 0), 0))}`
      : 'Music on your other devices';

  return (
    <Page
      back="/library"
      title="Your devices"
      subtitle={subtitle}
      actions={<IconButton icon={Settings2} label="Manage your devices" variant="solid" onClick={() => navigate('/settings/devices')} />}
    >
      {state.phase === 'loading' ? (
        <div className="aw-devs-grid" aria-busy="true">
          <Skeleton height={88} radius={16} />
          <Skeleton height={88} radius={16} />
        </div>
      ) : state.phase !== 'ready' ? (
        <NotReady state={state} />
      ) : (
        <>
          {approved.length || server ? (
            <div className="aw-devs-grid" role="list" aria-label="Your devices">
              {approved.map((d) => (
                <DeviceCard key={d.id} device={d} songs={here.get(d.id)} now={now} />
              ))}
              {server && (
                <a
                  href="#/library?source=server"
                  className="aw-devs-card"
                  role="listitem"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate('/library?source=server');
                  }}
                >
                  <span className="aw-devs-tile aw-devs-tile--lg" aria-hidden>
                    <Server />
                    <span className="aw-devs-dot is-on" />
                  </span>
                  <span className="aw-devs-card__text">
                    <span className="aw-devs-card__name">This server's library, always on</span>
                    <span className="aw-devs-card__meta">The music folder of your Host-Caster server</span>
                  </span>
                  <ChevronRight className="aw-devs-card__chev" aria-hidden />
                </a>
              )}
            </div>
          ) : null}
          {!approved.length && (
            <EmptyState
              icon={MonitorSmartphone}
              title="No computer or phone connected yet"
              description="Sign in to the Host-Caster app on your computer or Android phone with this account, connect it in Settings, Your devices, and turn on Share music from this device. Its music shows up here."
              actions={<Button onClick={() => navigate('/settings/devices')}>Open Your devices</Button>}
            />
          )}
        </>
      )}
    </Page>
  );
}

function DeviceCard({ device: d, songs, now }: { device: AccountDevice; songs?: number; now: number }) {
  const to = `/library/devices/${d.id}`;
  const count = d.serves ? (songs ?? d.catalog?.count) : undefined;
  return (
    <a
      href={`#${to}`}
      className="aw-devs-card"
      role="listitem"
      data-testid="library-device"
      aria-label={`${d.name}, ${PLATFORM_LABEL[d.platform]}, ${presenceText(d, now)}, ${count !== undefined ? songsText(count) : 'not sharing'}`}
      onClick={(e) => {
        e.preventDefault();
        navigate(to);
      }}
    >
      <DeviceTile platform={d.platform} online={d.online} size="lg" />
      <span className="aw-devs-card__text">
        <span className="aw-devs-card__name aw-truncate">{d.name}</span>
        <span className="aw-devs-card__meta">
          <Presence online={d.online}>{presenceText(d, now)}</Presence>
        </span>
        <span className="aw-devs-card__songs">{count !== undefined ? songsText(count) : sharesText(d)}</span>
      </span>
      <ChevronRight className="aw-devs-card__chev" aria-hidden />
    </a>
  );
}

function NotReady({ state }: { state: DevicesState }) {
  if (state.phase === 'signed-out') {
    return (
      <EmptyState
        icon={MonitorSmartphone}
        title="Sign in to use Your devices"
        description="Computers and phones signed in to the same account can play each other's music."
        actions={
          <Button variant="primary" onClick={() => navigate('/sign-in')}>
            Sign in
          </Button>
        }
      />
    );
  }
  if (state.phase === 'unsupported') {
    return <EmptyState icon={MonitorSmartphone} title="Your devices can't run here" description="It needs a secure (https) address and a browser that can make direct connections." />;
  }
  const pending = state.phase === 'pending';
  return (
    <EmptyState
      icon={MonitorSmartphone}
      title={pending ? 'Waiting for approval' : state.phase === 'error' ? "Couldn't load your devices" : 'Play music from your other devices'}
      description={
        pending
          ? 'Approve this device on one of your devices, or use your recovery key.'
          : state.phase === 'error'
            ? (state.error ?? 'Something went wrong while loading them.')
            : 'Set up Your devices to play the music on your computer and phone here.'
      }
      actions={
        <Button variant="primary" onClick={() => navigate('/settings/devices')}>
          Open Your devices
        </Button>
      }
    />
  );
}
