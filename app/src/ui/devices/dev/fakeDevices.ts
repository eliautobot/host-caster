// A stand-in for the `devices` singleton, for the component gallery of debug builds only (#/dev/components): every
// phase of Your devices with sample devices, and actions that move between the phases like the real ones. Never
// imported by app code; DevComponents loads it only when VITE_HOSTCASTER_DEBUG=1 or in the dev server.
import type { AccountDevice, DeviceApproval, DevicesApi, DevicesPhase, DevicesState } from '@/core/devices/types';
import type { Track } from '@/core/types';

export type FakeScenario =
  | 'signed-out'
  | 'unsupported'
  | 'loading'
  | 'off'
  | 'off-others'
  | 'join'
  | 'pending'
  | 'pending-code'
  | 'pending-unchecked'
  | 'ready'
  | 'ready-ask'
  | 'ready-approving'
  | 'ready-connecting'
  | 'ready-offline-ask'
  | 'ready-clock'
  | 'reset'
  | 'ready-alone'
  | 'ready-web'
  | 'ready-stale'
  | 'error';

export const FAKE_SCENARIOS: { value: FakeScenario; label: string }[] = [
  { value: 'off', label: 'Off (set up)' },
  { value: 'off-others', label: 'Off, other devices' },
  { value: 'join', label: 'Join (connect)' },
  { value: 'pending', label: 'Pending (waiting)' },
  { value: 'pending-code', label: 'Pending (code shows)' },
  { value: 'pending-unchecked', label: 'Pending (approval not checked)' },
  { value: 'ready', label: 'Ready' },
  { value: 'ready-ask', label: 'Ready + new ask (connecting)' },
  { value: 'ready-approving', label: 'Ready + ask with code' },
  { value: 'ready-connecting', label: 'Ready + ask, connecting' },
  { value: 'ready-offline-ask', label: 'Ready + ask, device offline' },
  { value: 'ready-clock', label: 'Ready, clock off' },
  { value: 'reset', label: 'Reset (Start over elsewhere)' },
  { value: 'ready-alone', label: 'Ready, no others' },
  { value: 'ready-web', label: 'Ready on the web' },
  { value: 'ready-stale', label: 'Ready, refresh failed' },
  { value: 'loading', label: 'Loading' },
  { value: 'error', label: 'Error' },
  { value: 'signed-out', label: 'Signed out' },
  { value: 'unsupported', label: 'Unsupported' },
];

const MIN = 60_000;
const HOUR = 60 * MIN;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const KEY = 'K7QX-2M9T-HB4R-8WZD-N3PC-6FJV'; // gitleaks:allow (made-up recovery key)
/** typing this one in "Use recovery key" shows the wrong-key error */
export const FAKE_WRONG_KEY = 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA';

function device(over: Partial<AccountDevice> & Pick<AccountDevice, 'id' | 'name' | 'platform'>): AccountDevice {
  return {
    status: 'approved',
    serves: false,
    online: false,
    createdAt: Date.now() - 40 * 24 * HOUR,
    approvedAt: Date.now() - 40 * 24 * HOUR,
    publicKey: `pk-${over.id}`,
    ...over,
  };
}

/** sample devices (no real names) */
function sample(now: number) {
  const me = device({ id: 'dev-me', name: 'Living room PC', platform: 'desktop', serves: true, online: true, catalog: { rev: 3, count: 2318, size: 410_000, updatedAt: now - 2 * HOUR } });
  const meWeb = device({ id: 'dev-me', name: 'Chrome on Windows', platform: 'web', online: true });
  const phone = device({ id: 'dev-phone', name: 'Pixel 8 Pro', platform: 'android', serves: true, online: true, lastSeenAt: now, catalog: { rev: 9, count: 1234, size: 220_000, updatedAt: now - 20 * MIN } });
  const laptop = device({ id: 'dev-laptop', name: 'Office laptop', platform: 'desktop', serves: true, online: false, lastSeenAt: now - 2 * HOUR - 5 * MIN, catalog: { rev: 2, count: 842, size: 150_000, updatedAt: now - 3 * 24 * HOUR } });
  const tablet = device({ id: 'dev-tablet', name: 'Galaxy Tab S9', platform: 'android', serves: false, online: false, lastSeenAt: now - 3 * 24 * HOUR });
  const browser = device({ id: 'dev-web', name: 'Firefox on Mac', platform: 'web', online: false, lastSeenAt: now - 26 * HOUR });
  const asking = device({ id: 'dev-new', name: 'OnePlus 12', platform: 'android', status: 'pending', online: true, approvedAt: undefined, requestedAt: now - 2 * MIN, publicKey: 'pk-new' });
  return { me, meWeb, phone, laptop, tablet, browser, asking };
}

/** the sample 6-digit pairing code (the real one comes from both devices' keys and random numbers, pairing.ts) */
const SAMPLE_CODE = '482 913';

const EMPTY: DevicesState = { phase: 'signed-out', devices: [], connected: false, relay: true, canServe: false, sharedSongs: 0, activeStreams: 0 };

export function fakeState(scenario: FakeScenario, now = Date.now()): DevicesState {
  const s = sample(now);
  const base = { ...EMPTY, relay: true };
  const phase = (p: DevicesPhase) => p;
  switch (scenario) {
    case 'signed-out':
      return base;
    case 'unsupported':
      return { ...base, phase: phase('unsupported') };
    case 'loading':
      return { ...base, phase: phase('loading') };
    case 'error':
      return { ...base, phase: phase('error'), error: 'Could not reach the Host-Caster server' };
    case 'off':
      return { ...base, phase: phase('off'), canServe: true };
    case 'off-others':
      return { ...base, phase: phase('off'), canServe: true, devices: [{ ...s.phone, status: 'pending', serves: false, catalog: undefined }] };
    case 'join':
      return { ...base, phase: phase('join'), canServe: true, devices: [s.phone, s.laptop] };
    case 'pending':
    case 'pending-code':
    case 'pending-unchecked': {
      const me = { ...s.me, status: 'pending' as const, serves: false, catalog: undefined, requestedAt: now - MIN };
      return {
        ...base,
        phase: phase('pending'),
        canServe: true,
        me,
        connected: true,
        devices: [me, s.phone, s.laptop],
        ...(scenario === 'pending-code' ? { pairing: { from: s.phone.id, stage: 'code' as const, code: SAMPLE_CODE } } : {}),
        ...(scenario === 'pending-unchecked' ? { pairingError: 'That approval could not be checked. Approve again.' } : {}),
      };
    }
    case 'reset': {
      const me = { ...s.me, status: 'pending' as const, serves: false, catalog: undefined, resetBy: s.laptop.id, resetAt: now - 25 * MIN };
      return { ...base, phase: phase('reset'), canServe: true, me, resetBy: s.laptop.name, resetAt: now - 25 * MIN, devices: [me, s.phone, s.laptop] };
    }
    case 'ready-approving':
      return { ...fakeState('ready-ask', now), approvals: { [s.asking.id]: { deviceId: s.asking.id, stage: 'code', code: SAMPLE_CODE } } };
    case 'ready-connecting':
      return { ...fakeState('ready-ask', now), approvals: { [s.asking.id]: { deviceId: s.asking.id, stage: 'connecting' } } };
    case 'ready-offline-ask': {
      const st = fakeState('ready-ask', now);
      return {
        ...st,
        devices: st.devices.map((d) => (d.id === s.asking.id ? { ...d, online: false } : d)),
        approvals: { [s.asking.id]: { deviceId: s.asking.id, stage: 'offline', problem: 'offline' } },
      };
    }
    case 'ready-clock':
      return {
        ...fakeState('ready', now),
        clockOffMinutes: 7,
        error: 'The clock on Office laptop is off by 7 minutes. Set it to the right time so your devices can connect.',
      };
    case 'ready-alone':
      return { ...base, phase: phase('ready'), canServe: true, me: s.me, connected: true, sharedSongs: 2318, devices: [s.me] };
    case 'ready-web':
      return { ...base, phase: phase('ready'), canServe: false, me: s.meWeb, connected: true, devices: [s.meWeb, s.me, s.phone, s.laptop] };
    case 'ready-stale':
      return { ...fakeState('ready', now), error: 'Could not reach the Host-Caster server' };
    case 'ready-ask':
      return { ...base, phase: phase('ready'), canServe: true, me: s.me, connected: true, sharedSongs: 2318, activeStreams: 1, devices: [s.asking, s.me, s.phone, s.laptop, s.tablet, s.browser] };
    case 'ready':
    default:
      return { ...base, phase: phase('ready'), canServe: true, me: s.me, connected: true, sharedSongs: 2318, activeStreams: 1, devices: [s.me, s.phone, s.laptop, s.tablet, s.browser] };
  }
}

type Listener = (s: DevicesState) => void;

/** The stand-in: state per scenario, actions that move it like the real thing (with short waits). */
export class FakeDevices implements DevicesApi {
  private _state: DevicesState;
  private listeners = new Set<Listener>();
  /** the next action fails with this message (shows error lines) */
  failNext?: string;

  constructor(scenario: FakeScenario) {
    this._state = fakeState(scenario);
  }

  get state(): DevicesState {
    return this._state;
  }

  on(_event: 'change', cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  scenario(s: FakeScenario) {
    this.set(fakeState(s));
  }

  private set(next: DevicesState) {
    this._state = next;
    for (const l of this.listeners) l(next);
  }

  private patch(p: Partial<DevicesState>) {
    this.set({ ...this._state, ...p });
  }

  private async step(ms = 600) {
    await wait(ms);
    const fail = this.failNext;
    this.failNext = undefined;
    if (fail) throw new Error(fail);
  }

  private others() {
    return this._state.devices.filter((d) => d.id !== this._state.me?.id);
  }

  async start() {}
  stop() {}
  async refresh() {
    this.patch({ phase: 'loading' });
    await this.step(500);
    this.set(fakeState('ready'));
  }

  async setup() {
    await this.step(900);
    const me = sample(Date.now()).me;
    this.set({ ...this._state, phase: 'ready', me: { ...me, serves: false, catalog: undefined }, connected: true, devices: [{ ...me, serves: false, catalog: undefined }, ...this.others()] });
    return { recoveryKey: KEY };
  }

  async join() {
    await this.step();
    const me = { ...sample(Date.now()).me, status: 'pending' as const, serves: false, catalog: undefined, requestedAt: Date.now() };
    this.patch({ phase: 'pending', me, connected: true, resetBy: undefined, resetAt: undefined, devices: [me, ...this.others().filter((d) => d.id !== me.id)] });
    // a device with the key pairs with this one a moment later, like the real thing
    const from = this.others().find((d) => d.status === 'approved' && d.online)?.id;
    if (!from) return;
    await wait(1200);
    if (this._state.phase !== 'pending') return;
    this.patch({ pairing: { from, stage: 'checking' } });
    await wait(700);
    if (this._state.phase !== 'pending') return;
    this.patch({ pairing: { from, stage: 'code', code: SAMPLE_CODE } });
  }

  async recover(recoveryKey: string) {
    await this.step(900);
    if (recoveryKey.replace(/-/g, '') === FAKE_WRONG_KEY.replace(/-/g, '')) {
      throw new Error("That recovery key does not open your account's key. Check it and try again.");
    }
    const me = { ...this._state.me!, status: 'approved' as const };
    this.patch({ phase: 'ready', me, pairing: undefined, pairingError: undefined, devices: this._state.devices.map((d) => (d.id === me.id ? me : d)) });
  }

  async cancelJoin() {
    await this.step();
    this.patch({ phase: 'join', me: undefined, pairing: undefined, pairingError: undefined, devices: this.others() });
  }

  private setApproval(deviceId: string, a: DeviceApproval | undefined) {
    const approvals = { ...(this._state.approvals ?? {}) };
    if (a) approvals[deviceId] = a;
    else delete approvals[deviceId];
    this.patch({ approvals: Object.keys(approvals).length ? approvals : undefined });
  }

  async pair(deviceId: string) {
    const d = this._state.devices.find((x) => x.id === deviceId);
    const have = this._state.approvals?.[deviceId];
    if (!d || d.status !== 'pending' || have?.stage === 'connecting' || have?.stage === 'code') return;
    this.setApproval(deviceId, { deviceId, stage: 'connecting' });
    await wait(900);
    if (this._state.approvals?.[deviceId]?.stage !== 'connecting') return;
    this.setApproval(deviceId, d.online ? { deviceId, stage: 'code', code: SAMPLE_CODE } : { deviceId, stage: 'offline', problem: 'offline' });
  }

  cancelPair(deviceId: string) {
    this.setApproval(deviceId, undefined);
  }

  async approve(deviceId: string) {
    if (this._state.approvals?.[deviceId]?.stage !== 'code') throw new Error('Wait until the code shows on both devices, then approve.');
    await this.step();
    this.setApproval(deviceId, undefined);
    this.patch({ devices: this._state.devices.map((d) => (d.id === deviceId ? { ...d, status: 'approved', approvedAt: Date.now(), online: true } : d)) });
  }

  async deny(deviceId: string) {
    await this.step();
    this.setApproval(deviceId, undefined);
    this.patch({ devices: this._state.devices.filter((d) => d.id !== deviceId) });
  }

  async rename(deviceId: string, name: string) {
    await this.step(400);
    const devices = this._state.devices.map((d) => (d.id === deviceId ? { ...d, name } : d));
    this.patch({ devices, me: devices.find((d) => d.id === this._state.me?.id) });
  }

  async remove(deviceId: string) {
    await this.step();
    this.patch({ devices: this._state.devices.filter((d) => d.id !== deviceId) });
  }

  async setServing(on: boolean) {
    await this.step(500);
    const me = { ...this._state.me!, serves: on };
    this.patch({ me, sharedSongs: on ? 2318 : 0, activeStreams: 0, devices: this._state.devices.map((d) => (d.id === me.id ? me : d)) });
  }

  async newRecoveryKey() {
    await this.step(700);
    return 'P4QZ-7HXN-2KD9-WRM3-B8TF-C6YG';
  }

  async resetKey() {
    await this.step(900);
    const me = { ...(this._state.me ?? sample(Date.now()).me), status: 'approved' as const };
    const others = this.others().map((d) => ({ ...d, status: 'pending' as const, serves: false, catalog: undefined, requestedAt: undefined }));
    this.patch({ phase: 'ready', me, devices: [me, ...others] });
    return { recoveryKey: 'X2MV-9QHT-4BNR-7DKC-W3PF-J8ZS' }; // gitleaks:allow (made-up recovery key)
  }

  isOnline(deviceId: string) {
    return this._state.devices.some((d) => d.id === deviceId && d.online);
  }

  deviceName(deviceId: string) {
    return this._state.devices.find((d) => d.id === deviceId)?.name;
  }
}

/** sample songs on the stand-in's devices (remote tracks; never written to the database) */
export function fakeRemoteTracks(now = Date.now()): Track[] {
  const songs: [string, string, string, number][] = [
    ['Harbor Lights', 'Wren & Lowe', 'Tidewater', 2014],
    ['Northern Line', 'Coastal Static', 'Kingfisher', 2018],
    ['Slow Burn', 'Mara Quill', 'Late Gold', 2018],
    ['Gold Coast', 'Ida Wren', 'Shoreline', 2021],
    ['Lanterns', 'Ida Wren', 'Shoreline', 2021],
    ['Night Drive', 'Juno Park', 'City at Four', 2019],
    ['Paper Planes', 'Juno Park', 'City at Four', 2019],
    ['Glass Hours', 'Atlas Sound Co.', 'Weather Notes', 2016],
    ['Open Water', 'Atlas Sound Co.', 'Weather Notes', 2016],
    ['First Light', 'Nell & the Coast', 'Morning Line', 2022],
  ];
  const make = (deviceId: string, i: number, [title, artist, album, year]: (typeof songs)[number]): Track => ({
    id: `rmt-${deviceId}-s${i}`,
    createdAt: now,
    updatedAt: now,
    title,
    artist,
    album,
    year,
    durationMs: 150_000 + i * 17_000,
    source: 'remote',
    ref: `${deviceId}/s${i}`,
    playCount: 0,
    addedAt: now - i * HOUR,
    trackNo: (i % 5) + 1,
  });
  return [...songs.map((s, i) => make('dev-phone', i, s)), ...songs.slice(0, 7).map((s, i) => make('dev-laptop', i + 20, s))];
}
