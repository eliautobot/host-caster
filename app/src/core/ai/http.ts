// Small fetch helpers for brains and voices on the 'device' transport. On Android/iOS requests go through
// core/native nativeFetch (CapacitorHttp: no CORS, LAN hosts work, binary answers like TTS mp3 stay intact). In the
// desktop app they go through its local helper (desktopFetch), which gives the same.
import { desktopFetch, isDesktop, isNative, nativeFetch, PROXY_ERROR_HEADER } from '../native';
import { untilAborted } from '../util/abort';
import type { OnActivity } from './stream';

export class ProviderError extends Error {
  override name = 'ProviderError';
  constructor(
    message: string,
    readonly status = 0,
    readonly body = '',
  ) {
    super(message);
  }
}

/**
 * Sends one provider request another way than this device's own fetch: through the device the model runs on
 * (core/ai/route.ts). Same contract as fetch; a failure of the route itself throws a ProviderError (RouteError).
 */
export type Via = (url: string, init: RequestInit & { signal?: AbortSignal; timeoutMs?: number }) => Promise<Response>;

export interface FetchOpts {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** route.ts: how this provider is reached (default: this device's fetch) */
  via?: Via;
  /** the answer streams: a transport that hands it over as it comes, where this device has one */
  stream?: boolean;
  /** what the model is doing as it does it (stream.ts): its reasoning, its reply, the tools it calls */
  activity?: OnActivity;
}

/** This device's own fetch for providers: native HTTP on Android/iOS, the desktop helper, else fetch. */
export function deviceFetch(url: string, init: RequestInit & { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  return isNative ? nativeFetch(url, { ...rest, timeoutMs }) : isDesktop ? desktopFetch(url, rest) : fetch(url, rest);
}

/**
 * A fetch that hands a streamed answer over as it comes. On Android/iOS the app's fetch is native HTTP, which gives an
 * answer only whole: an https address is asked through the WebView's own fetch instead (cloud providers allow it), and
 * one that refuses it (CORS) or a plain http address on the home network goes the native way, whole.
 */
function streamingFetch(url: string, init: RequestInit & { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Response> {
  const web = isNative ? (globalThis as { CapacitorWebFetch?: typeof fetch }).CapacitorWebFetch : undefined;
  if (!web || !/^https:/i.test(url)) return deviceFetch(url, init);
  const { timeoutMs: _t, ...rest } = init;
  return web(url, rest).catch((err: unknown) => {
    if (init.signal?.aborted) throw err;
    return deviceFetch(url, init);
  });
}

/** The caller's signal and the timeout as one signal. */
export function mergeSignal(opts: FetchOpts): AbortSignal | undefined {
  const sigs = [opts.signal, opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined].filter(
    (s): s is AbortSignal => Boolean(s),
  );
  if (sigs.length <= 1) return sigs[0];
  return AbortSignal.any(sigs);
}

/** Pulls a readable message out of an OpenAI / Anthropic / ElevenLabs style error body. */
export function errorMessage(status: number, body: string): string {
  try {
    const j = JSON.parse(body) as {
      error?: { message?: string } | string;
      message?: string;
      detail?: { message?: string } | string;
    };
    const e = j.error;
    const msg =
      (typeof e === 'string' ? e : e?.message) ??
      j.message ??
      (typeof j.detail === 'string' ? j.detail : j.detail?.message);
    if (msg) return `${msg} (HTTP ${status})`;
  } catch {
    // not JSON
  }
  if (status === 401 || status === 403) return `The provider refused the key (HTTP ${status})`;
  if (status === 404) return 'Not found: check the address and model (HTTP 404)';
  return body.trim().slice(0, 200) || `HTTP ${status}`;
}

/** One provider request with the readable errors (ProviderError) every helper here gives; the answer is ok. */
export function providerFetch(url: string, init: RequestInit, opts: FetchOpts = {}): Promise<Response> {
  return send(url, init, opts);
}

async function send(url: string, init: RequestInit, opts: FetchOpts): Promise<Response> {
  let res: Response;
  try {
    const signal = mergeSignal(opts);
    // native: CapacitorHttp gets its own connect/read timeouts (it cannot be aborted); every transport ends at the limit
    const go = (opts.via ?? (opts.stream ? streamingFetch : deviceFetch))(url, { ...init, signal, timeoutMs: opts.timeoutMs });
    res = await untilAborted(go, signal);
  } catch (err) {
    const e = err as Error;
    if (e.name === 'TimeoutError') throw new ProviderError('The provider took too long to answer');
    if (e.name === 'AbortError') throw e;
    // the idle watchdog's own reason (stream.ts StallError)
    if (e.name === 'StallError') throw e;
    // the route's own words (the device the model runs on is offline ...)
    if (e instanceof ProviderError) throw e;
    // the phone app has no CORS (native HTTP): there it is the address, the server, or no network
    throw new ProviderError(
      isNative || isDesktop
        ? `Could not reach ${new URL(url).host}. Check the address, that it is running, and that this ${isDesktop ? 'computer' : 'phone'} is on its network.`
        : `Could not reach ${new URL(url).host}. Check the address, that it is running, and that it allows this app (CORS).`,
    );
  }
  if (res.headers.get(PROXY_ERROR_HEADER)) {
    // the desktop helper could not reach the provider: its message says why
    const body = (await res.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
    throw new ProviderError(body?.error?.message ?? `Could not reach ${new URL(url).host}`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ProviderError(errorMessage(res.status, body), res.status, body);
  }
  return res;
}

export async function postJson<T>(url: string, body: unknown, headers: Record<string, string>, opts: FetchOpts = {}): Promise<T> {
  const res = await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }, opts);
  return (await res.json()) as T;
}

export async function postForBlob(url: string, body: unknown, headers: Record<string, string>, opts: FetchOpts = {}): Promise<Blob> {
  const res = await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }, opts);
  const blob = await res.blob();
  if (!blob.size) throw new ProviderError('The voice came back empty');
  return blob;
}

export async function getJson<T>(url: string, headers: Record<string, string>, opts: FetchOpts = {}): Promise<T> {
  const res = await send(url, { method: 'GET', headers }, opts);
  return (await res.json()) as T;
}

/** Joins a base URL and a path without double slashes. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}
