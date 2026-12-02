// Test helper: the REAL Host-Caster server (server/src/index.js) on a free port with a temp data dir, and in-process
// Your devices clients of one account (each with its own session, database and hub socket). Used by the integration
// tests that need two devices talking through the server (relay frames, presence, sealed signals).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../../api/client';
import { HostCasterDB } from '../../db/schema';
import { createDevicesClient, type RequestFn } from '../api';
import { DevicesService } from '../service';
import type { AccountDevicePlatform } from '../types';

const SERVER = fileURLToPath(new URL('../../../../../server/src/index.js', import.meta.url));
export const HAS_SERVER = existsSync(fileURLToPath(new URL('../../../../../server/src/devices/routes.js', import.meta.url)));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export interface RealServer {
  base: string;
  stop(): Promise<void>;
  post<T>(path: string, body: unknown): Promise<T>;
  client(token: string, userId: string, platform: AccountDevicePlatform, name: string): { svc: DevicesService; db: HostCasterDB };
}

let n = 0;

/** Starts the server (DEVICE_RELAY on, no ICE servers: links go through the relay in Node). */
export async function startRealServer(env: Record<string, string> = {}): Promise<RealServer> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'hc-it-'));
  let log = '';
  const proc: ChildProcess = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH ?? '', HOME: dataDir, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, PUBLIC_URL: base, ALLOW_LOCAL_ACCOUNTS: 'true', DEVICE_RELAY: 'on', ICE_SERVERS: 'none', ...env },
    cwd: dataDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d: Buffer) => (log += d.toString()));
  proc.stderr?.on('data', (d: Buffer) => (log += d.toString()));
  await until(
    async () => {
      if (proc.exitCode !== null) throw new Error(`server exited: ${log.slice(-2000)}`);
      return fetch(`${base}/api/health`).then((r) => r.ok, () => false);
    },
    'the server',
    20_000,
  );

  const requestFor = (token: string): RequestFn =>
    async <T>(method: string, path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T> => {
      const write = method !== 'GET' && method !== 'HEAD';
      const res = await fetch(base + path, {
        method,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-HostCaster': '1', Authorization: `Bearer ${token}` },
        body: write ? JSON.stringify(body ?? {}) : undefined,
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 30_000),
      });
      if (!res.ok) {
        let code = `http_${res.status}`;
        let message = res.statusText;
        try {
          const e = (await res.json()) as { error: { code: string; message: string } };
          code = e.error.code;
          message = e.error.message;
        } catch {
          // not JSON
        }
        throw new ApiError(res.status, code, message);
      }
      if (res.status === 204 || res.status === 202) return undefined as T;
      return (await res.json()) as T;
    };

  return {
    base,
    async stop() {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      rmSync(dataDir, { recursive: true, force: true });
    },
    async post<T>(path: string, body: unknown): Promise<T> {
      const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HostCaster': '1' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    },
    client(token, userId, platform, name) {
      const db = new HostCasterDB(`hc-it-${process.pid}-${++n}`);
      const svc = new DevicesService({
        client: createDevicesClient(requestFor(token)),
        userId: () => userId,
        supported: () => true,
        platform: () => platform,
        canServe: () => platform === 'desktop' || platform === 'android',
        defaultName: async () => name,
        songPlatform: () => 'desktop',
        baseUrl: () => base,
        db,
        pullEveryMs: 1e9,
        pendingPollMs: 1e9,
      });
      return { svc, db };
    },
  };
}

/** A approves B through the server's pairing relay (both show the same code). */
export async function pairAndApprove(a: DevicesService, b: DevicesService): Promise<void> {
  const bId = b.state.me!.id;
  await until(() => b.state.connected, 'B hub (pending)');
  await a.refresh();
  await until(() => a.state.devices.some((d) => d.id === bId && d.status === 'pending' && d.online), 'A sees B online');
  await a.pair(bId);
  await until(() => a.state.approvals?.[bId]?.stage === 'code' && b.state.pairing?.stage === 'code', 'both show the code');
  await a.approve(bId);
  await until(() => b.state.phase === 'ready', 'B approved');
}
