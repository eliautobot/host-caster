// How a brain, voice or speech-to-text request reaches its model from THIS device (contract .work/pc-models.md, 2):
// 1. not a local provider, or not placed on a device: as before (this device's fetch, or the server transport);
// 2. placed on this device: this device's own fetch;
// 3. placed on another device H: a quick direct try first only for a LAN/tailnet address (never localhost) that this
//    device reached itself in the last 10 minutes, else through H over the Your devices link (a FETCH, end-to-end
//    encrypted; core/devices/modelFetch.ts registers itself here with setModelLinks). H looking offline first wakes
//    this device's hub and waits a few seconds for presence (core/devices/presence.ts); a failure of the link or of
//    stale presence is tried once more after that; then H offline, the link failing or H refusing throw a RouteError:
//    the callers fall back (generate/speak/listen) and the status says why.
// A ChatGPT plan brain placed on a computer (runsOn) goes the same way to the desktop app there, which runs it in its
// local helper (planChatThroughDevice; core/devices/gateway.ts PLAN_CHAT_PATH).
// Every routed call leaves a status (status.ts) for the cards, Home and the on-air notice.
import { ApiError } from '../api/client';
import { kvGet, kvSet } from '../db/kv';
import { deviceFetch, joinUrl, ProviderError, type FetchOpts, type Via } from './http';
import { isLoopbackAddress } from './local';
import { canRunOn, PLAN_CHAT_PATH, runsOnOf, type ModelKind, type PlacedProvider } from './place';
import { recordModelStatus, type ModelState } from './status';

/** a request as it goes over the link: relative to the provider's base URL; no key (the device it runs on adds it) */
export interface LinkRequest {
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body?: Uint8Array;
}

/** What the Your devices links give the routing (core/devices/modelFetch.ts). */
export interface ModelLinks {
  /** this device's id on Your devices (approved, holding the key); undefined = not connected */
  me(): string | undefined;
  deviceName(id: string): string | undefined;
  online(id: string): boolean;
  /** wakes the hub and waits a few seconds for `id` to be online (core/devices/presence.ts); false: still offline */
  waitOnline?(id: string, signal?: AbortSignal): Promise<boolean>;
  /** connect the hub now, or check the open socket still answers */
  wake?(): void;
  /** the hub is connected, so online() is current (not the last list the server gave) */
  connected?(): boolean;
  /** the request through device `deviceId`; rejects with an error carrying `code` (see modelFetch.ts) */
  fetch(deviceId: string, provider: { kind: ModelKind; id: string }, req: LinkRequest, signal?: AbortSignal): Promise<Response>;
}

let links: ModelLinks | undefined;

/** core/devices sets this while the links run (and clears it at sign-out). */
export function setModelLinks(l: ModelLinks | undefined): void {
  links = l;
}

export function modelLinks(): ModelLinks | undefined {
  return links;
}

/**
 * The route to the model failed (not the model): callers fall back; `state` for the status. `code` ('route_brain',
 * 'route_voice', 'route_stt') gives the on-air notice its Fix link (radio/notice.ts).
 */
export class RouteError extends ProviderError {
  override name = 'RouteError';
  readonly code: string;
  constructor(
    message: string,
    readonly state: Exclude<ModelState, 'ok' | 'model-error'>,
    readonly deviceId?: string,
    kind: ModelKind = 'brain',
  ) {
    super(message);
    this.code = `route_${kind}`;
  }
}

export { PLAN_CHAT_PATH };

/** A ChatGPT plan chat as it goes to that desktop app: no model (the computer uses its own record's) and no key. */
export interface PlanChatBody {
  system: string;
  messages: unknown[];
  tools?: unknown[];
  json?: boolean;
}

/** Where a ChatGPT plan brain runs from a device: its own desktop app's helper, the computer it is placed on, the server. */
export type PlanRoute = 'helper' | 'device' | 'server';

/**
 * Pure: how ChatGPT plan brain `p` is reached from a device (`me` on Your devices, the desktop app or not, the server
 * runs ChatGPT plan brains or not). Placed on another computer: through the desktop app there (also from another
 * desktop app). Else a desktop app runs it itself; phones and browsers use the server, as before, except a placed brain
 * on a device that is not on Your devices with a server that does not run them (the route then says how to connect).
 */
export function planRoute(p: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>, here: { me?: string; desktop: boolean; serverPlan: boolean }): PlanRoute {
  const at = runsOnOf('brain', p)?.deviceId;
  if (at && here.me && at !== here.me) return 'device';
  if (here.desktop) return 'helper';
  if (at && !here.me && !here.serverPlan) return 'device';
  return 'server';
}

/** planRoute from THIS device right now */
export const planRouteHere = (p: Pick<PlacedProvider, 'kind' | 'baseUrl' | 'runsOn'>, desktop: boolean, serverPlan: boolean): PlanRoute =>
  planRoute(p, { me: links?.me(), desktop, serverPlan });

/**
 * A ChatGPT plan brain that this desktop app just ran (so its ChatGPT plan is on and signed in here) and that is not
 * placed yet: it is placed on this computer, so the person's phones and other devices use it through it. Best effort.
 */
export async function placePlanHere(brainId: string): Promise<void> {
  const me = links?.me();
  if (!me) return;
  try {
    const { getBrain, saveBrain } = await import('../db/brains');
    const cur = await getBrain(brainId);
    if (!cur || cur.kind !== 'chatgpt' || cur.runsOn?.deviceId) return;
    await saveBrain({ ...cur, runsOn: { deviceId: me } });
  } catch {
    // placing it is a convenience; the chat already worked
  }
}

export const isRouteError = (err: unknown): err is RouteError => err instanceof RouteError;

export type RouteDecision =
  /** not placed: as before (transport decides) */
  | { kind: 'default' }
  /** placed on this device */
  | { kind: 'here' }
  /** placed on another device */
  | { kind: 'via'; deviceId: string; tryDirect: boolean }
  /** placed on another device, but this one is not on Your devices: only a direct call can work */
  | { kind: 'not-connected'; deviceId: string };

/** a direct answer within this long makes a LAN address worth a direct try first */
export const LAN_FRESH_MS = 10 * 60_000;

/** Pure: the route for provider `p` from this device (`me`), given when it last answered here directly. */
export function decideRoute(kind: ModelKind, p: PlacedProvider, ctx: { me?: string; lanOkAt?: number; now: number }): RouteDecision {
  const at = runsOnOf(kind, p);
  if (!at) return { kind: 'default' };
  if (ctx.me && at.deviceId === ctx.me) return { kind: 'here' };
  if (!ctx.me) return { kind: 'not-connected', deviceId: at.deviceId };
  const fresh = ctx.lanOkAt !== undefined && ctx.now - ctx.lanOkAt < LAN_FRESH_MS;
  return { kind: 'via', deviceId: at.deviceId, tryDirect: fresh && !isLoopbackAddress(p.baseUrl) };
}

/** The provider is called from this device (direct or through its device): its `transport` does not apply. */
export const routesItself = (kind: ModelKind, p: PlacedProvider): boolean => Boolean(runsOnOf(kind, p));

// ---- when this device last reached a LAN address itself (kv, per device) -------------------------------------------

const LAN_KEY = 'models:lan';
let lan: Map<string, number> | undefined;
let lanLoad: Promise<Map<string, number>> | undefined;

async function lanMap(): Promise<Map<string, number>> {
  if (lan) return lan;
  lanLoad ??= kvGet<Record<string, number>>(LAN_KEY)
    .then((r) => new Map(Object.entries(r?.value ?? {})))
    .catch(() => new Map<string, number>());
  lan = await lanLoad;
  return lan;
}

function lanSeen(p: PlacedProvider): void {
  if (isLoopbackAddress(p.baseUrl)) return;
  void lanMap().then((m) => {
    const now = Date.now();
    const before = m.get(p.id);
    m.set(p.id, now);
    // a write a minute is plenty
    if (!before || now - before > 60_000) void kvSet(LAN_KEY, Object.fromEntries(m)).catch(() => undefined);
  });
}

/** @internal tests */
export function resetRouteMemory(): void {
  lan = undefined;
  lanLoad = undefined;
  probes.clear();
}

// ---- the request ----------------------------------------------------------------------------------------------------

/** `url` (built from the provider's base URL) as the path the device it runs on takes: relative, or from the origin */
export function linkPath(url: string, base: string): string {
  const b = base.replace(/\/+$/, '');
  if (url.startsWith(`${b}/`)) return url.slice(b.length + 1);
  const u = new URL(url);
  if (u.origin === new URL(b).origin) return u.pathname + u.search;
  throw new ProviderError('That address does not belong to this provider');
}

const SAFE_HEADERS = new Set(['content-type', 'accept']);

/** the request as bytes and headers for the link (never a key: the device it runs on adds its own) */
export async function linkRequest(url: string, base: string, init: RequestInit): Promise<LinkRequest> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') throw new ProviderError(`${method} does not go to another device`);
  // a Request turns any body (JSON text, FormData for speech to text) into bytes and its content type
  const r = new Request('http://link.invalid/', { method, headers: init.headers, body: method === 'POST' ? (init.body ?? null) : null });
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    if (SAFE_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
  });
  const out: LinkRequest = { method, path: linkPath(url, base), headers };
  if (method === 'POST') out.body = new Uint8Array(await r.arrayBuffer());
  return out;
}

const name = (id: string) => links?.deviceName(id) ?? 'the device it runs on';
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** a failure of the link (modelFetch.ts codes) in plain words, as a RouteError; `plan`: a ChatGPT plan brain */
function routeError(err: unknown, deviceId: string, what: string, kind: ModelKind, plan = false): RouteError | Error {
  const e = err as { code?: unknown; message?: unknown; name?: unknown };
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return err as Error;
  const dev = name(deviceId);
  switch (e?.code) {
    case 'offline':
      if (plan) return new RouteError(`Your ChatGPT plan runs in the Host-Caster desktop app on ${dev}, which is offline. Open Host-Caster there to use ${what}.`, 'device-offline', deviceId, kind);
      return new RouteError(`${dev} is offline. Open Host-Caster there to use ${what}.`, 'device-offline', deviceId, kind);
    case 'not_allowed':
    case 'not_sharing':
      if (plan) return new RouteError(`${dev} does not run your ChatGPT plan for your other devices. Update Host-Caster there and check Settings, Your devices, on ${dev}.`, 'unreachable', deviceId, kind);
      return new RouteError(`${dev} does not let your other devices use its models (Settings, Your devices, on ${dev}).`, 'unreachable', deviceId, kind);
    case 'not_supported':
      return new RouteError(`${dev} needs a newer Host-Caster to share ${what}.`, 'unreachable', deviceId, kind);
    case 'not_found':
      return new RouteError(`${cap(what)} is not set up to run on ${dev} any more.`, 'unreachable', deviceId, kind);
    case 'upstream_failed':
      return new RouteError(`${dev} could not reach ${what}. Check that it is running there.`, 'unreachable', deviceId, kind);
    case 'busy':
      return new RouteError(`${dev} is busy with other requests. Try again in a moment.`, 'unreachable', deviceId, kind);
    case 'timeout':
      return new RouteError(`${cap(what)} did not answer on ${dev} in time.`, 'unreachable', deviceId, kind);
    case 'too_large':
      return new RouteError('That request or its answer is too large to go through another device.', 'unreachable', deviceId, kind);
    default:
      return new RouteError(`Could not connect to ${dev}. ${typeof e?.message === 'string' && e.message ? e.message : ''}`.trim(), 'unreachable', deviceId, kind);
  }
}

const probes = new Map<string, { at: number; ok: Promise<boolean> }>();
const PROBE_MS = 1500;
const PROBE_FOR_MS = 60_000;

/** a quick GET of the model list from this device (a LAN address that answered lately), cached a minute */
function probeDirect(p: PlacedProvider, signal?: AbortSignal): Promise<boolean> {
  const hit = probes.get(p.id);
  if (hit && Date.now() - hit.at < PROBE_FOR_MS) return hit.ok;
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]) : AbortSignal.timeout(PROBE_MS);
  const ok = deviceFetch(joinUrl(p.baseUrl ?? '', 'models'), { method: 'GET', signal: sig }).then(
    (r) => {
      void r.body?.cancel().catch(() => undefined);
      return r.status < 500;
    },
    () => false,
  );
  probes.set(p.id, { at: Date.now(), ok });
  return ok;
}

/** a cheap check is running: any answer below 500 means the model's server is there */
let checking = 0;

/** how the outcome of a call through `route` is recorded */
function record(kind: ModelKind, p: PlacedProvider, route: 'direct' | 'via-device', res: Response | undefined, err: unknown, deviceId?: string): void {
  if ((err as Error | undefined)?.name === 'AbortError') return;
  const dev = deviceId ? { deviceId, deviceName: name(deviceId) } : {};
  if (res) {
    const ok = res.ok || (checking > 0 && res.status < 500);
    recordModelStatus(kind, p.id, { route, state: ok ? 'ok' : 'model-error', ...dev, ...(ok ? {} : { detail: `The model answered with an error (HTTP ${res.status})` }) });
    return;
  }
  const state = err instanceof RouteError ? err.state : 'unreachable';
  recordModelStatus(kind, p.id, { route, state, ...dev, detail: err instanceof Error ? err.message : String(err) });
}

/** what the person calls it in a sentence */
const what = (kind: ModelKind, p: PlacedProvider) => (kind === 'brain' ? `the ${p.name} brain` : kind === 'voice' ? `the ${p.name} voice` : `${p.name} speech to text`);

async function direct(kind: ModelKind, p: PlacedProvider, url: string, init: Parameters<Via>[1], d: RouteDecision): Promise<Response> {
  let res: Response | undefined;
  try {
    res = await deviceFetch(url, init);
    if (res.ok) lanSeen(p);
    return res;
  } catch (err) {
    // placed on another device and this one is not on Your devices: say how to use it from here
    if (d.kind === 'not-connected' && (err as Error)?.name !== 'AbortError') {
      const e = new RouteError(`${p.name} runs on ${name(d.deviceId)}. Connect this device in Settings, Your devices, to use it from here.`, 'unreachable', d.deviceId, kind);
      record(kind, p, 'direct', undefined, e, d.deviceId);
      throw e;
    }
    record(kind, p, 'direct', undefined, err);
    throw err;
  } finally {
    if (res) record(kind, p, 'direct', res, undefined);
  }
}

/** link failures worth one more try after the hub was woken (the link or presence, not the model or the device's answer) */
const AGAIN_CODES = new Set(['offline', 'unreachable', 'no_hub', 'link_lost']);

const worthAgain = (err: unknown, signal: AbortSignal | undefined): boolean => {
  const e = err as { code?: unknown; name?: unknown; waited?: unknown } | undefined;
  if (signal?.aborted || err instanceof ProviderError || e?.name === 'AbortError' || e?.name === 'TimeoutError') return false;
  // offline after this device already waited for presence: waiting again tells nothing new
  return !e?.waited && (e?.code === undefined || AGAIN_CODES.has(String(e.code)));
};

/**
 * The request through device `deviceId`. Presence that says offline (or a hub that is not connected) first wakes the hub
 * and waits a few seconds; a failure of the link or of stale presence wakes the hub and tries once more; then the
 * failure is a RouteError (the caller falls back).
 */
async function throughDevice(
  kind: ModelKind,
  p: PlacedProvider,
  deviceId: string,
  build: () => Promise<LinkRequest>,
  signal: AbortSignal | undefined,
  plan = false,
): Promise<Response> {
  const l = links;
  if (!l) throw new RouteError(`Connect this device in Settings, Your devices, to use ${what(kind, p)}.`, 'unreachable', deviceId, kind);
  let req: LinkRequest | undefined;
  const once = async (): Promise<Response> => {
    if (!l.online(deviceId) && !(await (l.waitOnline?.(deviceId, signal) ?? false))) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
      throw Object.assign(new Error('offline'), { code: 'offline', waited: Boolean(l.waitOnline) });
    }
    req ??= await build();
    return l.fetch(deviceId, { kind, id: p.id }, req, signal);
  };
  try {
    let res: Response;
    try {
      res = await once();
    } catch (err) {
      if (!worthAgain(err, signal)) throw err;
      // the link broke or presence was stale: wake the hub (a socket that stopped answering is replaced) and try again
      l.wake?.();
      res = await once();
    }
    record(kind, p, 'via-device', res, undefined, deviceId);
    return res;
  } catch (err) {
    const e = err instanceof ProviderError ? err : routeError(err, deviceId, what(kind, p), kind, plan);
    record(kind, p, 'via-device', undefined, e, deviceId);
    throw e;
  }
}

/**
 * A ChatGPT plan chat through the desktop app the brain is placed on (`runsOn`): that computer runs it in its local
 * helper with its own record's model. Tools pass through as they are. The answer's JSON ({ text, toolCalls }), an
 * error answer as an ApiError (its code and words, e.g. a usage limit), a route failure as a RouteError.
 */
export async function planChatThroughDevice<T>(brain: PlacedProvider, body: PlanChatBody, signal?: AbortSignal): Promise<T> {
  const deviceId = brain.runsOn?.deviceId;
  if (!deviceId) throw new ProviderError(`${brain.name} is not placed on a computer`);
  if (!links?.me()) {
    const e = new RouteError(`Your ChatGPT plan runs in the Host-Caster desktop app on ${name(deviceId)}. Connect this device in Settings, Your devices, to use it from here.`, 'unreachable', deviceId, 'brain');
    record('brain', brain, 'via-device', undefined, e, deviceId);
    throw e;
  }
  const build = async (): Promise<LinkRequest> => ({
    method: 'POST',
    path: PLAN_CHAT_PATH,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)) as Uint8Array<ArrayBuffer>,
  });
  const res = await throughDevice('brain', brain, deviceId, build, signal, true);
  if (!res.ok) {
    const j = (await res.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
    const code = j?.error?.code ?? `http_${res.status}`;
    // the helper's own words name "this server": say which computer it is
    const message =
      code === 'chatgpt_off'
        ? `ChatGPT plan brains are turned off in the Host-Caster desktop app on ${name(deviceId)} (Settings, Desktop app, there).`
        : (j?.error?.message ?? `${brain.name} answered with an error (HTTP ${res.status})`);
    throw new ApiError(res.status, code, message);
  }
  return (await res.json()) as T;
}

/** The Via for provider `p` (this device decides at call time: the devices and the link may change meanwhile). */
export function routeVia(kind: ModelKind, p: PlacedProvider): Via {
  return async (url, init) => {
    const d = decideRoute(kind, p, { me: links?.me(), lanOkAt: (await lanMap()).get(p.id), now: Date.now() });
    if (d.kind !== 'via') return direct(kind, p, url, init, d);
    if (d.tryDirect && (await probeDirect(p, init.signal ?? undefined))) {
      try {
        const res = await deviceFetch(url, init);
        lanSeen(p);
        record(kind, p, 'direct', res, undefined);
        return res;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') throw err;
        probes.delete(p.id);
        // not reachable from here after all (left the network): through the device it runs on
      }
    }
    return throughDevice(kind, p, d.deviceId, () => linkRequest(url, p.baseUrl ?? '', init), init.signal ?? undefined);
  };
}

/**
 * A cheap check of how provider `p` is reached from here (its model list, through its route): leaves a status. A local
 * provider only; resolves when done (never throws).
 */
export async function checkRoute(kind: ModelKind, p: PlacedProvider, timeoutMs = 8000): Promise<void> {
  if (!canRunOn(kind, p) || !p.baseUrl) return;
  checking++;
  try {
    const res = await routeVia(kind, p)(joinUrl(p.baseUrl, kind === 'brain' && p.kind === 'anthropic' ? 'v1/models' : 'models'), { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    void res.body?.cancel().catch(() => undefined);
  } catch (err) {
    // a timeout is "no answer" (the route records the rest itself)
    if ((err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') {
      const at = runsOnOf(kind, p);
      recordModelStatus(kind, p.id, { route: at && at.deviceId !== links?.me() ? 'via-device' : 'direct', state: 'unreachable', detail: `${p.name} did not answer in time`, ...(at ? { deviceId: at.deviceId, deviceName: name(at.deviceId) } : {}) });
    }
  } finally {
    checking--;
  }
}

/** FetchOpts for a call to provider `p`: local providers get their route (and leave a status), others are as before. */
export function routed(kind: ModelKind, p: PlacedProvider, fo: FetchOpts): FetchOpts {
  return canRunOn(kind, p) ? { ...fo, via: routeVia(kind, p) } : fo;
}
