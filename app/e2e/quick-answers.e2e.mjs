// Quick answers on air, end to end on a debug build (VITE_HOSTCASTER_DEBUG=1) with the real server:
//   node e2e/quick-answers.e2e.mjs <distDir> [shotsDir]
// Scripted breaks air through the radio's own path (radio.air with silent voice clips), so the cards follow real line
// playback: breaks that bring up 1, 2 and 4 Your list items, each state shot at 390x844 and 1440x900, dark and light
// (appearing, several, the check after Done, the Undo, +N more, Home, the player chip, hidden), a frame sequence of a
// card coming up, and stress: many breaks in a row with answers, undo and no answer, rapid taps, a break cut short,
// a call mid-break, the hide timer and the hold on hover. Nothing may leave the app when an answer is tapped.
// env: PORT (8731)
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { loadConfig } from '../../server/src/config.js';
import { createServer } from '../../server/src/index.js';

const dist = resolve(process.argv[2] ?? '/tmp/hc-0115-dist');
const shots = resolve(process.argv[3] ?? '/tmp/hc-0115-shots');
const port = Number(process.env.PORT ?? 8731);
const base = `http://localhost:${port}`;
mkdirSync(shots, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const results = [];
const check = (name, ok, detail = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` (${String(detail).slice(0, 160)})` : ''}`);
  if (!ok) failed++;
  console.log(results.at(-1));
};

const dataDir = mkdtempSync(join(tmpdir(), 'hc-0115-'));
const config = loadConfig({ PORT: String(port), PUBLIC_URL: base, DATA_DIR: dataDir, APP_DIST: dist, HOST: '127.0.0.1', CHATGPT_PLAN: '0' });
const server = await createServer(config, { logger: false });
await server.listen({ port, host: '127.0.0.1' });

const now = Date.now();
const day = (n) => {
  const d = new Date(now + n * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const you = { type: 'you', label: 'You said it on a call-in' };
const item = (id, over) => ({ id, createdAt: now - 3_600_000, updatedAt: now - 3_600_000, status: 'open', key: `seed:${id}`, source: you, ...over });
const ITEMS = [
  item('q-bill', { what: 'Pay the electric bill', kind: 'bill', due: day(0), dueAllDay: true }),
  item('q-quotes', { what: 'Send the three vendor quotes to Dana', kind: 'todo', due: day(-1), dueAllDay: true, who: 'Dana Reyes' }),
  item('q-invite', { what: "Team dinner at Luigi's on Friday", kind: 'invite', due: new Date(now + 2 * 86_400_000).toISOString(), source: { type: 'event', id: 'cal:d1', label: 'Invitation from Sam Ortiz' } }),
  item('q-reply', { what: 'Sam asks: can you confirm the venue by Thursday?', kind: 'todo', who: 'Sam Ortiz', source: { type: 'email', id: 'm1', label: 'Email from Sam Ortiz' } }),
  item('q-dentist', { what: 'Call the dentist to move the cleaning', kind: 'todo' }),
  item('q-parcel', { what: 'Pick up the parcel at the post office', kind: 'delivery' }),
  item('q-rent', { what: 'Transfer the rent for December', kind: 'bill', due: day(2), dueAllDay: true }),
  ...Array.from({ length: 30 }, (_, i) => item(`s-${i}`, { what: `Stress errand ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'][i % 6]} ${i}`, kind: 'todo' })),
];

/** In the page: silent clips, two silent songs, the station, and a scripted break through radio.air. */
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
  window.__qa = {
    lines: [],
    async setup(items, theme) {
      const g = window.__hostcaster;
      const db = g.db;
      await db.db.tracker.bulkPut(items);
      const s = await db.getSettings();
      await db.saveSettings({ theme, connections: { ...s.connections, news: { enabled: false } } });
      const st = await db.getStation(s.activeStationId);
      await db.saveStation({ ...st, talkEvery: 99, newsFeeds: [] });
      if (!(await db.listTracks()).some((t) => t.title === 'Quiet One')) {
        for (const [i, title] of ['Quiet One', 'Quiet Two'].entries()) {
          const audio = await db.putBlob(wav(300));
          await db.saveTracks([{ title, artist: 'Test Band', album: 'Quick Tests', trackNo: i + 1, durationMs: 300_000, source: 'local', ref: audio.id, playCount: 0, addedAt: Date.now(), file: { name: `${title}.wav`, size: 1, mime: 'audio/wav' } }]);
        }
      }
      g.radio.on('line', (l) => window.__qa.lines.push({ text: l.text, items: l.items ?? [], at: Date.now() }));
      await g.radio.start(s.activeStationId, { restart: true });
      window.__qa.stationId = s.activeStationId;
    },
    /** lines: [{ text, items?, asks? }]; resolves when the break is over */
    async air(lines, lineSec = 2.2) {
      const g = window.__hostcaster;
      const db = g.db;
      const station = await db.getStation(window.__qa.stationId);
      const hosts = (await Promise.all(station.hostIds.map((id) => db.getHost(id)))).filter(Boolean);
      const ctrl = new AbortController();
      window.__qa.ctrl = ctrl;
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
      window.__qa.airing = g.radio.air(b, 'over', ctrl.signal, { chime: false });
      await window.__qa.airing;
    },
    // the visible stack: Now Playing is a sheet over Home, so Home's cards are in the page too (under the sheet)
    cards: () => {
      const scope = document.querySelector('.aw-qa--sheet') ?? document.querySelector('.aw-qa--popover') ?? document.querySelector('.aw-qa--home') ?? document;
      return [...scope.querySelectorAll('.aw-qa__slot:not(.is-leaving) .aw-qa__card')].map((c) => c.getAttribute('data-quick'));
    },
    state: () => window.__hostcaster.quick.state(),
  };
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const errors = [];
const outward = [];

async function open(w, h, theme, motion = 'no-preference') {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, deviceScaleFactor: w < 500 ? 2 : 1, reducedMotion: motion });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/#/welcome`);
  const skip = page.getByRole('button', { name: /Skip setup|Set up later/ }).first();
  if (await skip.waitFor({ timeout: 8000 }).then(() => true, () => false)) await skip.click();
  await page.goto(`${base}/#/`);
  await page.waitForFunction(() => window.__hostcaster?.db?.db && window.__hostcaster?.quick, null, { timeout: 30000 });
  await page.evaluate(installHelpers);
  await page.evaluate(([items, theme]) => window.__qa.setup(items, theme), [ITEMS, theme]);
  await page.waitForFunction(() => window.__hostcaster.radio.state.onAir, null, { timeout: 15000 });
  return { ctx, page };
}

const air = (page, lines, sec) => page.evaluate(([l, s]) => window.__qa.air(l, s), [lines, sec]);
const airBg = (page, lines, sec) => page.evaluate(([l, s]) => void window.__qa.air(l, s), [lines, sec]);
const cards = (page) => page.evaluate(() => window.__qa.cards());
const status = (page, id) => page.evaluate((i) => window.__hostcaster.db.db.tracker.get(i).then((x) => x?.status), id);
const snap = async (page, name, tag, el) => {
  const path = join(shots, `${name}-${tag}.png`);
  if (el) await page.locator(el).first().screenshot({ path });
  else await page.screenshot({ path });
  return path;
};
const until = async (page, fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);
const saved = [];

const B1 = [{ text: 'Good evening, night owls.' }, { text: 'Quick one: your electric bill is due today.', items: ['q-bill'] }, { text: 'Here is the next song.' }];
const B2 = [
  { text: 'Did the three vendor quotes go out to Dana yet?', items: ['q-quotes'], asks: ['q-quotes'] },
  { text: "And Sam invited you to the team dinner at Luigi's on Friday.", items: ['q-invite'] },
];
const B4 = [
  { text: 'Sam wants you to confirm the venue by Thursday.', items: ['q-reply'] },
  { text: 'Call the dentist to move that cleaning.', items: ['q-dentist'] },
  { text: 'Your parcel is waiting at the post office.', items: ['q-parcel'] },
  { text: 'And the rent for December goes out in two days.', items: ['q-rent'] },
];

try {
  for (const theme of ['dark', 'light']) {
    for (const [w, h, size] of [
      [...(process.env.PHONE ?? '390x844').split('x').map(Number), 'phone'],
      [1440, 900, 'desktop'],
    ]) {
      const tag = `${size}-${theme}`;
      const first = theme === 'dark' && size === 'phone';
      const { ctx, page } = await open(w, h, theme);
      await page.goto(`${base}/#/now-playing`);
      await wait(800);

      // ---- 1 item: the card shows when its line starts, not before
      const done1 = air(page, B1, 2.2);
      await until(page, () => window.__qa.lines.length >= 1, null);
      await wait(400);
      const before = await cards(page);
      await until(page, () => window.__qa.cards().length > 0, null);
      const lineAt = await page.evaluate(() => window.__qa.lines.at(-1));
      if (first) {
        // a frame sequence of the card coming up
        for (let f = 0; f < 8; f++) {
          saved.push(await snap(page, `frame-${f}`, tag));
          await wait(60);
        }
      } else await wait(120);
      saved.push(await snap(page, 'np-1-appearing', tag));
      check(`[${tag}] 1 item: no card before its line, one card at its line`, before.length === 0 && lineAt?.items?.includes('q-bill') && (await cards(page)).join() === 'q-bill', `${before} / ${JSON.stringify(lineAt)}`);
      // a phone: the card is on the screen, or a "1 to answer" pill points to it and brings it into view
      if (tag.startsWith('phone')) {
        const inView = () => page.evaluate(() => { const r = document.querySelector('.aw-qa--sheet')?.getBoundingClientRect(); return Boolean(r) && r.top < innerHeight - 40 && r.bottom > 0; });
        const shown = await inView();
        const pill = await page.locator('.aw-qa-jump').count();
        check(`[${tag}] the card is on the screen, or a pill points to it`, shown !== (pill === 1), `on screen ${shown}, pill ${pill}`);
        if (pill) {
          saved.push(await snap(page, 'np-1-pill', tag));
          await page.locator('.aw-qa-jump').click();
          await wait(900);
          check(`[${tag}] the pill brings the card into view`, (await inView()) && (await page.locator('.aw-qa-jump').count()) === 0);
        }
      }
      await done1;
      saved.push(await snap(page, 'np-1-after-line', tag));
      if (first) {
        const live = await page.evaluate(() => document.querySelector('[aria-live="polite"][aria-atomic="true"].sr-only')?.textContent ?? '');
        check('screen reader: the card is announced politely with its answers', /Pay the electric bill: Done, Snooze, Dismiss\./.test(live), live);
        const label = await page.locator('.aw-qa__btn').first().getAttribute('aria-label');
        check('buttons say what they answer', label === 'Done: Pay the electric bill', label);
      }

      // ---- 2 items: several cards, an ask; Yes shows the check, then the Undo
      await air(page, B2, 1.6);
      const two = await cards(page);
      check(`[${tag}] 2 items: three cards up, in order`, two.join() === 'q-bill,q-quotes,q-invite', two.join());
      const sets = await page.evaluate(() => window.__qa.state().cards.map((c) => c.set).join());
      check(`[${tag}] the answers fit: task, ask, invite`, sets === 'task,ask,invite', sets);
      saved.push(await snap(page, 'np-2-several', tag));
      const reqs = [];
      const onReq = (r) => {
        const u = new URL(r.url());
        if (u.pathname.startsWith('/api/') || !u.host.startsWith('localhost')) reqs.push(u.pathname);
      };
      page.on('request', onReq);
      await page.locator('.aw-qa--sheet [data-quick="q-quotes"] .aw-qa__btn', { hasText: 'Yes' }).click();
      await wait(380);
      saved.push(await snap(page, 'np-answered-check', tag));
      check(`[${tag}] Yes: ticked off, the check shows`, (await status(page, 'q-quotes')) === 'done' && (await page.locator('.aw-qa--sheet [data-quick="q-quotes"].is-closed .aw-qa__check').count()) === 1);
      await wait(1300);
      saved.push(await snap(page, 'np-undo', tag));
      // nothing wider than the screen with a long title in the Undo bar (a phone once got cards cut off at the right)
      const wide = await page.evaluate(() => [...document.querySelectorAll('.aw-qa__card, .aw-qa__undo')].map((el) => el.getBoundingClientRect()).some((r) => r.right > innerWidth + 1 || r.left < -1));
      check(`[${tag}] the cards and the Undo bar stay inside the screen`, !wide);
      check(`[${tag}] the answered card left; the Undo shows`, !(await cards(page)).includes('q-quotes') && (await page.locator('.aw-qa--sheet .aw-qa__undo').count()) === 1);
      await page.locator('.aw-qa--sheet .aw-qa__undo-btn').click();
      await until(page, () => window.__qa.cards().includes('q-quotes'), null, 3000);
      check(`[${tag}] Undo: the item is open again and its card is back`, (await status(page, 'q-quotes')) === 'open' && (await cards(page)).includes('q-quotes'));
      await wait(300);
      page.off('request', onReq);
      outward.push(...reqs);
      check(`[${tag}] nothing left the app on the taps`, reqs.length === 0, reqs.join(' '));

      // ---- 4 items: overflow folds into +N more
      await air(page, B4, 1.2);
      const total = await page.evaluate(() => window.__qa.state().cards.filter((c) => !c.answered).length);
      const shown = (await cards(page)).length;
      const max = size === 'phone' ? 3 : 4;
      check(`[${tag}] 4 items: ${total} up, ${max} shown, the rest in +N more`, total === 7 && shown === max && (await page.locator('.aw-qa--sheet .aw-qa__more').innerText()).includes(`+${total - max} more`), `${total}/${shown}`);
      saved.push(await snap(page, 'np-4-overflow', tag));
      await page.locator('.aw-qa--sheet .aw-qa__more').click();
      await wait(500);
      check(`[${tag}] +N more expands`, (await cards(page)).length === 7);
      saved.push(await snap(page, 'np-4-expanded', tag, '.aw-qa--sheet'));
      await page.locator('.aw-qa--sheet .aw-qa__more').click();

      // ---- Home and the player chip
      await page.goto(`${base}/#/`);
      await wait(700);
      check(`[${tag}] Home shows the cards under the station`, (await page.locator('.aw-qa--home .aw-qa__card').count()) > 0);
      saved.push(await snap(page, 'home-cards', tag));
      await page.goto(`${base}/#/library`);
      await wait(700);
      const chip = page.locator('.aw-qa-chip');
      check(`[${tag}] the player chip says how many wait`, (await chip.count()) === 1 && /7 to answer/.test(await chip.innerText()), await chip.innerText().catch(() => ''));
      saved.push(await snap(page, 'chip', tag));
      await chip.click();
      await wait(500);
      check(`[${tag}] the chip opens the cards`, (await page.locator('.aw-qa-pop .aw-qa__card').count()) === 3);
      saved.push(await snap(page, 'chip-open', tag));
      await page.locator('.aw-qa-pop .aw-qa__btn', { hasText: /Done|Replied/ }).first().click();
      await wait(400);
      saved.push(await snap(page, 'chip-answered', tag));
      await page.keyboard.press('Escape');

      // ---- no answer: hidden 45 s after the line (once), and the hold on hover (once)
      if (first) {
        await page.goto(`${base}/#/now-playing`);
        await page.evaluate(() => window.__hostcaster.quick.state().cards.forEach(() => undefined));
        const t0 = Date.now();
        await air(page, [{ text: 'Your electric bill, once more.', items: ['q-bill'] }], 1);
        const endAt = Date.now();
        const gone = await until(page, () => window.__qa.state().cards.length === 0, null, 60_000);
        const after = (Date.now() - endAt) / 1000;
        check('no answer: every card hides about 45 s after its line ended', gone && after > 43 && after < 48, `${after.toFixed(1)} s`);
        saved.push(await snap(page, 'np-hidden', tag));
        check('no answer: nothing changed on the items', (await status(page, 'q-bill')) === 'open' && (await status(page, 'q-invite')) === 'open', `${Date.now() - t0}`);
      }
      if (theme === 'dark' && size === 'desktop') {
        await page.goto(`${base}/#/now-playing`);
        await page.evaluate(() => window.__qa.state().cards.length);
        await air(page, [{ text: 'And the alpha errand.', items: ['s-0'] }], 1);
        const ended = Date.now();
        await wait(40_000);
        await page.locator('.aw-qa--sheet [data-quick="s-0"]').hover();
        await wait(12_000);
        const held = (await cards(page)).includes('s-0');
        await page.mouse.move(5, 5);
        await wait(5600);
        const left = (await cards(page)).includes('s-0');
        check('hover holds the card past its time; it goes a moment after', held && !left, `held ${held} left ${left} after ${((Date.now() - ended) / 1000).toFixed(0)} s`);
      }
      await ctx.close();
    }
  }

  // ---------------------------------------------------------------------------------------------- less motion
  {
    const { ctx, page } = await open(390, 844, 'dark', 'reduce');
    await page.goto(`${base}/#/now-playing`);
    await air(page, B2, 0.8);
    const anim = await page.evaluate(() => getComputedStyle(document.querySelector('.aw-qa--sheet .aw-qa__card')).animationName);
    check('less motion: the cards only fade', anim === 'aw-qa-fade', anim);
    await page.locator('.aw-qa--sheet [data-quick="q-quotes"] .aw-qa__btn', { hasText: 'Yes' }).click();
    await wait(200);
    saved.push(await snap(page, 'np-answered-check', 'phone-dark-reduced-motion'));
    await ctx.close();
  }

  // ---------------------------------------------------------------------------------------------- stress
  {
    const { ctx, page } = await open(1440, 900, 'dark');
    await page.goto(`${base}/#/now-playing`);
    const expect = new Map();
    let undone = 0;
    let maxUp = 0;
    for (let n = 0; n < 12; n++) {
      const ids = [`s-${(n * 2) % 30}`, `s-${(n * 2 + 1) % 30}`].slice(0, 1 + (n % 2));
      const lines = ids.map((id) => ({ text: `About ${id}.`, items: [id] }));
      await air(page, lines, 0.5);
      maxUp = Math.max(maxUp, await page.evaluate(() => window.__qa.state().cards.filter((c) => !c.answered).length));
      if (n % 3 === 0) {
        await page.locator(`.aw-qa--sheet [data-quick="${ids[0]}"] .aw-qa__btn`, { hasText: 'Done' }).click();
        expect.set(ids[0], 'done');
      } else if (n % 3 === 1) {
        await page.locator(`.aw-qa--sheet [data-quick="${ids[0]}"] .aw-qa__btn`, { hasText: 'Snooze' }).click();
        await page.waitForSelector('.aw-qa--sheet .aw-qa__undo-btn', { timeout: 3000 });
        await page.locator('.aw-qa--sheet .aw-qa__undo-btn').click();
        undone++;
        expect.set(ids[0], 'open');
      } // else: no answer
      await wait(150);
    }
    await wait(400);
    const st = await page.evaluate((ids) => Promise.all(ids.map((i) => window.__hostcaster.db.db.tracker.get(i).then((x) => [i, x?.status]))), [...expect.keys()]);
    const wrong = st.filter(([i, s]) => expect.get(i) !== s);
    check(`stress: 12 breaks in a row, answers and ${undone} undos all landed`, wrong.length === 0, JSON.stringify(wrong));
    check('stress: never more than 8 cards waiting', maxUp <= 8, String(maxUp));

    // rapid taps: one answer per card; tapping every card at once answers each once
    await air(page, [{ text: 'Three at once.', items: ['s-24', 's-25', 's-26'] }], 0.6);
    await page.locator('.aw-qa--sheet [data-quick="s-24"] .aw-qa__btn--primary').click({ clickCount: 3, delay: 20 });
    const counts = await page.evaluate(async () => {
      const btns = [...document.querySelectorAll('.aw-qa--sheet .aw-qa__card:not(.is-answered) .aw-qa__btn')];
      btns.forEach((b) => b.click());
      await new Promise((r) => setTimeout(r, 600));
      return btns.length;
    });
    const rapid = await page.evaluate(() => Promise.all(['s-24', 's-25', 's-26'].map((i) => window.__hostcaster.db.db.tracker.get(i).then((x) => x?.status))));
    check('rapid taps: each card answered once (the first button tapped wins)', rapid.join() === 'done,done,done' && counts > 0, `${rapid.join()} (${counts} buttons)`);

    // a break cut short (Next / Stop): its cards leave at once
    const cut = airBg(page, [{ text: 'First thing.', items: ['s-27'] }, { text: 'Second thing.', items: ['s-28'] }, { text: 'Third.' }], 2);
    await cut;
    await until(page, () => window.__qa.cards().includes('s-28'), null, 8000);
    await page.evaluate(() => window.__qa.ctrl.abort());
    const cleared = await until(page, () => window.__qa.state().cards.filter((c) => !c.answered).length === 0, null, 1500);
    check('a break cut short takes its cards away', cleared);
    check('cut short: nothing changed on its items', (await status(page, 's-27')) === 'open' && (await status(page, 's-28')) === 'open');
    await page.evaluate(() => window.__qa.airing);

    // a call starting mid-break
    void airBg(page, [{ text: 'Before the call.', items: ['s-29'] }, { text: 'More.' }], 2);
    await until(page, () => window.__qa.cards().includes('s-29'), null, 8000);
    await page.evaluate(() => window.__hostcaster.radio.setCall(true));
    const callCleared = await until(page, () => window.__qa.state().cards.filter((c) => !c.answered).length === 0, null, 1500);
    await page.evaluate(() => window.__hostcaster.radio.setCall(false));
    check('a call mid-break takes the cards away', callCleared);
    await page.evaluate(() => window.__qa.airing);

    // Stop clears; the next break still works
    await air(page, [{ text: 'Again.', items: ['s-29'] }], 0.5);
    await page.evaluate(() => window.__hostcaster.radio.stop());
    check('Stop takes the cards away', await until(page, () => window.__qa.state().cards.filter((c) => !c.answered).length === 0, null, 1000));
    const facts = await page.evaluate(() => window.__hostcaster.quick.facts().lines.length);
    check('the answers wait for the next break (facts)', facts > 0 && facts <= 4, String(facts));
    await ctx.close();
  }
} catch (err) {
  check('run', false, err?.stack ?? String(err));
} finally {
  const real = errors.filter((e) => !/ResizeObserver|AbortError|aborted/i.test(e));
  check('no page errors', real.length === 0, real.slice(0, 3).join(' | '));
  check('no outward calls on any tap', outward.length === 0, outward.join(' '));
  console.log(`shots: ${saved.length} in ${shots}`);
  console.log(`${results.filter((r) => r.startsWith('PASS')).length} passed, ${failed} failed`);
  await browser.close();
  await server.close();
  process.exitCode = failed ? 1 : 0;
}
