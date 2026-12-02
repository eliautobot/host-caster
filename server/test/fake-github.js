// A stand-in for GitHub's "latest release" API on 127.0.0.1 (the server's UPDATE_API): answers what the test sets,
// with an ETag and 304 for If-None-Match, and records every request.
import { createServer } from 'node:http';

/**
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ base: string, requests: { url: string, headers: object }[], set: (answer: object) => void }>}
 */
export async function fakeGitHub(t) {
  /** { status?, release?, etag?, delayMs?, raw? } */
  let answer = { status: 404 };
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    const a = answer;
    const send = () => {
      if (a.etag && req.headers['if-none-match'] === a.etag) {
        res.writeHead(304, { etag: a.etag }).end();
        return;
      }
      if (a.status && a.status !== 200) {
        res.writeHead(a.status, { 'content-type': 'application/json' }).end('{"message":"Not Found"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', ...(a.etag ? { etag: a.etag } : {}) });
      res.end(a.raw ?? JSON.stringify(a.release));
    };
    if (a.delayMs) setTimeout(send, a.delayMs).unref();
    else send();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    set: (a) => {
      answer = a;
    },
  };
}

/** A GitHub release JSON for `version` (fields the server reads; GitHub sends many more). */
export const release = (version, more = {}) => ({
  tag_name: `v${version}`,
  name: `Host-Caster ${version}`,
  html_url: `https://github.com/example/host-caster/releases/tag/v${version}`,
  published_at: '2026-12-01T12:00:00Z',
  draft: false,
  prerelease: false,
  body: `## What's new\n\n- **Faster** start\n- [Docs](https://example.com/docs)\n`,
  ...more,
});
