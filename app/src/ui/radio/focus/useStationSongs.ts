// The station's own songs (as it plays them, without its focus) for the "Play only an artist or album" search.
import { useEffect, useState } from 'react';
import { stationQueue } from '@/core/radio/queue';
import type { Station, Track } from '@/core/types';

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; songs: Promise<Track[]> }>();

function load(station: Station): Promise<Track[]> {
  const hit = cache.get(station.id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.songs;
  const songs = stationQueue(station, Math.random, null)
    .then((q) => (q.live || q.anyApp ? [] : q.tracks))
    .catch(() => [] as Track[]);
  cache.set(station.id, { at: Date.now(), songs });
  return songs;
}

/** undefined while loading; read only once `enabled` (the search was opened). */
export function useStationSongs(station: Station | undefined, enabled: boolean): Track[] | undefined {
  const [songs, setSongs] = useState<{ id: string; list: Track[] }>();
  useEffect(() => {
    if (!station || !enabled) return;
    let live = true;
    void load(station).then((list) => live && setSongs({ id: station.id, list }));
    return () => {
      live = false;
    };
  }, [station, enabled]);
  return songs && songs.id === station?.id ? songs.list : undefined;
}
