// Disposable OAuth providers. Browser tests can supply a resource API too.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function startFakeConnectedAuth(t, handleApi) {
  const controls = { identity: 'account-1', expiresIn: 3600 };
  const log = [];
  const codes = new Map();
  const refresh = new Map();
  const access = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const [provider, ...segments] = url.pathname.slice(1).split('/');
    const path = '/' + segments.join('/');
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const raw = Buffer.concat(chunks).toString('utf8');
    const params = new URLSearchParams(raw);
    log.push({ path, provider, method: req.method, params, headers: req.headers });
    if (!['todoist', 'microsoft'].includes(provider)) return json(res, 404, {});
    const client = provider + '-client';
    const secret = provider + '-secret';
    if (path === '/authorize') {
      const q = url.searchParams;
      if (q.get('client_id') !== client || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256') {
        return json(res, 400, { error: 'invalid_request' });
      }
      const redirect = q.get('redirect_uri');
      const target = new URL(redirect);
      target.searchParams.set('state', q.get('state'));
      if (controls.deny) target.searchParams.set('error', 'access_denied');
      else {
        const code = randomUUID();
        codes.set(code, { redirect, provider, challenge: q.get('code_challenge'), scope: q.get('scope'), identity: controls.identity });
        target.searchParams.set('code', code);
      }
      res.writeHead(302, { location: target.toString() });
      return res.end();
    }
    if (path === '/token') {
      if (params.get('client_id') !== client || params.get('client_secret') !== secret) return json(res, 401, { error: 'invalid_client' });
      const renewing = params.get('grant_type') === 'refresh_token';
      const inputs = renewing ? refresh : codes;
      const key = params.get(renewing ? 'refresh_token' : 'code');
      const grant = inputs.get(key);
      if (controls.tokenError) return json(res, controls.tokenError === 'invalid_grant' ? 400 : 503, { error: controls.tokenError });
      if (!grant || grant.provider !== provider) return json(res, 400, { error: 'invalid_grant' });
      if (!renewing && (params.get('grant_type') !== 'authorization_code' || grant.redirect !== params.get('redirect_uri') ||
          createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') !== grant.challenge)) {
        return json(res, 400, { error: 'invalid_grant' });
      }
      inputs.delete(key);
      await controls.beforeIssue?.();
      const token = 'access-' + randomUUID();
      const refreshToken = 'refresh-' + randomUUID();
      const scope = controls.scope ?? grant.scope;
      access.set(token, { ...grant, scope });
      if (!controls.noRefresh) refresh.set(refreshToken, { ...grant, scope });
      return json(res, 200, {
        access_token: token, token_type: 'Bearer', scope, expires_in: controls.expiresIn,
        ...(!controls.noRefresh && { refresh_token: refreshToken }),
      });
    }
    if (provider === 'todoist' && path === '/api/v1/revoke') {
      if (req.headers.authorization !== 'Basic ' + Buffer.from(client + ':' + secret).toString('base64')) return json(res, 401, {});
      access.delete(params.get('token'));
      return json(res, 200, {});
    }
    const grant = access.get(req.headers.authorization?.replace(/^Bearer /, ''));
    if (grant?.provider !== provider) return json(res, 401, {});
    if (path === '/v1.0/me' || path === '/api/v1/user') {
      if (controls.badProfile) return json(res, 403, { error: 'upstream' });
      return json(res, 200, { id: grant.identity, token: 'private-profile-token' });
    }
    if (handleApi) return handleApi(req, res, url, raw, grant.identity);
    return json(res, 404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const close = () => new Promise((resolve) => server.close(resolve));
  t?.after(close);
  const env = {};
  for (const provider of ['microsoft', 'todoist']) {
    const prefix = provider.toUpperCase();
    env[prefix + '_CLIENT_ID'] = provider + '-client';
    env[prefix + '_CLIENT_SECRET'] = provider + '-secret';
    env[prefix + '_AUTH_URL'] = base + '/' + provider + '/authorize';
    env[prefix + '_TOKEN_URL'] = base + '/' + provider + '/token';
    env[prefix + '_API_BASE'] = base + '/' + provider + (provider === 'microsoft' ? '/v1.0' : '/api/v1');
  }
  return { base, env, controls, log, close };
}
