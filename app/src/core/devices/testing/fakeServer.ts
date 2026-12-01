// Tests only: an in-memory Your devices server (the routes and the hub of .work/device-share.md, "Server") so the
// devices state machine runs with several devices in one process. Not the real server: server/src/devices/** is.
import { ApiError } from '../../api/client';
import type { RequestFn } from '../api';
import { b64u, ephemeralPair, fromB64u } from '../crypto';
import type { HubSocket } from '../hub';
import type { AccountDevice, AccountDevicePlatform, DevicesListResponse, SocketTicket } from '../types';

interface Row {
  id: string;
  userId: string;
  sessionId: string | null;
  name: string;
  platform: AccountDevicePlatform;
  publicKey: string;
  status: 'pending' | 'approved';
  wrappedKey?: string;
  serves: boolean;
  createdAt: number;
  approvedAt?: number;
  requestedAt?: number;
  lastSeenAt?: number;
  catalog?: { rev: number; count: number; sealed: string; updatedAt: number };
  resetBy?: string | null;
  resetAt?: number;
  /** a lying server: the catalog rev the list names (else the stored one) */
  listRev?: number;
}

interface KeyRow {
  keyId: string;
  recovery: string;
  createdAt: number;
}

const fail = (status: number, code: string, message = code): never => {
  throw new ApiError(status, code, message);
};

let uuidN = 0;
const uuid = () => {
  const hex = (++uuidN).toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
};

export class FakeSocket implements HubSocket {
  readyState = 0;
  binaryType = 'blob';
  bufferedAmount = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  deviceId?: string;
  constructor(
    readonly url: string,
    private server?: FakeDevicesServer,
  ) {}
  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(data);
    this.server?.fromClient(this, data);
  }
  /** how this side closed it */
  closed?: { code: number; reason: string };
  close(code = 1000, reason = ''): void {
    if (this.readyState >= 2) return;
    this.closed = { code, reason };
    this.readyState = 3;
    this.server?.dropSocket(this);
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }
  /** test side: the server says something */
  deliver(data: unknown): void {
    if (this.readyState === 1) this.onmessage?.({ data });
  }
  /** test side: the connection ends */
  serverClose(code = 1006, reason = ''): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.server?.dropSocket(this);
    this.onclose?.({ code, reason });
  }
}

export class FakeDevicesServer {
  rows: Row[] = [];
  keys = new Map<string, KeyRow>();
  sessions = new Map<string, string>();
  tickets = new Map<string, { userId: string; sessionId: string; deviceId: string }>();
  sockets = new Map<string, FakeSocket>();
  relay = true;
  requests: { method: string; path: string; body?: unknown; session: string }[] = [];
  now = () => Date.now();
  /** the server's clock in hello and pong (tests move it; undefined = an older server that sends none) */
  clock: () => number | undefined = () => Date.now();
  /** fails a request before it reaches the routes (tests: a blip, a 5xx, a refused ticket) */
  fail?: (req: { method: string; path: string; session: string }) => ApiError | undefined;
  /** rebind challenges: id -> session, ephemeral private key, expiry */
  challenges = new Map<string, { sessionId: string; privateKey: CryptoKey; expires: number }>();
  /** a hostile middle: sees (and may change or drop: null) every pair message before it is forwarded */
  pairTap?: (msg: { from: string; to: string; data: string }) => { to: string; data: string; from?: string } | null;
  /** pair messages forwarded (after the tap) */
  pairLog: { from: string; to: string; data: string }[] = [];

  /** a signed-in session of `userId` */
  session(sessionId: string, userId: string): void {
    this.sessions.set(sessionId, userId);
  }

  /** the request function of one session (pass to createDevicesClient) */
  requestFor(sessionId: string): RequestFn {
    return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      this.requests.push({ method, path, body, session: sessionId });
      await Promise.resolve();
      const userId = this.sessions.get(sessionId);
      const injected = this.fail?.({ method, path, session: sessionId });
      if (injected) throw injected;
      if (!userId) fail(401, 'not_signed_in');
      return (await this.route(method, path, body as Record<string, unknown> | undefined, sessionId, userId!)) as T;
    };
  }

  /** a lying server: the device id its hello names */
  helloMe?: (deviceId: string) => string;

  /** the socket factory of the hub */
  socketFactory = (url: string): HubSocket => {
    const socket = new FakeSocket(url, this);
    const ticket = new URL(url).searchParams.get('ticket') ?? '';
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    queueMicrotask(() => {
      if (!t || !this.rows.some((r) => r.id === t.deviceId)) {
        socket.readyState = 3;
        socket.onclose?.({ code: 1006, reason: '' });
        return;
      }
      const older = this.sockets.get(t.deviceId);
      socket.deviceId = t.deviceId;
      socket.readyState = 1;
      this.sockets.set(t.deviceId, socket);
      if (older) {
        older.readyState = 3;
        older.onclose?.({ code: 4000, reason: 'replaced' });
      }
      socket.onopen?.({});
      socket.deliver(JSON.stringify({ t: 'hello', me: this.helloMe?.(t.deviceId) ?? t.deviceId, online: this.online(t.userId), now: this.clock() }));
      this.presence(t.userId);
    });
    return socket;
  };

  private online(userId: string): string[] {
    return this.rows.filter((r) => r.userId === userId && this.sockets.has(r.id)).map((r) => r.id);
  }

  private socketsOf(userId: string): FakeSocket[] {
    return this.rows.filter((r) => r.userId === userId).flatMap((r) => (this.sockets.get(r.id) ? [this.sockets.get(r.id)!] : []));
  }

  private presence(userId: string): void {
    const msg = JSON.stringify({ t: 'presence', online: this.online(userId) });
    for (const s of this.socketsOf(userId)) s.deliver(msg);
  }

  /** {t:'devices'} to every socket of the account */
  changed(userId: string): void {
    for (const s of this.socketsOf(userId)) queueMicrotask(() => s.deliver(JSON.stringify({ t: 'devices' })));
  }

  dropSocket(socket: FakeSocket): void {
    if (socket.deviceId && this.sockets.get(socket.deviceId) === socket) {
      this.sockets.delete(socket.deviceId);
      const row = this.rows.find((r) => r.id === socket.deviceId);
      if (row) {
        row.lastSeenAt = this.now();
        this.presence(row.userId);
      }
    }
  }

  fromClient(socket: FakeSocket, data: string | Uint8Array): void {
    const from = this.rows.find((r) => r.id === socket.deviceId);
    if (!from) return;
    if (typeof data !== 'string') {
      const to = Array.from(data.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
      const target = this.rows.find((r) => r.id.replace(/-/g, '') === to && r.userId === from.userId);
      const ts = target && this.sockets.get(target.id);
      if (!ts) return socket.deliver(JSON.stringify({ t: 'relay-failed', to, reason: 'offline' }));
      const out = new Uint8Array(data.length);
      out.set(Uint8Array.from(from.id.replace(/-/g, '').match(/../g)!.map((h) => parseInt(h, 16))));
      out.set(data.subarray(16), 16);
      queueMicrotask(() => ts.deliver(out.buffer));
      return;
    }
    const msg = JSON.parse(data) as { t: string; to?: string; data?: string };
    if (msg.t === 'ping') return queueMicrotask(() => socket.deliver(JSON.stringify({ t: 'pong', now: this.clock() })));
    if (msg.t === 'pair') {
      const target = this.rows.find((r) => r.id === msg.to && r.userId === from.userId);
      const ok = target && target !== from && typeof msg.data === 'string' && msg.data.length <= 4096 && target.status !== from.status;
      if (!ok) return queueMicrotask(() => socket.deliver(JSON.stringify({ t: 'pair-failed', to: msg.to, reason: 'not_allowed' })));
      let out: { to: string; data: string; from?: string } | null = { to: target.id, data: msg.data! };
      if (this.pairTap) out = this.pairTap({ from: from.id, to: target.id, data: msg.data! });
      if (!out) return;
      const ts = this.sockets.get(out.to);
      if (!ts) return queueMicrotask(() => socket.deliver(JSON.stringify({ t: 'pair-failed', to: msg.to, reason: 'offline' })));
      const sentFrom = out.from ?? from.id;
      this.pairLog.push({ from: sentFrom, to: out.to, data: out.data });
      const deliver = JSON.stringify({ t: 'pair', from: sentFrom, data: out.data });
      return queueMicrotask(() => ts.deliver(deliver));
    }
    if (msg.t === 'signal') {
      const target = this.rows.find((r) => r.id === msg.to && r.userId === from.userId);
      if (!target || target.status !== 'approved' || from.status !== 'approved') {
        return queueMicrotask(() => socket.deliver(JSON.stringify({ t: 'signal-failed', to: msg.to, reason: 'not_allowed' })));
      }
      const ts = this.sockets.get(target.id);
      if (!ts) return queueMicrotask(() => socket.deliver(JSON.stringify({ t: 'signal-failed', to: msg.to, reason: 'offline' })));
      queueMicrotask(() => ts.deliver(JSON.stringify({ t: 'signal', from: from.id, data: msg.data })));
    }
  }

  private view(r: Row): AccountDevice {
    const d: AccountDevice = {
      id: r.id,
      name: r.name,
      platform: r.platform,
      status: r.status,
      serves: r.serves,
      online: this.sockets.has(r.id),
      createdAt: r.createdAt,
      publicKey: r.publicKey,
    };
    if (r.lastSeenAt) d.lastSeenAt = r.lastSeenAt;
    if (r.approvedAt) d.approvedAt = r.approvedAt;
    if (r.requestedAt) d.requestedAt = r.requestedAt;
    if (r.catalog) d.catalog = { rev: r.listRev ?? r.catalog.rev, count: r.catalog.count, size: r.catalog.sealed.length, updatedAt: r.catalog.updatedAt };
    if (r.resetAt) {
      d.resetBy = r.resetBy ?? null;
      d.resetAt = r.resetAt;
    }
    return d;
  }

  private removeRow(r: Row): void {
    this.rows = this.rows.filter((x) => x !== r);
    const s = this.sockets.get(r.id);
    if (s) {
      s.deliver(JSON.stringify({ t: 'removed' }));
      s.serverClose(4001, 'removed');
    }
    this.changed(r.userId);
  }

  /** proof = b64(HMAC(HKDF(ECDH(server, device), salt te(challenge id), info 'hc-rebind'), te(deviceId))) */
  private async proofOk(proof: unknown, sessionId: string, row: Row): Promise<boolean> {
    const p = proof as { challenge?: string; mac?: string } | undefined;
    const ch = p?.challenge ? this.challenges.get(p.challenge) : undefined;
    if (p?.challenge) this.challenges.delete(p.challenge);
    if (!ch || ch.sessionId !== sessionId || ch.expires < this.now() || typeof p?.mac !== 'string') return false;
    const pub = await crypto.subtle.importKey('raw', fromB64u(row.publicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, ch.privateKey, 256);
    const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const te = (x: string) => new TextEncoder().encode(x);
    const k = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te(p.challenge!), info: te('hc-rebind') }, base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
    return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k, te(row.id)))) === p.mac;
  }

  private async route(method: string, path: string, body: Record<string, unknown> | undefined, sessionId: string, userId: string): Promise<unknown> {
    const mine = () => this.rows.find((r) => r.sessionId === sessionId && r.userId === userId);
    const byId = (id: string) => (id === 'me' ? mine() : this.rows.find((r) => r.id === id && r.userId === userId)) ?? fail(404, 'not_found');
    const now = this.now();
    const m = /^\/api\/devices(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path);
    if (!m) return fail(404, 'not_found');
    const [, a, b, c] = m.map((x) => (x === undefined ? undefined : decodeURIComponent(x)));
    const key = `${method} ${a ?? ''}${b ? `/${b}` : ''}${c ? `/${c}` : ''}`;
    const isId = (x: string | undefined) => Boolean(x) && x !== 'key' && x !== 'socket' && x !== 'challenge';

    if (key === 'GET ') {
      const k = this.keys.get(userId);
      const res: DevicesListResponse = {
        me: mine()?.id ?? null,
        key: k ? { id: k.keyId, createdAt: k.createdAt } : null,
        relay: this.relay,
        devices: this.rows.filter((r) => r.userId === userId).sort((x, y) => y.createdAt - x.createdAt).map((r) => this.view(r)),
      };
      return res;
    }
    if (key === 'POST challenge') {
      const e = await ephemeralPair();
      const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
      this.challenges.set(id, { sessionId, privateKey: e.privateKey, expires: now + 120_000 });
      return { id, serverKey: e.epk, expiresAt: now + 120_000 };
    }
    if (key === 'POST ') {
      const { id, name, platform, publicKey } = body as { id?: string; name: string; platform: AccountDevicePlatform; publicKey: string };
      if (id) {
        const any = this.rows.find((r) => r.id === id && r.userId === userId);
        if (!any) return fail(404, 'device_not_found');
        if (any.publicKey !== publicKey) return fail(409, 'device_key_mismatch');
        const row = any;
        if (row.sessionId !== sessionId && !(await this.proofOk(body?.proof, sessionId, row))) return fail(409, 'proof_required');
        {
          for (const r of this.rows) if (r !== row && r.sessionId === sessionId) r.sessionId = null;
          row.sessionId = sessionId;
          this.changed(userId);
          return { device: this.view(row) };
        }
      }
      const old = mine();
      if (old) this.rows = this.rows.filter((r) => r !== old);
      const row: Row = {
        id: uuid(),
        userId,
        sessionId,
        name,
        platform,
        publicKey,
        status: 'pending',
        serves: Boolean(body?.serves) && platform !== 'web' && platform !== 'ios',
        createdAt: now + this.rows.length,
        requestedAt: now,
      };
      this.rows.push(row);
      this.changed(userId);
      return { device: this.view(row) };
    }
    if (a === 'key' && !b) {
      if (method === 'POST') {
        if (this.keys.has(userId)) return fail(409, 'key_exists');
        const me = mine() ?? fail(409, 'no_device');
        this.keys.set(userId, { keyId: String(body!.keyId), recovery: String(body!.recovery), createdAt: now });
        me.status = 'approved';
        me.wrappedKey = String(body!.wrappedKey);
        me.approvedAt = now;
        delete me.resetBy;
        delete me.resetAt;
        this.changed(userId);
        return { ok: true };
      }
      if (method === 'GET') {
        const k = this.keys.get(userId) ?? fail(404, 'no_key');
        return { keyId: k.keyId, recovery: k.recovery, createdAt: k.createdAt };
      }
      if (method === 'DELETE') {
        this.keys.delete(userId);
        const by = mine()?.id ?? null;
        for (const r of this.rows.filter((x) => x.userId === userId)) {
          r.status = 'pending';
          delete r.wrappedKey;
          delete r.catalog;
          delete r.approvedAt;
          r.resetBy = by;
          r.resetAt = now;
        }
        this.changed(userId);
        return undefined;
      }
    }
    if (key === 'PUT key/recovery') {
      const me = mine();
      const k = this.keys.get(userId) ?? fail(404, 'no_key');
      if (me?.status !== 'approved') return fail(403, 'not_approved');
      if (body!.keyId !== k.keyId) return fail(409, 'key_mismatch');
      k.recovery = String(body!.recovery);
      return { ok: true };
    }
    if (key === 'POST me/recover') {
      const me = mine() ?? fail(409, 'no_device');
      if (!this.keys.has(userId)) return fail(404, 'no_key');
      me.status = 'approved';
      me.wrappedKey = String(body!.wrappedKey);
      me.approvedAt = now;
      delete me.resetBy;
      delete me.resetAt;
      this.changed(userId);
      return { ok: true };
    }
    if (key === 'GET me/key') {
      const me = mine() ?? fail(409, 'no_device');
      if (me.status !== 'approved' || !me.wrappedKey) return fail(404, 'pending');
      return { wrappedKey: me.wrappedKey, keyId: this.keys.get(userId)!.keyId };
    }
    if (key === 'PUT me/catalog') {
      const me = mine() ?? fail(409, 'no_device');
      if (me.status !== 'approved' || !me.serves) return fail(403, 'not_sharing');
      const rev = Number(body!.rev);
      if (me.catalog && rev <= me.catalog.rev) return fail(409, 'stale_rev');
      me.catalog = { rev, count: Number(body!.count), sealed: String(body!.sealed), updatedAt: now };
      this.changed(userId);
      return { ok: true };
    }
    if (key === 'DELETE me/catalog') {
      const me = mine() ?? fail(409, 'no_device');
      delete me.catalog;
      this.changed(userId);
      return undefined;
    }
    if (key === 'POST socket') {
      const me = mine() ?? fail(409, 'no_device');
      const ticket = `t${Math.random().toString(36).slice(2)}`;
      this.tickets.set(ticket, { userId, sessionId, deviceId: me.id });
      const res: SocketTicket = { ticket, path: '/api/devices/socket', iceServers: [{ urls: 'stun:stun.example:3478' }], relay: this.relay };
      return res;
    }
    if (isId(a) && b === 'catalog' && method === 'GET') {
      const me = mine();
      if (me?.status !== 'approved') return fail(403, 'not_approved');
      const r = byId(a!);
      if (!r.catalog) return fail(404, 'no_catalog');
      return { rev: r.catalog.rev, count: r.catalog.count, sealed: r.catalog.sealed, updatedAt: r.catalog.updatedAt };
    }
    if (isId(a) && b === 'approve' && method === 'POST') {
      const me = mine();
      if (me?.status !== 'approved') return fail(403, 'not_approved');
      const r = byId(a!);
      if (r.status !== 'pending') return fail(409, 'not_pending');
      const wrap = JSON.parse(String(body!.wrappedKey)) as { v?: number; by?: string };
      if (wrap.v === 2 && wrap.by !== me.id) return fail(400, 'invalid_request');
      r.status = 'approved';
      r.wrappedKey = String(body!.wrappedKey);
      r.approvedAt = now;
      delete r.resetBy;
      delete r.resetAt;
      this.changed(userId);
      return { ok: true };
    }
    if (isId(a) && b === 'deny' && method === 'POST') {
      if (mine()?.status !== 'approved') return fail(403, 'not_approved');
      const r = byId(a!);
      if (r.status !== 'pending') return fail(409, 'not_pending');
      this.removeRow(r);
      return { ok: true };
    }
    if (isId(a) && !b && method === 'PATCH') {
      const r = byId(a!);
      if (typeof body?.name === 'string' && r !== mine() && mine()?.status !== 'approved') return fail(403, 'not_approved');
      if (typeof body?.name === 'string') r.name = body.name;
      if (typeof body?.serves === 'boolean') {
        if (r.sessionId !== sessionId) return fail(403, 'not_this_device');
        r.serves = body.serves && r.platform !== 'web' && r.platform !== 'ios';
        if (!r.serves) delete r.catalog;
      }
      this.changed(userId);
      return { device: this.view(r) };
    }
    if (isId(a) && !b && method === 'DELETE') {
      const r = byId(a!);
      if (r !== mine() && mine()?.status !== 'approved') return fail(403, 'not_approved');
      this.removeRow(r);
      return undefined;
    }
    return fail(404, 'not_found');
  }
}
