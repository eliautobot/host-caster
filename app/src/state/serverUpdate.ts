// Server updates for the owner of a self-hosted server (core/api/serverUpdate.ts): what the server last heard from
// GitHub, Check now, and the Home notice put away for one version (kept on this device). Only the owner asks.
import { create } from 'zustand';
import { api, ApiError } from '@/core/api';
import { isServerOwner, serverUpdate, type ServerUpdate } from '@/core/api/serverUpdate';

const DISMISS_KEY = 'hostcaster.serverUpdate.dismissed';
/** Home asks again after this long (Settings asks every time it opens) */
const FRESH_MS = 60 * 60_000;

interface ServerUpdateStore {
  info?: ServerUpdate;
  /** whose answer it is (server address and account): another sign-in asks again */
  key: string;
  /** when info came */
  at: number;
  loading: boolean;
  checking: boolean;
  /** the version whose Home notice was put away */
  dismissed: string;
}

function readDismissed(): string {
  try {
    return localStorage.getItem(DISMISS_KEY) ?? '';
  } catch {
    return '';
  }
}

export const useServerUpdate = create<ServerUpdateStore>(() => ({ key: '', at: 0, loading: false, checking: false, dismissed: readDismissed() }));

/** Reads the server's last answer (the owner only; anyone else: nothing). `force` skips the hour of quiet. */
/** whose answer would come now: the server address and the signed-in account */
export const whose = (): string => `${api.baseUrl}|${api.session?.user.id ?? ''}`;

/** The kept answer when it is for `key` (an answer for another account or server is none). */
export const infoFor = (s: Pick<ServerUpdateStore, 'info' | 'key'>, key: string): ServerUpdate | undefined => (s.key === key ? s.info : undefined);

/** The answer for the account signed in now. */
export const useServerUpdateInfo = (): ServerUpdate | undefined => useServerUpdate((s) => infoFor(s, whose()));

export async function loadServerUpdate(force = false): Promise<void> {
  const s = useServerUpdate.getState();
  const key = whose();
  if (!isServerOwner() || s.loading || (!force && s.info && s.key === key && Date.now() - s.at < FRESH_MS)) return;
  useServerUpdate.setState({ loading: true });
  try {
    useServerUpdate.setState({ info: await serverUpdate.get(), key, at: Date.now() });
  } catch {
    // quiet: no server, or this account is not the owner after all; the next visit asks again
  } finally {
    useServerUpdate.setState({ loading: false });
  }
}

/** Check now: asks GitHub through the server. Returns a short problem to show, or undefined when it answered. */
export async function checkServerUpdateNow(): Promise<string | undefined> {
  useServerUpdate.setState({ checking: true });
  try {
    const info = await serverUpdate.check();
    useServerUpdate.setState({ info, key: whose(), at: Date.now() });
    return info.error;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 429 || err.status === 409)) return err.message;
    return 'The server did not answer. Try again in a moment.';
  } finally {
    useServerUpdate.setState({ checking: false });
  }
}

/** Puts the Home notice away until a newer version is out. */
export function dismissServerUpdate(version: string): void {
  try {
    localStorage.setItem(DISMISS_KEY, version);
  } catch {
    // private mode: put away for this session only
  }
  useServerUpdate.setState({ dismissed: version });
}
