// "Your devices" playback in the desktop app: a song on another of the person's devices plays from
// app://host-caster/_remote/<deviceId>/<songId>, with byte ranges for seeking. The media element's request comes here
// (appProtocol.js). This asks the app's own window for those bytes (`hc:remote` {req, song, start, end}), waits up to
// 30 s for the head (total, range, type), then answers 206 (200 without a Range) with a body the page feeds chunk by
// chunk over IPC (Uint8Array, no base64). As the media element reads, the page hears how much it consumed (it grants
// the serving device more credit); when the media element lets go (seek, next song) the page hears cancel. When the
// window goes (closed, reloaded, crashed) every open request fails and ends; a request the media element abandons
// (request.signal) ends too and the page hears cancel. Messages from anything but the window a request was sent to
// are ignored. The page side is app/src/core/devices/bridges/desktop.ts (preload:
// hostcasterDesktop.remote). No Electron imports (unit tested with node --test).

export const REMOTE_PREFIX = '/_remote/';

/** IPC channels: main -> page `request`, `consumed`, `cancel`; page -> main `head`, `chunk`, `end`, `fail`. */
export const REMOTE_CHANNELS = Object.freeze({
  request: 'hc:remote',
  consumed: 'hc:remote:consumed',
  cancel: 'hc:remote:cancel',
  head: 'hc:remote:head',
  chunk: 'hc:remote:chunk',
  end: 'hc:remote:end',
  fail: 'hc:remote:fail',
});

/**
 * The page's own limits come first (a late HEAD checks the link at 8 s, the serving device's file limit says
 * read_timeout at 20 s, the link's slow_read at 25 s) and the player gives up a song that shows nothing at 20 s: this
 * is the last word, for a page that stopped answering.
 */
export const HEAD_TIMEOUT_MS = 30_000;
/** consumption is reported in steps of at least this much, or when everything the page sent has been read */
export const CONSUMED_STEP = 64 * 1024;
/** the body asks for more (pull) until this much waits in it: far above any credit window, so each read reports */
const QUEUE_HIGH = 32 * 1024 * 1024;
const MAX_CHUNK = 16 * 1024 * 1024;
const ID = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * What the page's fail codes (wire protocol ERROR codes, plus the link's and the bridge's own) become for the media
 * element. The player says why from the page's own note of the code (core/devices/remoteInfo.ts); the status is for
 * the network log.
 */
const STATUS = {
  not_found: 404,
  not_sharing: 403,
  bad_range: 416,
  busy: 503,
  offline: 502,
  unreachable: 502,
  link_lost: 502,
  no_answer: 502,
  read_failed: 502,
  timeout: 504,
  read_timeout: 504,
  slow_read: 504,
};
const REASON = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 416: 'Range Not Satisfiable', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' };

/**
 * "bytes=a-b" | "bytes=a-" -> { start, end? } (end inclusive). null = no range to honor (none, a suffix range, several
 * ranges, malformed): the whole file is answered, as HTTP allows.
 */
export function parseRemoteRange(header) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start)) return null;
  if (m[2] === '') return { start };
  const end = Number(m[2]);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

/** /_remote/<deviceId>/<songId> -> '<deviceId>/<songId>'; null for anything else */
export function remoteSong(path) {
  if (typeof path !== 'string' || !path.startsWith(REMOTE_PREFIX)) return null;
  const parts = path.slice(REMOTE_PREFIX.length).split('/');
  if (parts.length !== 2 || !parts.every((p) => ID.test(p) && p !== '.' && p !== '..')) return null;
  return `${parts[0]}/${parts[1]}`;
}

/**
 * The head the page sent, checked against what was asked: { total, start, end, mime } or null (a protocol error).
 * Only audio/video types pass (anything else is sent as application/octet-stream: never a page on the app's origin).
 */
export function checkHead(info, asked) {
  if (!info || typeof info !== 'object') return null;
  const total = Number(info.total);
  const start = Number(info.start);
  const end = Number(info.end);
  if (![total, start, end].every(Number.isSafeInteger) || total < 0) return null;
  if (total === 0) {
    if (start !== 0 || end !== -1 || asked) return null;
  } else {
    if (start < 0 || start > end || end >= total) return null;
    if (asked) {
      if (start !== asked.start) return null;
      if (asked.end !== undefined && end > asked.end) return null;
    } else if (start !== 0 || end !== total - 1) {
      return null;
    }
  }
  const raw = typeof info.mime === 'string' ? info.mime.trim().toLowerCase() : '';
  const mime = raw.length <= 100 && /^(audio|video)\/[a-z0-9][a-z0-9.+-]*(\s*;\s*[a-z0-9-]+=("[^"]*"|[a-z0-9.+-]+))*$/.test(raw) ? raw : 'application/octet-stream';
  return { total, start, end, mime };
}

/** The status a fail code answers with before any bytes went out. */
export const failStatus = (code) => STATUS[code] ?? 502;

/**
 * session.webRequest.onBeforeRequest for app://host-caster/_remote/*: only the app window's own frames (the app's
 * origin) may ask. A frame of another origin inside it (an embedded player, a sandboxed frame) sends no Origin or
 * Sec-Fetch header the protocol handler could check, so the request is stopped here, before the page is asked.
 */
export function allowedRemoteRequest(details, appWebContentsId, origin) {
  if (appWebContentsId == null || details?.webContentsId !== appWebContentsId) return false;
  const frame = details.frame;
  if (!frame) return false;
  try {
    return frame.origin === origin;
  } catch {
    return false; // the frame is already gone
  }
}

function text(status, message = REASON[status] ?? 'Error') {
  return new Response(message, {
    status,
    statusText: REASON[status] ?? 'Error',
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

function bytesOf(v) {
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return null;
}

/**
 * The remote stream of the desktop app.
 *  - target(): the app window's webContents ({ id, send(channel, value), isDestroyed() }) or null
 *  - origin: the app's origin (app://host-caster); requests that say they come from elsewhere are refused
 */
export function createRemoteStream({ target, origin, headTimeoutMs = HEAD_TIMEOUT_MS, log } = {}) {
  /** req -> the open request */
  const open = new Map();
  let seq = 0;

  const send = (wc, channel, value) => {
    try {
      if (!wc.isDestroyed?.()) wc.send(channel, value);
    } catch {
      // the window is going away: its requests end through gone()
    }
  };

  /** A request leaves the table; before its head it is answered with `response`. */
  function settle(p, response) {
    clearTimeout(p.timer);
    p.unwatch?.();
    open.delete(p.req);
    if (p.state === 'waiting' && response) p.resolve(response);
    p.state = 'done';
  }

  /** The body fails (the media element sees a network error and asks again from where it is). */
  function breakBody(p, why) {
    p.unwatch?.();
    open.delete(p.req);
    p.state = 'done';
    try {
      p.controller.error(new Error(why));
    } catch {
      // already closed or errored
    }
  }

  const cancelPage = (p) => send(p.wc, REMOTE_CHANNELS.cancel, { req: p.req });

  /** A protocol error from the page: the request fails and the page drops it. */
  function broken(p, why) {
    log?.warn?.(`remote ${p.req}: ${why}`);
    if (p.state === 'waiting') settle(p, text(502, why));
    else if (p.state === 'streaming') breakBody(p, why);
    cancelPage(p);
  }

  /** pull(): the media element read; tell the page what was consumed (it grants the serving device more credit). */
  function reportConsumed(p, controller) {
    if (p.state !== 'streaming') return;
    const queued = Math.max(0, QUEUE_HIGH - (controller.desiredSize ?? QUEUE_HIGH));
    const consumed = p.delivered - queued;
    const step = consumed - p.reported;
    if (step >= CONSUMED_STEP || (step > 0 && queued === 0)) {
      p.reported = consumed;
      send(p.wc, REMOTE_CHANNELS.consumed, { req: p.req, bytes: step });
    }
  }

  /** The request this message is about, only when it comes from the window the request was sent to. */
  function own(sender, req) {
    const p = open.get(String(req));
    return p && sender && p.wc.id === sender.id ? p : undefined;
  }

  function head(sender, req, info) {
    const p = own(sender, req);
    if (!p) return;
    if (p.state !== 'waiting') return broken(p, 'a second head');
    clearTimeout(p.timer);
    const h = checkHead(info, p.asked);
    if (!h) return broken(p, 'bad head');
    const length = h.total === 0 ? 0 : h.end - h.start + 1;
    const status = p.asked ? 206 : 200;
    const headers = {
      'content-type': h.mime,
      'accept-ranges': 'bytes',
      'content-length': String(length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    };
    if (p.asked) headers['content-range'] = `bytes ${h.start}-${h.end}/${h.total}`;
    if (p.method === 'HEAD' || length === 0) {
      settle(p, new Response(null, { status, headers }));
      if (length > 0) cancelPage(p);
      return;
    }
    p.expected = length;
    p.delivered = 0;
    p.reported = 0;
    const body = new ReadableStream(
      {
        start: (controller) => {
          p.controller = controller;
        },
        pull: (controller) => reportConsumed(p, controller),
        cancel: () => {
          if (open.get(p.req) !== p) return;
          p.unwatch?.();
          open.delete(p.req);
          p.state = 'done';
          cancelPage(p);
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_HIGH }),
    );
    p.resolve(new Response(body, { status, headers }));
    p.state = 'streaming';
  }

  function chunk(sender, req, value) {
    const p = own(sender, req);
    if (!p) return;
    if (p.state !== 'streaming') return broken(p, 'bytes before the head');
    const bytes = bytesOf(value);
    if (!bytes || bytes.byteLength > MAX_CHUNK) return broken(p, 'not bytes');
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength > p.expected - p.delivered) return broken(p, 'more bytes than the head said');
    p.delivered += bytes.byteLength;
    p.controller.enqueue(bytes);
    if (p.delivered === p.expected) {
      // all there: the body ends as soon as it is read (a later end() for it is ignored)
      p.unwatch?.();
      open.delete(p.req);
      p.state = 'done';
      p.controller.close();
    }
  }

  function end(sender, req) {
    const p = own(sender, req);
    if (!p) return;
    if (p.state === 'waiting') settle(p, text(502, 'ended before the head'));
    else if (p.state === 'streaming') breakBody(p, 'ended early');
  }

  function fail(sender, req, code, message) {
    const p = own(sender, req);
    if (!p) return;
    const why = `${String(code ?? 'failed').slice(0, 40)}: ${String(message ?? '').slice(0, 200)}`;
    if (p.state === 'waiting') {
      const status = failStatus(String(code));
      settle(p, text(status, String(message || REASON[status] || 'Failed').slice(0, 200)));
    } else if (p.state === 'streaming') {
      breakBody(p, why);
    }
  }

  /** The window went away (closed, crashed, reloaded): every request sent to it fails and ends. */
  function gone(wc) {
    for (const p of [...open.values()]) {
      if (wc && p.wc.id !== wc.id) continue;
      if (p.state === 'waiting') settle(p, text(503, 'The Host-Caster window closed'));
      else if (p.state === 'streaming') breakBody(p, 'the window closed');
    }
  }

  /** A request from a page that is not the app's own (another origin asking for the app's songs) */
  function foreign(request) {
    const from = request.headers.get('origin');
    if (from && from !== origin) return true;
    const site = request.headers.get('sec-fetch-site');
    return Boolean(site && site !== 'same-origin' && site !== 'none');
  }

  return {
    /** app://host-caster/_remote/...: `path` is the decoded URL path */
    serve(request, path) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return Promise.resolve(text(405));
      const song = remoteSong(path);
      if (!song) return Promise.resolve(text(404));
      if (foreign(request)) return Promise.resolve(text(403));
      const wc = target?.();
      if (!wc || wc.isDestroyed?.()) return Promise.resolve(text(503, 'Host-Caster is not ready'));
      const asked = parseRemoteRange(request.headers.get('range'));
      const signal = request.signal;
      if (signal?.aborted) return Promise.resolve(text(503, 'Stopped'));
      const req = `d${++seq}`;
      return new Promise((resolve) => {
        const p = { req, wc, song, asked, method: request.method, state: 'waiting', resolve };
        p.timer = setTimeout(() => {
          if (p.state !== 'waiting') return;
          settle(p, text(504, 'No answer from your device'));
          cancelPage(p);
        }, headTimeoutMs);
        p.timer.unref?.();
        // the media element let go (a seek, the next song) before the request was over: the page stops reading it
        if (signal) {
          const stop = () => {
            if (open.get(p.req) !== p) return;
            if (p.state === 'waiting') settle(p, text(503, 'Stopped'));
            else breakBody(p, 'the media element let go');
            cancelPage(p);
          };
          signal.addEventListener('abort', stop, { once: true });
          p.unwatch = () => signal.removeEventListener('abort', stop);
        }
        open.set(req, p);
        send(wc, REMOTE_CHANNELS.request, { req, song, start: asked?.start ?? 0, ...(asked?.end !== undefined ? { end: asked.end } : {}) });
      });
    },
    head,
    chunk,
    end,
    fail,
    gone,
    /** open requests (tests, logs) */
    get size() {
      return open.size;
    },
    /** page -> main messages; `allowed(event)` = the sender is the app's own page */
    listen(ipcMain, allowed) {
      const on = (channel, fn) => ipcMain.on(channel, (e, ...args) => (allowed(e) ? fn(e.sender, ...args) : undefined));
      on(REMOTE_CHANNELS.head, head);
      on(REMOTE_CHANNELS.chunk, chunk);
      on(REMOTE_CHANNELS.end, end);
      on(REMOTE_CHANNELS.fail, fail);
    },
    /** the window's page: its requests end when it is destroyed, crashes or loads another page */
    watch(wc) {
      wc.on('destroyed', () => gone(wc));
      wc.on('render-process-gone', () => gone(wc));
      wc.on('did-start-navigation', (e, _url, inPlace, mainFrame) => {
        const isMain = e?.isMainFrame ?? mainFrame;
        const same = e?.isSameDocument ?? inPlace;
        if (isMain && !same) gone(wc);
      });
    },
  };
}
