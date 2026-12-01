// Your devices, the desktop app's bridge (page side). The media element plays app://host-caster/_remote/<device>/<song>;
// the main process (desktop/main/remoteStream.js) turns each range request into hostcasterDesktop.remote.onRequest,
// and the page answers head / chunk (Uint8Array over IPC) / end / fail. consumed and cancel come back as the media
// element reads or lets go (a seek, the next song).
import { DESKTOP_REMOTE_PATH, desktopRemote } from '../../native/desktop';
import type { DesktopRemoteBridge, RangeSink } from '../types';
import type { RangeHandler } from './sw';

/** The address the media element plays a remote song from in the desktop app. */
export function desktopRemoteUrl(deviceId: string, songId: string): string {
  return `${location.origin}${DESKTOP_REMOTE_PATH}${encodeURIComponent(deviceId)}/${encodeURIComponent(songId)}`;
}

export function desktopBridgeAvailable(bridge: DesktopRemoteBridge | undefined = desktopRemote()): boolean {
  return Boolean(bridge);
}

interface Live {
  ctrl: AbortController;
  consumed?: (bytes: number) => void;
}

let stopCurrent: (() => void) | undefined;

/** Answers the main process's range requests with `handle` (once; again replaces the last one). */
export function startDesktopBridge(handle: RangeHandler, bridge: DesktopRemoteBridge | undefined = desktopRemote()): (() => void) | undefined {
  if (!bridge) return undefined;
  stopCurrent?.();
  const live = new Map<string, Live>();
  const offRequest = bridge.onRequest((r) => {
    const entry: Live = { ctrl: new AbortController() };
    live.set(r.req, entry);
    let done = false;
    const finish = () => {
      done = true;
      if (live.get(r.req) === entry) live.delete(r.req);
    };
    const sink: RangeSink = {
      head: (h) => {
        if (!done) bridge.head(r.req, h);
      },
      chunk: (bytes) => {
        if (!done) bridge.chunk(r.req, bytes);
      },
      end: () => {
        if (done) return;
        bridge.end(r.req);
        finish();
      },
      fail: (code, message) => {
        if (done) return;
        bridge.fail(r.req, code, message);
        finish();
      },
      onConsumed: (cb) => {
        entry.consumed = cb;
      },
    };
    handle(r, sink, entry.ctrl.signal)
      .catch((err: unknown) => sink.fail('read_failed', err instanceof Error ? err.message : String(err)))
      .finally(finish);
  });
  const offConsumed = bridge.onConsumed(({ req, bytes }) => live.get(req)?.consumed?.(bytes));
  const offCancel = bridge.onCancel(({ req }) => {
    const entry = live.get(req);
    if (!entry) return;
    live.delete(req);
    entry.ctrl.abort();
  });
  const stop = () => {
    offRequest();
    offConsumed();
    offCancel();
    for (const e of live.values()) e.ctrl.abort();
    live.clear();
    if (stopCurrent === stop) stopCurrent = undefined;
  };
  stopCurrent = stop;
  return stop;
}
