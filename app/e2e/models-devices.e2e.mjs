// A brain that runs on another of the person's devices, end to end: two browsers, one account, a real server with
// no relay (like the online service). A shares like the desktop app and reaches a local model server (a stand-in
// thinking model, fixtures/fake-llm.mjs); B's hosts use that brain through A over the Your devices link. Checks: B's
// chat answers through A; with A gone, B's hosts say A is offline (and that its backup, Host-Caster AI, cannot stand
// in on this server) within seconds instead of hanging; A back, B's chat answers again on its own (no reload).
//   node e2e/models-devices.e2e.mjs <distDir>       dist: VITE_HOSTCASTER_DEBUG=1 npx vite build --outDir <dir>
// env: PORT (8821)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { startFakeLlm } from './fixtures/fake-llm.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? '/tmp/hc-brains-dist');
const port = Number(process.env.PORT ?? 8821);
const base = `http://127.0.0.1:${port}`;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${String(detail).slice(0, 220)})` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(page, fn, ms = 20000, arg) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await page.evaluate(fn, arg).catch(() => undefined);
    if (v) return v;
    await wait(250);
  }
  return undefined;
}

const llm = await startFakeLlm({ think: 1500 });
const server = spawn(process.execPath, ['src/index.js'], {
  cwd: resolve(here, '../../server'),
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PUBLIC_URL: base, DATA_DIR: mkdtempSync(join(tmpdir(), 'hc-models-devices-')), APP_DIST: dist, ALLOW_LOCAL_ACCOUNTS: 'true', DEVICE_RELAY: 'off', ICE_SERVERS: 'none', LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
for (let i = 0; i < 150; i++) {
  if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
  await wait(100);
}
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const email = 'pat@example.test';
const password = 'a good long password';
const api = (page, method, path, body) =>
  page.evaluate(async ([m, p, b]) => (await fetch(p, { method: m, headers: { 'x-hostcaster': '1', ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined })).status, [method, path, body]);
const dev = (page) => page.evaluate(() => window.__hostcaster.devices.devices.state);

try {
  // ---- A: shares like the desktop app ------------------------------------------------------------------------------
  const Actx = await browser.newContext();
  let A = await Actx.newPage();
  await A.goto(`${base}/#/library`);
  check('A: account made', (await api(A, 'POST', '/api/auth/local/signup', { email, password, name: 'Pat' })) === 201);
  await A.evaluate(() => window.__hostcaster.devices.forceServe(true));
  await A.reload();
  await until(A, () => window.__hostcaster?.devices?.devices?.state.phase === 'off', 20000);
  await A.evaluate(() => window.__hostcaster.devices.devices.setup());
  await A.evaluate(() => window.__hostcaster.devices.devices.setServing(true));
  const aId = (await dev(A)).me.id;

  // ---- B: same account, approved by A ----------------------------------------------------------------------------
  const Bctx = await browser.newContext();
  const B = await Bctx.newPage();
  await B.goto(`${base}/#/library`);
  check('B: signed in', (await api(B, 'POST', '/api/auth/local/login', { email, password })) === 200);
  await B.reload();
  await until(B, () => window.__hostcaster?.devices?.devices?.state.phase === 'join', 20000);
  await B.evaluate(() => window.__hostcaster.devices.devices.join());
  const bId = (await dev(B)).me.id;
  await until(A, (id) => window.__hostcaster.devices.devices.state.devices.some((x) => x.id === id && x.status === 'pending'), 20000, bId);
  await A.evaluate((id) => window.__hostcaster.devices.devices.pair(id), bId);
  await until(A, (id) => window.__hostcaster.devices.devices.state.approvals?.[id]?.stage === 'code', 20000, bId);
  await A.evaluate((id) => window.__hostcaster.devices.devices.approve(id), bId);
  check('B: approved', (await until(B, () => window.__hostcaster.devices.devices.state.phase === 'ready', 20000)) === true);
  await until(B, () => typeof window.__hostcaster?.devices?.linkStats === 'function', 10000);

  // ---- the brain on A (a thinking model on A's own network), used by B's hosts; its backup: Host-Caster AI --------
  const now = Date.now();
  const brain = { id: 'pc-brain', name: 'LM Studio', kind: 'openai', preset: 'lmstudio', baseUrl: llm.base, model: 'thinker', transport: 'device', runsOn: { deviceId: aId }, fallbackId: 'hc-air', createdAt: now, updatedAt: now };
  const backup = { id: 'hc-air', name: 'Host-Caster AI', kind: 'hostcaster', model: 'hostcaster', transport: 'server', createdAt: now, updatedAt: now };
  for (const p of [A, B]) await p.evaluate(async (bs) => { for (const b of bs) await window.__hostcaster.db.saveBrain(b); }, [brain, backup]);
  await B.evaluate(async () => {
    const db = window.__hostcaster.db;
    const maya = await db.getHost('seed-host-maya');
    await db.saveHost({ ...maya, brainId: 'pc-brain' });
    const st = await db.getStation('seed-station-881');
    await db.saveStation({ ...st, id: 'lab-pc', name: 'Lab', hostIds: ['seed-host-maya'] });
    const s = await db.getSettings();
    await db.saveSettings({ ...s, activeStationId: 'lab-pc' });
    window.__hostcaster.call.chat.setOpen(true);
  });
  const chat = async (text, ms = 60000) => {
    const n = await B.evaluate(() => window.__hostcaster.call.chat.state.messages.length);
    // the model's reasoning as it streams from A, through the link
    await B.evaluate(() => {
      window.__liveReasoning = '';
      window.__liveOff?.();
      window.__liveOff = window.__hostcaster.call.chat.on((st) => {
        if (st.live?.reasoning) window.__liveReasoning = st.live.reasoning;
      });
    });
    const t0 = Date.now();
    void B.evaluate((t) => window.__hostcaster.call.chat.send(t), text);
    await until(B, (k) => window.__hostcaster.call.chat.state.messages.slice(k).some((x) => x.who === 'host' && (x.text || x.notice)) && !window.__hostcaster.call.chat.state.busy, ms, n);
    const r = await B.evaluate((k) => window.__hostcaster.call.chat.state.messages.slice(k).filter((x) => x.who === 'host'), n);
    const reasoning = await B.evaluate(() => window.__liveReasoning);
    return { secs: (Date.now() - t0) / 1000, text: r.map((x) => x.text).join(' '), notice: r.map((x) => x.notice).filter(Boolean).join(' '), reasoning };
  };
  const llmCalls = () => llm.log.length;

  let c0 = llmCalls();
  let r = await chat('Hi Maya, are you there?');
  check('B: the hosts answer with the brain on A (through the link)', !r.notice && /tuning in/i.test(r.text) && llmCalls() > c0, `${r.secs}s ${r.notice || r.text}`);
  check("B: the model's reasoning streamed live from A through the link", /think about what a radio host would say/i.test(r.reasoning), r.reasoning.slice(0, 80));

  // ---- A goes away --------------------------------------------------------------------------------------------------
  await A.close();
  check('B: sees A go offline', (await until(B, (id) => !window.__hostcaster.devices.devices.isOnline(id), 40000, aId)) === true);
  c0 = llmCalls();
  r = await chat('Hello again?');
  check('B: says A is offline within seconds (no hang), and why the backup cannot stand in', r.secs < 30 && /offline|reach/i.test(r.notice) && /Host-Caster AI/i.test(r.notice) && llmCalls() === c0, `${r.secs}s ${r.notice}`);

  // ---- A comes back: B's hosts answer again by themselves ------------------------------------------------------
  A = await Actx.newPage();
  await A.goto(`${base}/#/library`);
  const back = await until(B, (id) => window.__hostcaster.devices.devices.isOnline(id), 60000, aId);
  check('B: sees A back without a reload', back === true);
  c0 = llmCalls();
  r = await chat('Are you back?');
  check('B: the hosts answer through A again', !r.notice && Boolean(r.text) && llmCalls() > c0, `${r.secs}s ${r.notice || r.text}`);
  // the thinking model kept thinking through A: no reasoning switch, no token limit, streamed through the link
  const asked = llm.log.filter((e) => e.model === 'thinker' && e.budget !== 8);
  check('the model on A kept thinking, never capped, streamed', asked.length > 0 && asked.every((e) => !e.switched && e.noLimit && e.stream) && asked.some((e) => e.reasoning > 0), JSON.stringify(llm.log.slice(-2)));
} catch (err) {
  check('run', false, String(err?.stack ?? err).slice(0, 400));
} finally {
  await browser.close();
  server.kill();
  await llm.stop();
}
console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
process.exit(failed ? 1 : 0);
