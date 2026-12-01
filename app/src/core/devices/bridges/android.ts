// Your devices, the Android app's bridge (page side). DeviceMusicStream also answers
// /_hostcaster_remote_/<token>/<deviceId>/<songId> on the app's own origin through RemoteStream and the plugin
// HostCasterRemote: it emits `request` {req, song, start, end}, waits up to 30 s for head(), then plays what chunk()
// (base64) writes into the response's pipe; it emits `consumed` {req, bytes} every 256 KB written and `cancel` {req}
// when the WebView lets go of the stream. status() gives the path base with the per-launch token.
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { hasPlugin } from '../../native/platform';
import type { RangeHead, RangeRequest, RangeSink } from '../types';
import type { RangeHandler } from './sw';

/** ok false: the request is over on the native side (the WebView let go, or it broke) */
type Done = { ok?: boolean } | void;

export interface HostCasterRemotePlugin {
  status(): Promise<{ base: string }>;
  head(o: { req: string } & RangeHead): Promise<Done>;
  chunk(o: { req: string; data: string }): Promise<Done>;
  end(o: { req: string }): Promise<Done>;
  fail(o: { req: string; code: string; message: string }): Promise<Done>;
  deviceName?(): Promise<{ name: string }>;
  addListener(event: 'request', cb: (r: RangeRequest) => void): Promise<PluginListenerHandle>;
  addListener(event: 'consumed', cb: (e: { req: string; bytes: number }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'cancel', cb: (e: { req: string }) => void): Promise<PluginListenerHandle>;
}

export const PLUGIN = 'HostCasterRemote';
let plugin: HostCasterRemotePlugin | undefined;
const native = (): HostCasterRemotePlugin | undefined => {
  if (!hasPlugin(PLUGIN)) return undefined;
  plugin ??= registerPlugin<HostCasterRemotePlugin>(PLUGIN);
  return plugin;
};

export function androidBridgeAvailable(): boolean {
  return Boolean(native());
}

let base: Promise<string> | undefined;

/** The address the media element plays a remote song from in the Android app. */
export async function androidRemoteUrl(deviceId: string, songId: string, p: HostCasterRemotePlugin | undefined = native()): Promise<string> {
  if (!p) throw new Error('This app cannot play songs from your devices yet');
  base ??= p.status().then(
    (s) => s.base,
    (err: unknown) => {
      base = undefined;
      throw err;
    },
  );
  return `${location.origin}${await base}${encodeURIComponent(deviceId)}/${encodeURIComponent(songId)}`;
}

/** Standard base64 (the plugin decodes it with android.util.Base64). */
export function toBase64(bytes: Uint8Array): string {
  const STEP = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += STEP) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP) as unknown as number[]);
  return btoa(bin);
}

interface Live {
  ctrl: AbortController;
  consumed?: (bytes: number) => void;
}

let stopCurrent: (() => void) | undefined;

/** Answers the plugin's range requests with `handle` (once; again replaces the last one). */
export function startAndroidBridge(handle: RangeHandler, p: HostCasterRemotePlugin | undefined = native()): (() => void) | undefined {
  if (!p) return undefined;
  stopCurrent?.();
  const live = new Map<string, Live>();
  const handles: Promise<PluginListenerHandle>[] = [];
  handles.push(
    p.addListener('request', (r) => {
      const entry: Live = { ctrl: new AbortController() };
      live.set(r.req, entry);
      let done = false;
      const finish = () => {
        done = true;
        if (live.get(r.req) === entry) live.delete(r.req);
      };
      const over = (x: Done) => Boolean(x && typeof x === 'object' && x.ok === false);
      const sink: RangeSink = {
        head: (h) => {
          if (done) return;
          void p.head({ req: r.req, ...h }).then(
            (x) => over(x) && entry.ctrl.abort(),
            () => entry.ctrl.abort(),
          );
        },
        // the plugin queues chunks per request; waiting for each keeps them in order. ok false: nobody reads any more
        chunk: async (bytes) => {
          if (done) return;
          if (over(await p.chunk({ req: r.req, data: toBase64(bytes) }))) {
            entry.ctrl.abort();
            throw new Error('The player let go of the song');
          }
        },
        end: () => {
          if (done) return;
          void p.end({ req: r.req }).catch(() => undefined);
          finish();
        },
        fail: (code, message) => {
          if (done) return;
          void p.fail({ req: r.req, code, message }).catch(() => undefined);
          finish();
        },
        onConsumed: (cb) => {
          entry.consumed = cb;
        },
      };
      const req: RangeRequest = { req: String(r.req), song: String(r.song), start: Number(r.start) || 0, ...(r.end !== undefined && r.end !== null && Number(r.end) >= 0 ? { end: Number(r.end) } : {}) };
      handle(req, sink, entry.ctrl.signal)
        .catch((err: unknown) => sink.fail('read_failed', err instanceof Error ? err.message : String(err)))
        .finally(finish);
    }),
  );
  handles.push(p.addListener('consumed', ({ req, bytes }) => live.get(req)?.consumed?.(Number(bytes) || 0)));
  handles.push(
    p.addListener('cancel', ({ req }) => {
      const entry = live.get(req);
      if (!entry) return;
      live.delete(req);
      entry.ctrl.abort();
    }),
  );
  const stop = () => {
    for (const h of handles) void h.then((x) => x.remove()).catch(() => undefined);
    for (const e of live.values()) e.ctrl.abort();
    live.clear();
    if (stopCurrent === stop) stopCurrent = undefined;
  };
  stopCurrent = stop;
  return stop;
}

/** This phone's suggested device name ("OnePlus LE2125"), when the app has the plugin. */
export async function androidDeviceName(): Promise<string | undefined> {
  const n = await native()?.deviceName?.().catch(() => undefined);
  return n?.name || undefined;
}
