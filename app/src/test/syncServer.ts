// Test helper: an in-memory sync server with the same rules as server/src/routes/sync.js (doc: compare-and-set on rev)
// and server/src/routes/syncItems.js (items: newer updatedAt wins, lists compare-and-set on base), and "devices" as
// snapshots of the whole IndexedDB swapped in and out.
import { vi } from 'vitest';
import type { SyncItem } from '../core/api/itemMerge';
import { sync } from '../core/api/sync';
import { db, initDb } from '../core/db';
import { resetUnplayableCache } from '../core/player/unplayable';
import type { SyncDoc } from '../core/types';

export interface Row {
  kind: string;
  id: string;
  json: string | null;
  at: number;
  seq: number;
}

export interface FakeServer {
  rev: number;
  doc: SyncDoc | null;
  rows: Map<string, Row>;
  seq: number;
  gets: number;
  posts: number;
}

export function installSyncServer(): FakeServer {
  const s: FakeServer = { rev: 0, doc: null, rows: new Map(), seq: 0, gets: 0, posts: 0 };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const u = new URL(url, 'http://x');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/api/sync' && method === 'GET') return json(200, { rev: s.rev, doc: s.doc });
    if (u.pathname === '/api/sync' && method === 'PUT') {
      if (body.rev !== s.rev) return json(409, { error: { code: 'conflict', message: 'stale' }, rev: s.rev });
      s.rev++;
      s.doc = body.doc;
      return json(200, { rev: s.rev });
    }
    const toItem = (r: Row) => ({ kind: r.kind, id: r.id, updatedAt: r.at, ...(r.json === null ? { deleted: true } : { data: JSON.parse(r.json) }) });
    if (u.pathname === '/api/sync/items' && method === 'GET') {
      s.gets++;
      const since = Number(u.searchParams.get('since') ?? 0);
      const limit = Number(u.searchParams.get('limit') ?? 1000);
      const rows = [...s.rows.values()].filter((r) => r.seq > since).sort((a, b) => a.seq - b.seq);
      const page = rows.slice(0, limit);
      const more = rows.length > limit;
      return json(200, { items: page.map(toItem), cursor: more ? page.at(-1)!.seq : Math.max(since, s.seq), more });
    }
    if (u.pathname === '/api/sync/items' && method === 'POST') {
      s.posts++;
      const before = s.seq;
      const stale: unknown[] = [];
      for (const it of body.items as SyncItem[]) {
        if ('localAt' in it) throw new Error('a field that is never sent was sent');
        const k = `${it.kind}\u0000${it.id}`;
        const cur = s.rows.get(k);
        const j = it.deleted ? null : JSON.stringify(it.data);
        if (cur && cur.json === j && (cur.at === it.updatedAt || j === null)) continue;
        const wins = !cur || (it.base !== undefined ? cur.at === it.base : it.updatedAt > cur.at);
        if (!wins) {
          stale.push(toItem(cur!));
          continue;
        }
        s.rows.set(k, { kind: it.kind, id: it.id, json: j, at: it.updatedAt, seq: ++s.seq });
      }
      return json(200, { before, cursor: s.seq, accepted: body.items.length - stale.length, stale });
    }
    if (/^\/api\/secrets\//.test(u.pathname)) return json(200, {});
    return json(404, { error: { code: 'not_found', message: u.pathname } });
  });
  return s;
}

export type Snapshot = Record<string, unknown[]>;

export async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const t of db.tables) out[t.name] = await t.toArray();
  return out;
}

export async function restore(snap: Snapshot): Promise<void> {
  await sync.stop(true);
  for (const t of db.tables) {
    await t.clear();
    await t.bulkPut(snap[t.name] ?? []);
  }
  resetUnplayableCache();
}

export async function freshDevice(): Promise<void> {
  await sync.stop(true);
  db.close();
  await db.delete();
  await initDb();
  resetUnplayableCache();
}
