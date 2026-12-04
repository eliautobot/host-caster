// Your devices: whether THIS device lets the account's other devices use the models that run on it (the gateway,
// gateway.ts). Its own switch, apart from "Share my music": "Let my other devices use the models on this computer"
// (kv `models:serve`, this device only; on unless turned off). It serves while the switch is on, this is an app (the
// desktop or phone app; a browser tab never serves) and at least one brain, voice or speech-to-text provider of the
// account is placed on this device (runsOn); a ChatGPT plan brain counts in the desktop app, which runs it.
import { liveQuery, type Subscription } from 'dexie';
import { isPlanBrain, placeable, type ModelKind } from '../ai/place';
import { db } from '../db/db';
import { kvGet, kvSet } from '../db/kv';
import { createEmitter } from '../util/emitter';
import type { GatewayProvider } from './gateway';

const KEY = 'models:serve';

export interface ModelShareState {
  /** the switch (true unless the person turned it off) */
  enabled: boolean;
  /** providers placed on this device */
  placed: number;
  /** this platform can answer (an app, not a browser tab) */
  canServe: boolean;
  /** model requests being answered right now */
  active: number;
}

type Row = { kind: string; baseUrl?: string; runsOn?: { deviceId: string } | null };

/** providers of a list placed on device `me` (ChatGPT plan brains only where `plans`: the desktop app runs them) */
export const placedOn = (kind: ModelKind, rows: Row[], me: string, plans = false): number =>
  rows.filter((r) => r.runsOn?.deviceId === me && placeable(kind, r) && (plans || !isPlanBrain(kind, r))).length;

class ModelShare {
  private s: ModelShareState = { enabled: true, placed: 0, canServe: false, active: 0 };
  private events = createEmitter<{ change: ModelShareState }>();
  private sub?: Subscription;
  private me?: string;
  private loaded = false;

  get state(): ModelShareState {
    return this.s;
  }

  on(cb: (s: ModelShareState) => void): () => void {
    return this.events.on('change', cb);
  }

  private set(patch: Partial<ModelShareState>) {
    const next = { ...this.s, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.s)) return;
    this.s = next;
    this.events.emit('change', next);
  }

  /** this device answers model requests now */
  serving(): boolean {
    return this.s.enabled && this.s.canServe && this.s.placed > 0;
  }

  /** watch this device's placed providers (`me` = its id on Your devices; `plans`: it runs ChatGPT plan brains) */
  start(me: string, canServe: boolean, plans = false): void {
    this.set({ canServe });
    if (!this.loaded) {
      this.loaded = true;
      void kvGet<boolean>(KEY)
        .then((r) => this.set({ enabled: r?.value !== false }))
        .catch(() => undefined);
    }
    if (this.me === me && this.sub) return;
    this.sub?.unsubscribe();
    this.me = me;
    this.sub = liveQuery(async () => {
      const [brains, voices, stt] = await Promise.all([db.brains.toArray(), db.voices.toArray(), sttRows()]);
      return placedOn('brain', brains, me, plans) + placedOn('voice', voices, me) + placedOn('stt', stt, me);
    }).subscribe({ next: (placed) => this.set({ placed }), error: () => undefined });
  }

  stop(): void {
    this.sub?.unsubscribe();
    this.sub = undefined;
    this.me = undefined;
    this.set({ placed: 0, active: 0 });
  }

  async setEnabled(on: boolean): Promise<void> {
    await kvSet(KEY, on);
    this.set({ enabled: on });
  }

  setActive(active: number): void {
    this.set({ active });
  }
}

/** speech-to-text providers */
function sttRows(): Promise<Row[]> {
  return db.sttProviders.toArray();
}

export const modelShare = new ModelShare();

/** A provider record of this device for the gateway. */
export async function localProvider(kind: ModelKind, id: string): Promise<GatewayProvider | undefined> {
  if (kind === 'brain') return db.brains.get(id);
  if (kind === 'voice') return db.voices.get(id);
  return db.sttProviders.get(id);
}
