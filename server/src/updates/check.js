// Self-hosted only: is a newer Host-Caster out? GitHub's latest release of the public repo (UPDATE_REPO), 60 s after
// the server starts and then every 24 h. It is a normal request to GitHub with nothing about the server's accounts;
// UPDATE_CHECK=off makes no call at all. The answer is kept in server_state so a restart still knows it; only the
// server owner sees it (routes.js). Drafts, prereleases and tags that are not x.y.z are never offered.

/** release notes kept (the release body, trimmed) */
export const NOTES_MAX = 20_000;
/** GitHub's release JSON is a few KB; anything far bigger is not a release */
const BODY_MAX = 1024 * 1024;
const STATE_KEY = 'update_check';

/** "v0.1.13" or "0.1.13" -> [0, 1, 13]; anything else -> undefined */
export function parseVersion(value) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(value ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** >0 when a is newer than b, 0 the same, <0 older; undefined when either is not x.y.z */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The last answer: { repo, checkedAt?, triedAt?, etag?, latest?, error? } (empty when none, or for another repo). */
export function readUpdateState(db, repo) {
  const row = db.prepare('SELECT value FROM server_state WHERE key = ?').get(STATE_KEY);
  try {
    const state = row ? JSON.parse(row.value) : {};
    return state && state.repo === repo ? state : { repo };
  } catch {
    return { repo };
  }
}

function writeState(db, state) {
  db.prepare(
    'INSERT INTO server_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(STATE_KEY, JSON.stringify(state), Date.now());
}

/** The response body as text, at most `max` bytes (more: an error). */
async function readCapped(res, max) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error('answer too large'), { kind: 'too_large' });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A release from GitHub's JSON, or undefined when it is not one to offer (draft, prerelease, not x.y.z). */
export function releaseFrom(json, repo) {
  if (!json || typeof json !== 'object' || json.draft || json.prerelease) return undefined;
  const tag = typeof json.tag_name === 'string' ? json.tag_name.trim() : '';
  const v = parseVersion(tag);
  if (!v) return undefined;
  const published = Date.parse(json.published_at ?? '');
  const url = typeof json.html_url === 'string' && /^https:\/\/[^\s]+$/.test(json.html_url) ? json.html_url : `https://github.com/${repo}/releases`;
  return {
    version: v.join('.'),
    name: (typeof json.name === 'string' && json.name.trim() ? json.name.trim() : tag).slice(0, 200),
    url,
    ...(Number.isFinite(published) ? { publishedAt: published } : {}),
    notes: (typeof json.body === 'string' ? json.body.trim() : '').slice(0, NOTES_MAX).trimEnd(),
  };
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, config: { version: string, updates: ReturnType<typeof
 *   import('../config.js').updatesFrom> }, log: { info: Function, warn: Function } }} app
 */
export function createUpdateChecker(app) {
  const cfg = app.config.updates;
  const current = app.config.version;
  let timer;
  let inflight;
  let stopped = false;

  /** One call to GitHub; the outcome goes into server_state. Never throws. */
  async function run() {
    const prev = readUpdateState(app.db, cfg.repo);
    const next = { ...prev, repo: cfg.repo, triedAt: Date.now() };
    delete next.error;
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': `Host-Caster-server/${current}`,
    };
    if (prev.etag) headers['if-none-match'] = prev.etag;
    try {
      const res = await fetch(`${cfg.api}/repos/${cfg.repo}/releases/latest`, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      if (res.status === 304) {
        await res.body?.cancel().catch(() => {});
        next.checkedAt = next.triedAt;
      } else if (res.ok) {
        const json = JSON.parse(await readCapped(res, BODY_MAX));
        const release = releaseFrom(json, cfg.repo);
        // a draft or prerelease (GitHub's latest never is one): what was known stays
        if (release) next.latest = release;
        const etag = res.headers.get('etag');
        if (etag && etag.length < 200) next.etag = etag;
        else delete next.etag;
        next.checkedAt = next.triedAt;
      } else {
        await res.body?.cancel().catch(() => {});
        next.error = res.status === 404 ? `No release found for ${cfg.repo} on GitHub` : `GitHub answered ${res.status}`;
      }
    } catch (err) {
      next.error =
        err?.name === 'TimeoutError' || err?.name === 'AbortError'
          ? `GitHub did not answer in ${Math.round(cfg.timeoutMs / 1000)} seconds`
          : err?.kind === 'too_large'
            ? 'GitHub sent an answer too large to be a release'
            : err instanceof SyntaxError
              ? 'GitHub sent something that is not a release'
              : 'Could not reach GitHub';
    }
    if (stopped) return;
    writeState(app.db, next);
    if (next.error) app.log.warn({ repo: cfg.repo }, `update check: ${next.error}`);
    else if (next.latest && compareVersions(next.latest.version, current) > 0) {
      app.log.info({ latest: next.latest.version, current }, 'update check: a newer Host-Caster is available');
    }
  }

  /** Runs a check (one at a time: a second caller waits for the same one). */
  function check() {
    inflight ??= run().finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  /** What the owner sees: GET /api/server/update. */
  function status() {
    const state = readUpdateState(app.db, cfg.repo);
    const latest = state.latest;
    return {
      current,
      enabled: cfg.enabled,
      repo: cfg.repo,
      ...(state.checkedAt ? { checkedAt: state.checkedAt } : {}),
      ...(latest ? { latest } : {}),
      available: Boolean(cfg.enabled && latest && compareVersions(latest.version, current) > 0),
      ...(cfg.enabled && state.error ? { error: state.error } : {}),
    };
  }

  const schedule = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await check();
      // GitHub did not answer (or the network was down): again sooner than the usual pace
      const failed = Boolean(readUpdateState(app.db, cfg.repo).error);
      if (!stopped) schedule(failed ? Math.min(cfg.retryMs, cfg.everyMs) : cfg.everyMs);
    }, ms);
    timer.unref?.();
  };

  return {
    status,
    check,
    /** 60 s after the server listens, then every 6 h, 30 min after a failed check (nothing when UPDATE_CHECK=off) */
    start() {
      if (cfg.enabled && !stopped) schedule(cfg.firstDelayMs);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inflight?.catch(() => {});
    },
  };
}
