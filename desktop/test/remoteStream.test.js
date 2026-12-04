import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONSUMED_STEP, REMOTE_CHANNELS, allowedRemoteRequest, checkHead, createRemoteStream, failStatus, parseRemoteRange, remoteSong } from '../main/remoteStream.js';

const ORIGIN = 'app://host-caster';
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A webContents that records what main sends, with the events remoteStream.watch() hooks. */
function fakeWindow(id = 1) {
  const handlers = {};
  return {
    id,
    sent: [],
    destroyed: false,
    send(channel, value) {
      if (this.destroyed) throw new Error('destroyed');
      this.sent.push([channel, value]);
    },
    isDestroyed() {
      return this.destroyed;
    },
    on(event, fn) {
      (handlers[event] ??= []).push(fn);
    },
    emit(event, ...args) {
      for (const fn of handlers[event] ?? []) fn(...args);
    },
    of(channel) {
      return this.sent.filter(([c]) => c === channel).map(([, v]) => v);
    },
  };
}

function setup({ headTimeoutMs } = {}) {
  const wc = fakeWindow();
  let current = wc;
  const warnings = [];
  const rs = createRemoteStream({ target: () => current, origin: ORIGIN, headTimeoutMs, log: { warn: (m) => warnings.push(m) } });
  rs.watch(wc);
  return { wc, rs, warnings, setTarget: (w) => (current = w) };
}

const get = (path, headers = {}, method = 'GET', signal) => new Request(`${ORIGIN}${path}`, { method, headers, ...(signal ? { signal } : {}) });
const song = (total) => Uint8Array.from({ length: total }, (_, i) => (i * 7 + 3) % 251);

/** Asks for `path`, returns { req, response promise } once the page got the request. */
async function ask(t, path, headers, method, signal) {
  const before = t.wc.of(REMOTE_CHANNELS.request).length;
  const response = t.rs.serve(get(path, headers, method, signal), path);
  await tick();
  const reqs = t.wc.of(REMOTE_CHANNELS.request);
  assert.equal(reqs.length, before + 1, 'the page was asked');
  return { r: reqs.at(-1), response };
}

/** The page side: answers a request from `bytes` in chunks of `size`. */
function answer(t, r, bytes, { size = 1000, mime = 'audio/mpeg' } = {}) {
  const total = bytes.length;
  const start = r.start;
  const end = Math.min(r.end ?? total - 1, total - 1);
  t.rs.head(t.wc, r.req, { total, start, end, mime });
  for (let at = start; at <= end; at += size) t.rs.chunk(t.wc, r.req, bytes.slice(at, Math.min(end + 1, at + size)));
  t.rs.end(t.wc, r.req);
}

describe('ranges and paths', () => {
  it('parses what media elements send; anything else is the whole file', () => {
    assert.deepEqual(parseRemoteRange('bytes=0-'), { start: 0 });
    assert.deepEqual(parseRemoteRange('bytes=1000-1999'), { start: 1000, end: 1999 });
    assert.deepEqual(parseRemoteRange(' bytes=5-5 '), { start: 5, end: 5 });
    assert.equal(parseRemoteRange(undefined), null);
    assert.equal(parseRemoteRange('bytes=-500'), null);
    assert.equal(parseRemoteRange('bytes=0-1,5-6'), null);
    assert.equal(parseRemoteRange('bytes=9-3'), null);
    assert.equal(parseRemoteRange('items=0-1'), null);
  });

  it('takes /_remote/<device>/<song> only', () => {
    assert.equal(remoteSong('/_remote/9b2c-uuid/s123'), '9b2c-uuid/s123');
    assert.equal(remoteSong('/_remote/a/b/c'), null);
    assert.equal(remoteSong('/_remote/../s1'), null);
    assert.equal(remoteSong('/_remote//s1'), null);
    assert.equal(remoteSong('/_remote/a/b c'), null);
    assert.equal(remoteSong('/_device/a/b'), null);
  });

  it('checks the head against what was asked; only audio/video types pass', () => {
    assert.deepEqual(checkHead({ total: 100, start: 10, end: 99, mime: 'audio/flac' }, { start: 10 }), { total: 100, start: 10, end: 99, mime: 'audio/flac' });
    assert.equal(checkHead({ total: 100, start: 0, end: 99, mime: 'audio/mpeg' }, { start: 10 }), null, 'another start');
    assert.equal(checkHead({ total: 100, start: 10, end: 60, mime: 'audio/mpeg' }, { start: 10, end: 50 }), null, 'more than asked');
    assert.equal(checkHead({ total: 100, start: 10, end: 100, mime: 'audio/mpeg' }, { start: 10 }), null, 'past the end');
    assert.equal(checkHead({ total: 100, start: 0, end: 49, mime: 'audio/mpeg' }, null), null, 'part of the file without a range');
    assert.equal(checkHead({ total: 0, start: 0, end: -1, mime: 'audio/mpeg' }, null).total, 0);
    assert.equal(checkHead({ total: 100, start: 0, end: 99, mime: 'text/html' }, null).mime, 'application/octet-stream');
    assert.equal(checkHead({ total: 100, start: 0, end: 99, mime: 'audio/mp4; codecs="mp4a.40.2"' }, null).mime, 'audio/mp4; codecs="mp4a.40.2"');
    assert.equal(checkHead({ total: '1e3', start: 0, end: 99 }, null), null);
    assert.equal(failStatus('not_found'), 404);
    assert.equal(failStatus('bad_range'), 416);
    assert.equal(failStatus('busy'), 503);
    assert.equal(failStatus('something'), 502);
  });
});

describe('who may ask (webRequest)', () => {
  it("only the app window's own frames: not another window, not a frame of another origin", () => {
    const top = { webContentsId: 1, frame: { origin: ORIGIN, parent: null } };
    assert.equal(allowedRemoteRequest(top, 1, ORIGIN), true);
    assert.equal(allowedRemoteRequest({ webContentsId: 1, frame: { origin: ORIGIN, parent: {} } }, 1, ORIGIN), true, 'a frame of the app itself');
    assert.equal(allowedRemoteRequest({ webContentsId: 1, frame: { origin: 'null' } }, 1, ORIGIN), false, 'sandboxed frame');
    assert.equal(allowedRemoteRequest({ webContentsId: 1, frame: { origin: 'https://www.youtube.com' } }, 1, ORIGIN), false);
    assert.equal(allowedRemoteRequest({ webContentsId: 2, frame: { origin: ORIGIN } }, 1, ORIGIN), false, 'another window');
    assert.equal(allowedRemoteRequest({ webContentsId: 1 }, 1, ORIGIN), false, 'no frame');
    assert.equal(allowedRemoteRequest(top, null, ORIGIN), false, 'no app window');
    const gone = {
      webContentsId: 1,
      get frame() {
        return {
          get origin() {
            throw new Error('Render frame was disposed');
          },
        };
      },
    };
    assert.equal(allowedRemoteRequest(gone, 1, ORIGIN), false);
  });
});

describe('remote stream', () => {
  it('answers a Range with 206 and the bytes the page supplies', async () => {
    const t = setup();
    const bytes = song(10_000);
    const { r, response } = await ask(t, '/_remote/dev-1/s42', { range: 'bytes=1000-2999' });
    assert.deepEqual(r, { req: r.req, song: 'dev-1/s42', start: 1000, end: 2999 });
    answer(t, r, bytes, { size: 700 });
    const res = await response;
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 1000-2999/10000');
    assert.equal(res.headers.get('content-length'), '2000');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes.slice(1000, 3000));
    assert.equal(t.rs.size, 0);
  });

  it('an open range ends at the end of the file; no Range = 200 with the whole file', async () => {
    const t = setup();
    const bytes = song(5000);
    const open = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=4000-' });
    assert.equal(open.r.end, undefined);
    answer(t, open.r, bytes);
    const res = await open.response;
    assert.equal(res.headers.get('content-range'), 'bytes 4000-4999/5000');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes.slice(4000));

    const whole = await ask(t, '/_remote/dev-1/s1');
    assert.equal(whole.r.start, 0);
    answer(t, whole.r, bytes);
    const all = await whole.response;
    assert.equal(all.status, 200);
    assert.equal(all.headers.get('content-range'), null);
    assert.equal(all.headers.get('content-length'), '5000');
    assert.deepEqual(new Uint8Array(await all.arrayBuffer()), bytes);
  });

  it('504 when no head comes in time, and the page drops the request', async () => {
    const t = setup({ headTimeoutMs: 50 });
    const { r, response } = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-' });
    const res = await response;
    assert.equal(res.status, 504);
    assert.deepEqual(t.wc.of(REMOTE_CHANNELS.cancel), [{ req: r.req }]);
    assert.equal(t.rs.size, 0);
    // a late head changes nothing
    t.rs.head(t.wc, r.req, { total: 10, start: 0, end: 9, mime: 'audio/mpeg' });
    assert.equal(t.rs.size, 0);
  });

  it('a fail before the head answers with the matching status', async () => {
    const t = setup();
    for (const [code, status] of [
      ['not_found', 404],
      ['busy', 503],
      ['bad_range', 416],
      ['offline', 502],
      ['no_answer', 502],
      ['link_lost', 502],
      ['read_timeout', 504],
      ['slow_read', 504],
    ]) {
      const { r, response } = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-' });
      t.rs.fail(t.wc, r.req, code, 'nope');
      assert.equal((await response).status, status, code);
    }
    assert.equal(t.rs.size, 0);
  });

  it('a request the media element abandons (request.signal) ends, before or after the head, and the page hears cancel', async () => {
    const t = setup();
    const early = new AbortController();
    const a = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-' }, 'GET', early.signal);
    early.abort();
    assert.equal((await a.response).status, 503);
    assert.deepEqual(t.wc.of(REMOTE_CHANNELS.cancel), [{ req: a.r.req }]);
    assert.equal(t.rs.size, 0);

    const later = new AbortController();
    const b = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-' }, 'GET', later.signal);
    t.rs.head(t.wc, b.r.req, { total: 100_000, start: 0, end: 99_999, mime: 'audio/mpeg' });
    const res = await b.response;
    assert.equal(res.status, 206);
    t.rs.chunk(t.wc, b.r.req, new Uint8Array(1000));
    later.abort();
    assert.deepEqual(t.wc.of(REMOTE_CHANNELS.cancel).at(-1), { req: b.r.req });
    assert.equal(t.rs.size, 0);
    await assert.rejects(new Response(res.body).arrayBuffer());

    // one already let go is not asked for at all
    const gone = new AbortController();
    gone.abort();
    const before = t.wc.of(REMOTE_CHANNELS.request).length;
    assert.equal((await t.rs.serve(get('/_remote/dev-1/s1', {}, 'GET', gone.signal), '/_remote/dev-1/s1')).status, 503);
    assert.equal(t.wc.of(REMOTE_CHANNELS.request).length, before);
  });

  it('reports what the media element consumed (pull) and cancel when it lets go', async () => {
    const t = setup();
    const total = 4 * 1024 * 1024;
    const { r, response } = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-' });
    t.rs.head(t.wc, r.req, { total, start: 0, end: total - 1, mime: 'audio/flac' });
    const res = await response;
    // the page sends 1 MB (its credit) in 64 KB chunks
    const piece = new Uint8Array(64 * 1024);
    for (let i = 0; i < 16; i++) t.rs.chunk(t.wc, r.req, piece);
    assert.equal(t.wc.of(REMOTE_CHANNELS.consumed).length, 0, 'nothing read yet');
    const reader = res.body.getReader();
    let got = 0;
    while (got < 1024 * 1024) got += (await reader.read()).value.byteLength;
    await tick();
    const consumed = t.wc.of(REMOTE_CHANNELS.consumed);
    assert.ok(consumed.length >= 1 && consumed.every((c) => c.req === r.req && c.bytes >= CONSUMED_STEP / 2));
    assert.equal(
      consumed.reduce((s, c) => s + c.bytes, 0),
      1024 * 1024,
      'everything read is reported',
    );
    await reader.cancel();
    assert.deepEqual(t.wc.of(REMOTE_CHANNELS.cancel), [{ req: r.req }]);
    assert.equal(t.rs.size, 0);
    // chunks after the cancel are dropped
    t.rs.chunk(t.wc, r.req, piece);
    assert.equal(t.rs.size, 0);
  });

  it('the window going away fails every open request and ends it', async () => {
    const t = setup();
    const waiting = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-' });
    const streaming = await ask(t, '/_remote/dev-1/s2', { range: 'bytes=0-' });
    t.rs.head(t.wc, streaming.r.req, { total: 100, start: 0, end: 99, mime: 'audio/mpeg' });
    t.rs.chunk(t.wc, streaming.r.req, new Uint8Array(10));
    const res = await streaming.response;
    t.wc.destroyed = true;
    t.wc.emit('destroyed');
    assert.equal((await waiting.response).status, 503);
    await assert.rejects(res.arrayBuffer());
    assert.equal(t.rs.size, 0);
  });

  it('a reload of the page (main frame navigation) ends its requests; in-page hash changes do not', async () => {
    const t = setup();
    const a = await ask(t, '/_remote/dev-1/s1');
    t.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    assert.equal(t.rs.size, 1);
    t.wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    assert.equal(t.rs.size, 1);
    t.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    assert.equal((await a.response).status, 503);
    assert.equal(t.rs.size, 0);
  });

  it('ignores messages from any other window and refuses other origins', async () => {
    const t = setup();
    const other = fakeWindow(2);
    const { r, response } = await ask(t, '/_remote/dev-1/s1');
    t.rs.head(other, r.req, { total: 10, start: 0, end: 9, mime: 'audio/mpeg' });
    t.rs.fail(other, r.req, 'not_found', 'x');
    assert.equal(t.rs.size, 1, 'still waiting for its own window');
    answer(t, r, song(10));
    assert.equal((await response).status, 200);

    const cross = await t.rs.serve(get('/_remote/dev-1/s1', { origin: 'https://www.youtube.com' }), '/_remote/dev-1/s1');
    assert.equal(cross.status, 403);
    const site = await t.rs.serve(get('/_remote/dev-1/s1', { 'sec-fetch-site': 'cross-site' }), '/_remote/dev-1/s1');
    assert.equal(site.status, 403);
    const own = t.rs.serve(get('/_remote/dev-1/s1', { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }), '/_remote/dev-1/s1');
    await tick();
    t.rs.fail(t.wc, t.wc.of(REMOTE_CHANNELS.request).at(-1).req, 'not_found', 'gone');
    assert.equal((await own).status, 404);
    assert.equal((await t.rs.serve(get('/_remote/x', {}), '/_remote/x')).status, 404);
    assert.equal((await t.rs.serve(get('/_remote/a/b', {}, 'POST'), '/_remote/a/b')).status, 405);
    t.setTarget(null);
    assert.equal((await t.rs.serve(get('/_remote/a/b'), '/_remote/a/b')).status, 503, 'no window');
  });

  it('protocol errors from the page end the request: bytes before the head, too many bytes, short end', async () => {
    const t = setup();
    const early = await ask(t, '/_remote/dev-1/s1');
    t.rs.chunk(t.wc, early.r.req, new Uint8Array(4));
    assert.equal((await early.response).status, 502);

    const over = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-9' });
    t.rs.head(t.wc, over.r.req, { total: 100, start: 0, end: 9, mime: 'audio/mpeg' });
    const overRes = await over.response;
    t.rs.chunk(t.wc, over.r.req, new Uint8Array(11));
    await assert.rejects(overRes.arrayBuffer());

    const short = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-9' });
    t.rs.head(t.wc, short.r.req, { total: 100, start: 0, end: 9, mime: 'audio/mpeg' });
    const shortRes = await short.response;
    t.rs.chunk(t.wc, short.r.req, new Uint8Array(5));
    t.rs.end(t.wc, short.r.req);
    await assert.rejects(shortRes.arrayBuffer());

    const bad = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=50-' });
    t.rs.head(t.wc, bad.r.req, { total: 100, start: 0, end: 99, mime: 'audio/mpeg' });
    assert.equal((await bad.response).status, 502);
    assert.equal(t.rs.size, 0);
    assert.ok(t.warnings.length >= 3);
  });

  it('HEAD answers the headers and drops the bytes; an empty song is an empty 200', async () => {
    const t = setup();
    const head = await ask(t, '/_remote/dev-1/s1', {}, 'HEAD');
    t.rs.head(t.wc, head.r.req, { total: 300, start: 0, end: 299, mime: 'audio/ogg' });
    const res = await head.response;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), '300');
    assert.ok(t.wc.of(REMOTE_CHANNELS.cancel).some((c) => c.req === head.r.req));
    const empty = await ask(t, '/_remote/dev-1/s2');
    t.rs.head(t.wc, empty.r.req, { total: 0, start: 0, end: -1, mime: 'audio/ogg' });
    const e = await empty.response;
    assert.equal(e.status, 200);
    assert.equal((await e.arrayBuffer()).byteLength, 0);
    assert.equal(t.rs.size, 0);
  });

  it('100 seeks leave nothing open', async () => {
    const t = setup();
    const bytes = song(200_000);
    for (let i = 0; i < 100; i++) {
      const start = (i * 1999) % 150_000;
      const { r, response } = await ask(t, '/_remote/dev-1/s1', { range: `bytes=${start}-` });
      t.rs.head(t.wc, r.req, { total: bytes.length, start, end: bytes.length - 1, mime: 'audio/mpeg' });
      t.rs.chunk(t.wc, r.req, bytes.slice(start, start + 4096));
      const reader = (await response).body.getReader();
      await reader.read();
      await reader.cancel();
    }
    assert.equal(t.rs.size, 0);
    assert.equal(t.wc.of(REMOTE_CHANNELS.cancel).length, 100);
  });

  it('listen() wires the IPC channels and checks the sender', async () => {
    const t = setup();
    const handlers = {};
    t.rs.listen({ on: (channel, fn) => (handlers[channel] = fn) }, (e) => e.fromApp);
    assert.deepEqual(Object.keys(handlers).sort(), [REMOTE_CHANNELS.chunk, REMOTE_CHANNELS.end, REMOTE_CHANNELS.fail, REMOTE_CHANNELS.head].sort());
    const { r, response } = await ask(t, '/_remote/dev-1/s1', { range: 'bytes=0-3' });
    handlers[REMOTE_CHANNELS.head]({ sender: t.wc, fromApp: false }, r.req, { total: 4, start: 0, end: 3, mime: 'audio/wav' });
    assert.equal(t.rs.size, 1, 'a frame that is not the app is ignored');
    handlers[REMOTE_CHANNELS.head]({ sender: t.wc, fromApp: true }, r.req, { total: 4, start: 0, end: 3, mime: 'audio/wav' });
    handlers[REMOTE_CHANNELS.chunk]({ sender: t.wc, fromApp: true }, r.req, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(new Uint8Array(await (await response).arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  });
});
