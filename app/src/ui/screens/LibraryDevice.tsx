// Library > Your devices > a device (#/library/devices/:id): that device's songs (remote tracks), with Play all,
// Shuffle, search and albums/artists like Library. Offline: the songs stay listed, dimmed, and do not start.
import { useDeferredValue, useMemo, useState } from 'react';
import { CloudOff, Disc3, MonitorSmartphone, Music2, Play, Search, Shuffle, UserRound } from 'lucide-react';
import { groupAlbums, groupArtists, matchesName, searchTracks, sortTracks, type TrackSort } from '@/core/library';
import { useLibrary } from '@/state/library';
import { navigate } from '@/state/router';
import { Button, EmptyState, Select, Skeleton, Tabs, TextField } from '../components';
import { useIsDesktop } from '../hooks/useMediaQuery';
import { Page } from '../layout/Page';
import { AlbumCard, ArtistCard } from '../library/cards';
import { playTracks } from '../library/play';
import { TrackList } from '../library/TrackList';
import { DeviceTile, Presence } from '../devices/parts';
import { useDevicesApi, useDevicesState } from '../devices/source';
import { useNow } from '../devices/useNow';
import { isRemoteTrack, offlineText, PLATFORM_LABEL, platformServes, presenceText, remoteDeviceId, songsText } from '../devices/view';
import type { ScreenProps } from '.';
import '../devices/devices.css';
import './Library.css';

type Tab = 'songs' | 'albums' | 'artists';

const TABS = [
  { value: 'songs', label: 'Songs', icon: Music2 },
  { value: 'albums', label: 'Albums', icon: Disc3 },
  { value: 'artists', label: 'Artists', icon: UserRound },
] as const satisfies { value: Tab; label: string; icon: unknown }[];

const SORTS: { value: TrackSort; label: string }[] = [
  { value: 'artist', label: 'Artist' },
  { value: 'title', label: 'Title' },
  { value: 'album', label: 'Album' },
  { value: 'added', label: 'Date added' },
  { value: 'plays', label: 'Most played' },
];

export default function LibraryDevice({ params, query }: ScreenProps) {
  const id = params.id ?? '';
  const desktop = useIsDesktop();
  const state = useDevicesState();
  const api = useDevicesApi();
  const now = useNow();
  const { tracks, ready } = useLibrary();
  const tab: Tab = TABS.some((t) => t.value === query.tab) ? (query.tab as Tab) : 'songs';
  const setTab = (t: Tab) => navigate(t === 'songs' ? `/library/devices/${id}` : `/library/devices/${id}?tab=${t}`, { replace: true });
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<TrackSort>('artist');

  const device = state.devices.find((d) => d.id === id);
  const name = device?.name ?? api.deviceName(id) ?? 'This device';
  const mine = useMemo(() => tracks.filter((t) => isRemoteTrack(t) && remoteDeviceId(t.ref) === id), [tracks, id]);
  // the field shows each key at once; the lists follow and only filter what is sorted and grouped once (Library.tsx)
  const found = useDeferredValue(q);
  const sorted = useMemo(() => sortTracks(mine, sort), [mine, sort]);
  const songs = useMemo(() => searchTracks(sorted, found), [sorted, found]);
  const allAlbums = useMemo(() => groupAlbums(mine), [mine]);
  const allArtists = useMemo(() => groupArtists(mine), [mine]);
  const albums = useMemo(() => allAlbums.filter((a) => !found || matchesName(`${a.title} ${a.artist}`, found)), [allAlbums, found]);
  const artists = useMemo(() => allArtists.filter((a) => !found || matchesName(a.name, found)), [allArtists, found]);
  const offline = device ? !device.online : !api.isOnline(id);
  const playsOnly = device ? !platformServes(device.platform) : false;
  const loading = state.phase === 'loading' || !ready;

  if (!loading && state.phase === 'ready' && !device && !mine.length) {
    return (
      <Page back="/library/devices" title="Your devices">
        <EmptyState
          icon={MonitorSmartphone}
          title="This device is not in Your devices"
          description="It was removed, or it belongs to another account."
          actions={<Button onClick={() => navigate('/library/devices')}>Show your devices</Button>}
        />
      </Page>
    );
  }

  const subtitle = [device ? presenceText(device, now) : undefined, songsText(mine.length)].filter(Boolean).join(' · ');
  const from = `${name}`;
  const to = `/library/devices/${id}`;

  return (
    <Page
      back="/library/devices"
      eyebrow={device ? PLATFORM_LABEL[device.platform] : 'Your devices'}
      title={name}
      subtitle={
        device ? (
          <span className="aw-devs-pagesub">
            <Presence online={device.online}>{presenceText(device, now)}</Presence>
            <span aria-hidden>·</span>
            <span>{songsText(mine.length)}</span>
          </span>
        ) : (
          subtitle
        )
      }
      actions={
        device && desktop ? (
          <span className="aw-devs-pagetile">
            <DeviceTile platform={device.platform} online={device.online} size="lg" />
          </span>
        ) : undefined
      }
    >
      {offline && (device || mine.length > 0) && (
        <div className="aw-devs-offline" role="status" data-testid="device-offline">
          <CloudOff aria-hidden />
          <p>
            <b>{offlineText({ name })}.</b> Its songs play again when Host-Caster runs on it.
          </p>
        </div>
      )}

      {loading ? (
        <div className="aw-devs-loadlist" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} height={52} radius={12} />
          ))}
        </div>
      ) : !mine.length ? (
        <EmptyState
          icon={Music2}
          title={device && !device.serves ? (playsOnly ? `${name} only plays music` : `${name} is not sharing its music`) : 'No songs yet'}
          description={
            device && !device.serves
              ? playsOnly
                ? 'Browsers play music from your devices but do not share their own.'
                : `Turn on Share music from this device in Host-Caster on ${name}, in Settings, Your devices.`
              : `${name}'s songs show up here once its song list arrives.`
          }
        />
      ) : (
        <>
          <div className="aw-library__toolbar">
            <Tabs items={[...TABS]} value={tab} onChange={setTab} label={`${name} sections`} />
            <TextField
              id="devs-search"
              icon={Search}
              placeholder={`Search ${name}`}
              value={q}
              onChange={setQ}
              aria-label={`Search ${name}`}
              className="aw-library__search aw-devs-search"
              type="search"
            />
          </div>

          {tab === 'songs' && (
            <section aria-label="Songs">
              <div className="aw-library__listbar">
                <Button
                  variant="primary"
                  size="sm"
                  icon={Play}
                  disabled={!songs.length || offline}
                  onClick={() => void playTracks(songs, 0, { shuffle: false, from, to })}
                >
                  Play all
                </Button>
                <Button size="sm" icon={Shuffle} disabled={songs.length < 2 || offline} onClick={() => void playTracks(songs, 0, { shuffle: true, from, to })}>
                  Shuffle
                </Button>
                <span className="aw-library__count">{songsText(songs.length)}</span>
                <Select value={sort} options={SORTS} onChange={setSort} aria-label="Sort songs" className="aw-library__sort" />
              </div>
              <TrackList
                tracks={songs}
                from={from}
                to={to}
                label={`Songs on ${name}`}
                empty={<EmptyState size="compact" icon={Search} title="No songs match" description="Try another word." />}
              />
            </section>
          )}

          {tab === 'albums' &&
            (albums.length ? (
              <div className="aw-tiles">
                {albums.map((a) => (
                  <AlbumCard key={a.id} album={a} />
                ))}
              </div>
            ) : (
              <EmptyState size="compact" icon={Disc3} title={found ? 'No albums match' : 'No albums'} />
            ))}

          {tab === 'artists' &&
            (artists.length ? (
              <div className="aw-tiles">
                {artists.map((a) => (
                  <ArtistCard key={a.id} artist={a} />
                ))}
              </div>
            ) : (
              <EmptyState size="compact" icon={UserRound} title={found ? 'No artists match' : 'No artists'} />
            ))}
        </>
      )}
    </Page>
  );
}
