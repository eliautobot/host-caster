// Now Playing and the player bar fit the screen, end to end on a debug build (VITE_HOSTCASTER_DEBUG=1) with the real
// server:   node e2e/np-layout.e2e.mjs <distDir> [shotsDir]
// Phones (360x800, 390x844, 412x915 with a status bar and a gesture bar; 360x640 short), tablets (1200x750 and
// 1280x800 with Android's status bar and taskbar, 1024x768, 960x600) and computers (1280x720, 1440x900, 1920x1080),
// on air while idle and with 1, 3 and 7 quick answers up (scripted breaks through radio.air): nothing scrolls, nothing
// leaves the screen or sits under the system bars, no two rows overlap, the cards sit above the hosts' card, the
// cover shrinks smoothly while a card comes up (no jump) and grows back when the cards leave. The player bar (900 to
// 1920 wide, on air with cards): the hosts, Call, Message, the answer chip, the queue button and the volume never
// overlap and stay inside the bar. Shots of every state go to shotsDir.
// env: PORT (8733), ONLY (substring of a case name)
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { loadConfig } from '../../server/src/config.js';
import { createServer } from '../../server/src/index.js';

const dist = resolve(process.argv[2] ?? '/tmp/hc-0117-dist');
const shots = resolve(process.argv[3] ?? '/tmp/hc-0117-shots');
const port = Number(process.env.PORT ?? 8733);
const base = `http://localhost:${port}`;
mkdirSync(shots, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` (${String(detail).slice(0, 300)})` : ''}`);
};

const dataDir = mkdtempSync(join(tmpdir(), 'hc-np-layout-'));
const config = loadConfig({ PORT: String(port), PUBLIC_URL: base, DATA_DIR: dataDir, APP_DIST: dist, HOST: '127.0.0.1', CHATGPT_PLAN: '0' });
const server = await createServer(config, { logger: false });
await server.listen({ port, host: '127.0.0.1' });

const now = Date.now();
const you = { type: 'you', label: 'You said it on a call-in' };
const item = (id, what, kind = 'todo', over = {}) => ({ id, createdAt: now - 3_600_000, updatedAt: now - 3_600_000, status: 'open', key: `seed:${id}`, source: you, what, kind, ...over });
const ITEMS = [
  item('q-bill', 'Pay the electric bill before the weekend', 'bill'),
  item('q-invite', 'Answer the invitation: PT INIT EVAL PEDS with Adrienne Wadsworth for Elena', 'invite', { source: { type: 'event', id: 'cal:1', label: 'Invitation' } }),
  item('q-quotes', 'Send the three vendor quotes to Dana'),
  item('q-reply', 'Sam asks: can you confirm the venue by Thursday?', 'todo', { who: 'Sam Ortiz', source: { type: 'email', id: 'm1', label: 'Email from Sam Ortiz' } }),
  item('q-dentist', 'Call the dentist to move the cleaning'),
  item('q-parcel', 'Pick up the parcel at the post office', 'delivery'),
  item('q-rent', 'Transfer the rent for December', 'bill'),
];
const LONG =
  'This one might be done: answer the invitation for Elena with Adrienne Wadsworth. Call in and say done, and I will tick it off. In your inbox there is a message from Zillow about the apartment on 1st Street.';
const B1 = [{ text: LONG, items: ['q-invite'] }];
const B2 = [
  { text: 'Quick one: the electric bill is due before the weekend.', items: ['q-bill'] },
  { text: 'Did the three vendor quotes go out to Dana yet?', items: ['q-quotes'], asks: ['q-quotes'] },
];
const B4 = [
  { text: 'Sam wants you to confirm the venue by Thursday.', items: ['q-reply'] },
  { text: 'Call the dentist to move that cleaning.', items: ['q-dentist'] },
  { text: 'Your parcel is waiting at the post office.', items: ['q-parcel'] },
  { text: 'And the rent for December goes out in two days.', items: ['q-rent'] },
];

/** In the page: silent clips, a silent song with a long title, the station on air, scripted breaks via radio.air. */
function installHelpers() {
  const wav = (seconds, rate = 8000) => {
    const n = Math.round(seconds * rate);
    const buf = new ArrayBuffer(44 + n);
    const v = new DataView(buf);
    const s = (o, str) => [...str].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    s(0, 'RIFF');
    v.setUint32(4, 36 + n, true);
    s(8, 'WAVE');
    s(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate, true);
    v.setUint16(32, 1, true);
    v.setUint16(34, 8, true);
    s(36, 'data');
    v.setUint32(40, n, true);
    new Uint8Array(buf, 44).fill(128);
    return new Blob([buf], { type: 'audio/wav' });
  };
  window.__np = {
    lines: [],
    async setup(items) {
      const g = window.__hostcaster;
      const db = g.db;
      await db.db.tracker.bulkPut(items);
      const s = await db.getSettings();
      await db.saveSettings({ connections: { ...s.connections, news: { enabled: false } } });
      const st = await db.getStation(s.activeStationId);
      await db.saveStation({ ...st, talkEvery: 99, newsFeeds: [] });
      if (!(await db.listTracks()).some((t) => t.album === 'Layout Tests')) {
        for (const [i, title] of ['Drain STH - Enter My Mind (Live at the Hall, Remastered)', 'Home Is Such A Lonely Place'].entries()) {
          const audio = await db.putBlob(wav(600));
          await db.saveTracks([{ title, artist: 'Test Band', album: 'Layout Tests', trackNo: i + 1, durationMs: 600_000, source: 'local', ref: audio.id, playCount: 0, addedAt: Date.now(), file: { name: `${i}.wav`, size: 1, mime: 'audio/wav' } }]);
        }
      }
      g.radio.on('line', (l) => window.__np.lines.push({ text: l.text, items: l.items ?? [], at: Date.now() }));
      await g.radio.start(s.activeStationId, { restart: true });
      window.__np.stationId = s.activeStationId;
    },
    async air(lines, lineSec = 1.4) {
      const g = window.__hostcaster;
      const db = g.db;
      const station = await db.getStation(window.__np.stationId);
      const hosts = (await Promise.all(station.hostIds.map((id) => db.getHost(id)))).filter(Boolean);
      const ids = [...new Set(lines.flatMap((l) => l.items ?? []))];
      const b = {
        station,
        hosts,
        plan: { kind: 'regular', items: [], lines: lines.length },
        packet: { tracker: { lines: [], ids, spoken: [], asks: lines.flatMap((l) => l.asks ?? []) } },
        lines: lines.map((l, i) => ({ hostId: hosts[i % hosts.length].id, text: l.text, ...(l.items ? { items: l.items } : {}), ...(l.asks ? { asks: l.asks } : {}) })),
        clips: lines.map(() => ({ kind: 'audio', blob: wav(lineSec) })),
        mode: 'builtin',
        tookMs: 0,
        airAt: Date.now(),
      };
      await g.radio.air(b, 'over', new AbortController().signal, { chime: false });
    },
    cards: () => document.querySelectorAll('.aw-np .aw-qa--sheet .aw-qa__slot:not(.is-leaving) .aw-qa__card').length,
    /** the cover's width every frame for `ms` */
    async sample(ms) {
      const out = [];
      const t0 = performance.now();
      await new Promise((done) => {
        const tick = () => {
          const a = document.querySelector('.aw-np__art');
          out.push([performance.now(), a ? a.getBoundingClientRect().width : 0]);
          if (window.__npDebug) {
            const h = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? -1);
            window.__npDebug.push(`${h('.aw-np__stage')}/${h('.aw-np .aw-qa--sheet')}/${h('.aw-np .aw-onair--sheet')}/${h('.aw-np__info')}`);
          }
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else done();
        };
        requestAnimationFrame(tick);
      });
      return out;
    },
    measure() {
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width && !r.height) return null;
        return { top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10, left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
      };
      const q = (sel) => rect(document.querySelector(sel));
      const over = (sel) => {
        const el = document.querySelector(sel);
        return el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
      };
      const firstButtons = document.querySelector('.aw-np .aw-qa--sheet .aw-qa__slot:not(.is-leaving) .aw-qa__buttons');
      // anything between the player and the page that has been scrolled (an overflow: hidden box can be, by script)
      const scrolled = [];
      for (let el = document.querySelector('.aw-np__player'); el; el = el.parentElement) {
        if (el.scrollTop > 0.5 && !el.matches('.aw-np__player')) scrolled.push(`${el.className || el.tagName}:${Math.round(el.scrollTop)}`);
      }
      return {
        scrolled,
        rows: {
          header: q('.aw-np__top'),
          stage: q('.aw-np__stage'),
          info: q('.aw-np__info'),
          scrub: q('.aw-np .aw-scrub--sheet'),
          transport: q('.aw-np__player .aw-transport--lg'),
          qa: q('.aw-np .aw-qa--sheet'),
          onair: q('.aw-np .aw-onair--sheet'),
          volume: q('.aw-np__extras'),
          tabs: q('.aw-np__tabs'),
        },
        art: q('.aw-np__art'),
        player: q('.aw-np__player'),
        firstButtons: rect(firstButtons),
        overflow: { sheet: over('.aw-sheet--full .aw-sheet__body'), player: over('.aw-np__player') },
        vh: innerHeight,
        vw: innerWidth,
      };
    },
    /** the player bar's right side: every visible control's box */
    bar() {
      const side = document.querySelector('.aw-playerbar__side');
      const bar = document.querySelector('.aw-playerbar');
      const center = document.querySelector('.aw-playerbar__center');
      if (!side || !bar) return null;
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width };
      };
      const parts = [];
      for (const el of side.querySelectorAll('button, [role="slider"], input[type="range"], .aw-onair__who, .aw-onair__name')) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility === 'hidden') continue;
        // a button inside another listed element (e.g. the avatars' buttons) is checked through its parent
        parts.push({ name: el.getAttribute('aria-label') || el.className.toString().split(' ')[0] || el.tagName, ...box(el) });
      }
      return { side: box(side), bar: box(bar), center: center ? box(center) : null, parts };
    },
  };
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const errors = [];

async function open(c) {
  const ctx = await browser.newContext({ viewport: { width: c.w, height: c.h }, colorScheme: 'dark', deviceScaleFactor: c.w < 500 ? 2 : 1, hasTouch: c.w < 1300 && c.st > 0 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${c.name}: ${e.message}`));
  // the system bars of an Android phone or tablet: the app reads them through --safe-* (tokens.css)
  await page.addInitScript(([st, sb]) => {
    const css = `html:root { --safe-top: ${st}px !important; --safe-bottom: ${sb}px !important; }`;
    const add = () => {
      const s = document.createElement('style');
      s.textContent = css;
      document.head.append(s);
    };
    if (document.head) add();
    else document.addEventListener('DOMContentLoaded', add);
  }, [c.st, c.sb]);
  await page.goto(`${base}/#/welcome`);
  const skip = page.getByRole('button', { name: /Skip setup|Set up later/ }).first();
  if (await skip.waitFor({ timeout: 8000 }).then(() => true, () => false)) await skip.click();
  await page.goto(`${base}/#/`);
  await page.waitForFunction(() => window.__hostcaster?.db?.db && window.__hostcaster?.quick, null, { timeout: 30000 });
  await page.evaluate(installHelpers);
  await page.evaluate((items) => window.__np.setup(items), ITEMS);
  await page.waitForFunction(() => window.__hostcaster.radio.state.onAir, null, { timeout: 15000 });
  return { ctx, page };
}

/** every row on the screen between the system bars, in order, none overlapping, nothing scrolling */
function judge(c, state, m, { allowScroll = false } = {}) {
  const tag = `[${c.name} ${state}]`;
  if (process.env.DEBUG) console.log(tag, JSON.stringify(Object.fromEntries(Object.entries(m.rows).map(([k, r]) => [k, r && `${r.top}-${r.bottom} (${r.h})`]))), 'art', m.art?.w, JSON.stringify(m.overflow));
  const top = c.st - 0.5;
  const bottom = m.vh - c.sb + 0.5;
  const rows = Object.entries(m.rows).filter(([, r]) => r);
  const off = rows.filter(([, r]) => r.top < top || r.bottom > bottom).map(([k, r]) => `${k} ${r.top}-${r.bottom}`);
  check(`${tag} nothing around the player is scrolled`, m.scrolled.length === 0, m.scrolled.join(', '));
  if (!allowScroll) {
    check(`${tag} nothing scrolls`, m.overflow.sheet <= 1 && m.overflow.player <= 1, JSON.stringify(m.overflow));
    check(`${tag} every row between the system bars (${c.st}..${m.vh - c.sb})`, off.length === 0, off.join(', '));
  }
  // a scrolling column passes under the header and the tabs: then only its own rows are compared
  const keys = allowScroll && m.overflow.player > 1 ? ['stage', 'info', 'scrub', 'transport', 'qa', 'onair', 'volume'] : ['header', 'stage', 'info', 'scrub', 'transport', 'qa', 'onair', 'volume', 'tabs'];
  const order = keys.map((k) => [k, m.rows[k]]).filter(([, r]) => r);
  // side by side (landscape): the cover's stage beside the title, time and transport is not an overlap
  const beside = (a, z) => a.right <= z.left + 1 || z.right <= a.left + 1;
  const overlaps = [];
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const [an, a] = order[i];
      const [zn, z] = order[j];
      if (a.bottom > z.top + 1 && z.bottom > a.top + 1 && !beside(a, z)) overlaps.push(`${an}/${zn} ${a.top}-${a.bottom} vs ${z.top}-${z.bottom}`);
    }
  }
  check(`${tag} no two rows overlap`, overlaps.length === 0, overlaps.join(', '));
  if (m.art && m.rows.stage) check(`${tag} the cover fits its stage`, m.art.top >= m.rows.stage.top - 1 && m.art.bottom <= m.rows.stage.bottom + 1 && m.art.w >= 90, JSON.stringify({ art: m.art, stage: m.rows.stage }));
  if (m.rows.qa) {
    check(`${tag} the cards sit above the hosts' card`, !m.rows.onair || m.rows.qa.bottom <= m.rows.onair.top + 1, JSON.stringify([m.rows.qa, m.rows.onair]));
    // inside what the player shows (a scrolling column brings the card into view by itself, QuickAnswers)
    const lo = Math.max(top, m.player?.top ?? top);
    const hi = Math.min(bottom, m.player?.bottom ?? bottom, m.rows.qa.bottom + 1);
    check(`${tag} the first card's buttons are on the screen`, Boolean(m.firstButtons) && m.firstButtons.top >= lo - 1 && m.firstButtons.bottom <= hi, JSON.stringify([m.firstButtons, m.rows.qa, m.player]));
  }
}

function judgeBar(name, b) {
  if (!b) return check(`[${name}] player bar present`, false);
  if (process.env.DEBUG) console.log(`[${name}] side ${Math.round(b.side.left)}-${Math.round(b.side.right)}`, b.parts.map((p) => `${p.name}@${Math.round(p.left)}+${Math.round(p.w)}`).join(' '));
  const issues = [];
  const ps = [...b.parts].sort((x, y) => x.left - y.left);
  for (let i = 1; i < ps.length; i++) {
    const a = ps[i - 1];
    const z = ps[i];
    // nested (the hosts' avatars hold their own buttons): fine; overlapping siblings are not
    const nested = (z.left >= a.left - 0.5 && z.right <= a.right + 0.5) || (a.left >= z.left - 0.5 && a.right <= z.right + 0.5);
    if (!nested && a.right > z.left + 1 && a.bottom > z.top && z.bottom > a.top) issues.push(`${a.name} ${Math.round(a.right)} > ${z.name} ${Math.round(z.left)}`);
  }
  for (const p of ps) if (p.right > b.bar.right + 0.5 || p.left < b.side.left - 0.5) issues.push(`${p.name} outside ${Math.round(p.left)}-${Math.round(p.right)}`);
  if (b.center && b.side.left < b.center.right - 0.5) issues.push(`side ${Math.round(b.side.left)} under center ${Math.round(b.center.right)}`);
  const names = ps.map((p) => p.name).join(' | ');
  check(`[${name}] player bar: nothing overlaps, everything inside`, issues.length === 0, `${issues.join('; ')} :: ${names}`);
  for (const need of [/Call/i, /Message|Text/i, /Queue/i, /Mute|Unmute/i]) check(`[${name}] player bar shows ${need.source}`, ps.some((p) => need.test(p.name)), names);
  // the slider folds into the mute button only on a very narrow side
  // (or beside the answer chip on a side up to 360 px: the slider stays in Now Playing)
  const chip = ps.some((p) => /quick answer/i.test(p.name));
  check(`[${name}] player bar shows the volume slider (side ${Math.round(b.side.w)} px)`, ps.some((p) => /^Volume$/i.test(p.name)) || b.side.w < 300 || (chip && b.side.w <= 360), names);
}

const CASES = [
  { name: 'phone-412x915', w: 412, h: 915, st: 32, sb: 24 },
  { name: 'phone-390x844', w: 390, h: 844, st: 47, sb: 34 },
  { name: 'phone-360x800', w: 360, h: 800, st: 24, sb: 16 },
  { name: 'phone-360x640', w: 360, h: 640, st: 24, sb: 0, tight: true },
  { name: 'tablet-1200x750', w: 1200, h: 750, st: 30, sb: 48 },
  { name: 'tablet-1280x800', w: 1280, h: 800, st: 24, sb: 48 },
  { name: 'tablet-1024x768', w: 1024, h: 768, st: 0, sb: 0 },
  { name: 'tablet-960x600', w: 960, h: 600, st: 24, sb: 48, tight: true },
  { name: 'desktop-1280x720', w: 1280, h: 720, st: 0, sb: 0 },
  { name: 'desktop-1440x900', w: 1440, h: 900, st: 0, sb: 0 },
  { name: 'desktop-1920x1080', w: 1920, h: 1080, st: 0, sb: 0 },
].filter((c) => !process.env.ONLY || c.name.includes(process.env.ONLY));

const measure = (page) => page.evaluate(() => window.__np.measure());
const shot = (page, c, state) => page.screenshot({ path: join(shots, `${c.name}-${state}.png`) });

try {
  for (const c of CASES) {
    const { ctx, page } = await open(c);
    // the player bar first (desktop layout), on air, idle and with an answer chip
    if (c.w >= 900) {
      await wait(800);
      judgeBar(`${c.name} bar idle`, await page.evaluate(() => window.__np.bar()));
    }
    await page.goto(`${base}/#/now-playing`);
    await wait(1200);
    let m = await measure(page);
    judge(c, 'on air', m);
    const idleArt = m.art?.w ?? 0;
    await shot(page, c, '0-idle');

    // 1 card (a long caption): sample the cover every frame while it comes up
    if (process.env.DEBUG) await page.evaluate(() => (window.__npDebug = []));
    const sampling = page.evaluate(() => window.__np.sample(1600));
    await page.evaluate((b) => void window.__np.air(b, 2.4), B1);
    const frames = await sampling;
    if (process.env.DEBUG) console.log('frames stage/qa/onair/info', await page.evaluate(() => (window.__npDebug ?? []).slice(0, 30).join(' ')));
    await page.waitForFunction(() => window.__np.cards() >= 1, null, { timeout: 8000 }).catch(() => {});
    // a short screen scrolls the card into view by itself (after 0.7 s, smoothly)
    await wait(c.tight ? 2000 : 700);
    m = await measure(page);
    judge(c, '1 card', m, { allowScroll: c.tight });
    await shot(page, c, '1-card');
    // speed in px per 60 Hz frame (the test browser draws fewer frames than a phone): no jump, never growing back
    // (over windows of at least 40 ms: two frames drawn a few ms apart say nothing about the speed)
    const steps = frames.slice(1).map(([t, w], i) => ({ drop: frames[i][1] - w, ms: Math.max(1, t - frames[i][0]) }));
    let fastest = 0;
    for (let i = 0; i < frames.length; i++) {
      const j = frames.findIndex(([t], k) => k > i && t - frames[i][0] >= 40);
      if (j < 0) break;
      fastest = Math.max(fastest, ((frames[i][1] - frames[j][1]) / (frames[j][0] - frames[i][0])) * 16.7);
    }
    const grew = Math.max(0, ...steps.map((x) => -x.drop));
    check(`[${c.name}] the cover shrinks smoothly as the card comes up (fastest ${fastest.toFixed(1)} px per frame, never grows)`, fastest <= 16 && grew <= 1.5, frames.map(([t, w]) => `${Math.round(t - frames[0][0])}:${w.toFixed(0)}`).join(','));
    if (idleArt) check(`[${c.name}] the cover makes room (${idleArt} -> ${m.art?.w})`, (m.art?.w ?? 0) <= idleArt + 1, '');

    // 3 cards, then 7 (folded behind +N more)
    await page.evaluate((b) => window.__np.air(b, 1.2), B2);
    await wait(900);
    judge(c, '3 cards', await measure(page), { allowScroll: c.tight });
    await shot(page, c, '3-cards');
    await page.evaluate((b) => window.__np.air(b, 1.0), B4);
    await wait(900);
    judge(c, '7 cards', await measure(page), { allowScroll: c.tight });
    await shot(page, c, '7-cards');

    if (c.w >= 900) {
      // another page than Home (Home shows the cards themselves): the bar carries the "N to answer" chip
      await page.goto(`${base}/#/library`);
      await wait(900);
      judgeBar(`${c.name} bar with cards`, await page.evaluate(() => window.__np.bar()));
      await shot(page, c, 'bar');
      await page.goto(`${base}/#/now-playing`);
      await wait(900);
    }

    // answer them all: the cover grows back to its size
    for (let i = 0; i < 12; i++) {
      const b = page.locator('.aw-np .aw-qa--sheet .aw-qa__slot:not(.is-leaving) .aw-qa__btn--primary').first();
      if (!(await b.count())) {
        const more = page.locator('.aw-np .aw-qa__more');
        if (await more.count()) await more.click().catch(() => {});
        else break;
        continue;
      }
      await b.click().catch(() => {});
      await wait(450);
    }
    await page.waitForFunction(() => !document.querySelector('.aw-np .aw-qa--sheet'), null, { timeout: 20000 }).catch(() => {});
    await wait(800);
    m = await measure(page);
    check(`[${c.name}] the cover grows back after the cards (${idleArt} -> ${m.art?.w})`, Math.abs((m.art?.w ?? 0) - idleArt) <= 2, JSON.stringify(m.art));
    judge(c, 'after', m, { allowScroll: c.tight });
    await ctx.close();
  }
  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  await server.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
