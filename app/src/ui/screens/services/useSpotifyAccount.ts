import { useEffect, useState } from 'react';
import { spotifyAccount, type SpotifyAccount } from '@/core/services/spotify';
import { bindLive } from '@/state/live';

/** This device's Spotify sign-in, live. undefined until it was read (a moment after the first render). */
export function useSpotifyAccount(): SpotifyAccount | undefined {
  const [account, setAccount] = useState<SpotifyAccount>();
  useEffect(() => bindLive(spotifyAccount, setAccount), []);
  return account;
}
