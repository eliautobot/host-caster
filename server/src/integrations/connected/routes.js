// The app asks for a short-lived start ticket. Its browser binds the round trip;
// a phone also has to redeem the one-time result from its own signed-in session.
import { appChallengeOf, bindBrowser, browserMatches, verifierMatches } from '../../auth/binding.js';
import { pkcePair, putFlow, takeFlow } from '../../auth/flows.js';
import { requireUser } from '../../auth/session.js';
import { HttpError } from '../../errors.js';
import { authorizeUrl, configOf, exchangeCode, forgetConnected, status } from './auth.js';
import { allowed, cancelFlows, getLink, permissions, saveLink, setPermissions } from './store.js';

const api = '/api/connected/:provider';
const browser = '/auth/connected/:provider';
const connections = '/settings/connections';
const webBack = (app, provider, result, route = connections) =>
  `${app.config.publicUrl}/#${route}${route.includes('?') ? '&' : '?'}${new URLSearchParams({ [provider]: result })}`;
const appBack = (app, provider, fields) => `${app.config.appScheme}://connected?${new URLSearchParams({ provider, ...fields })}`;
const finishKey = (uid, provider) => `connectedfinish:${uid}:${provider}`;
const bad = (message) => new HttpError(400, 'invalid_request', message);
const expired = () => new HttpError(400, 'code_invalid', 'That connection request expired. Try again.');

function configured(app, provider) {
  if (!configOf(app, provider).enabled) throw new HttpError(409, 'provider_disabled', 'This service is not configured');
}

function choices(provider, body, previous) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Send a settings object');
  const updates = Object.keys(body).filter((key) => permissions.includes(key));
  const keys = previous ? permissions : [...permissions, 'app', 'cc', 'return'];
  if (Object.keys(body).some((k) => !keys.includes(k)) || updates.some((k) => typeof body[k] !== 'boolean')) {
    throw bad('Use the supported switches with true or false');
  }
  if (previous && !updates.length) throw bad('Choose a switch to change');
  if (provider === 'todoist' && (body.calendar || body.writeCalendar)) throw bad('Todoist supports tasks only');
  const next = { ...(previous ?? allowed()) };
  if (!updates.length) next.tasks = true;
  for (const key of updates) next[key] = body[key];
  for (const [read, write] of [['tasks', 'writeTasks'], ['calendar', 'writeCalendar']]) {
    if (body[read] === false && body[write]) throw bad('Reading is required to verify changes');
    if (body[read] === false) next[write] = false;
    if (body[write]) next[read] = true;
  }
  if (!previous && !next.tasks && !next.calendar) throw bad('Select at least one service');
  return next;
}

function activeSession(app, flow, req) {
  const { sessionId, app: native } = flow.data;
  if (!native && (req.user?.id !== flow.userId || req.auth?.sessionId !== sessionId)) return false;
  return Boolean(app.db.prepare('SELECT 1 FROM sessions WHERE user_id=? AND id=? AND expires_at>?')
    .get(flow.userId, sessionId, Date.now()));
}

export async function connectedRoutes(app) {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
  });

  app.get(`${api}/status`, async (req) => status(app, requireUser(req).id, req.params.provider));

  app.put(`${api}/settings`, async (req) => {
    const uid = requireUser(req).id;
    const { provider } = req.params;
    configured(app, provider);
    const link = getLink(app, uid, provider);
    if (!link) throw new HttpError(409, 'not_connected', 'Connect this service first');
    setPermissions(app, uid, provider, link, choices(provider, req.body, link.settings));
    cancelFlows(app, uid, provider);
    return status(app, uid, provider);
  });

  app.delete(api, async (req, reply) => {
    await forgetConnected(app, requireUser(req).id, req.params.provider);
    return reply.status(204).send();
  });

  app.post(`${api}/start`, async (req) => {
    const uid = requireUser(req).id;
    const { provider } = req.params;
    configured(app, provider);
    const b = req.body ?? {};
    const requested = choices(provider, b);
    const native = b.app === true;
    if (b.app !== undefined && typeof b.app !== 'boolean') throw bad('app must be true or false');
    const appChallenge = native ? appChallengeOf({ cc: b.cc }) : undefined;
    if (native && (typeof b.cc !== 'string' || !appChallenge)) throw bad('The app must send a code challenge');
    if (!native && req.auth.via !== 'cookie') throw bad('Connect in the signed-in web app on this server');
    const returnTo = typeof b.return === 'string' && /^\/(?!\/)[a-zA-Z0-9/_?=&.-]{0,200}$/.test(b.return) ? b.return : connections;
    cancelFlows(app, uid, provider);
    const ticket = putFlow(app.db, 'connectedstart', {
      provider, userId: uid, data: { app: native, appChallenge, sessionId: req.auth.sessionId, returnTo, requested },
    });
    return { url: `${app.config.publicUrl}/auth/connected/${provider}/start?link=${ticket}` };
  });

  app.get(`${browser}/start`, async (req, reply) => {
    const { provider } = req.params;
    configured(app, provider);
    const flow = takeFlow(app.db, 'connectedstart', req.query?.link);
    if (!flow || flow.provider !== provider || !activeSession(app, flow, req)) {
      return reply.redirect(webBack(app, provider, 'link_expired'));
    }
    const { verifier, challenge } = pkcePair();
    const state = putFlow(app.db, 'connectedoauth', {
      provider, userId: flow.userId,
      data: { ...flow.data, bind: bindBrowser(app, req, reply), verifier: app.sealer.seal(verifier, `connected:${provider}:${flow.userId}`) },
    });
    return reply.redirect(authorizeUrl(app, provider, flow.data.requested, state, challenge));
  });

  app.get(`${browser}/callback`, async (req, reply) => {
    const { provider } = req.params;
    configured(app, provider);
    const q = req.query ?? {};
    const flow = takeFlow(app.db, 'connectedoauth', q.state);
    if (!flow || flow.provider !== provider) return reply.redirect(webBack(app, provider, 'state_invalid'));
    const { data, userId } = flow;
    const fail = (error) => reply.redirect(data.app ? appBack(app, provider, { error }) : webBack(app, provider, error, data.returnTo));
    if (!browserMatches(app, req, data.bind) || !activeSession(app, flow, req)) return fail('state_invalid');
    if (q.error) return fail(q.error === 'access_denied' ? 'access_denied' : 'provider_error');
    if (typeof q.code !== 'string' || !q.code || q.code.length > 8192) return fail('missing_code');

    // Revoking, starting a newer flow or changing a switch during token
    // exchange invalidates this guard. Never let a late response reconnect.
    const guard = putFlow(app.db, 'connectedpending', { provider, userId });
    let grant;
    try {
      const verifier = app.sealer.open(data.verifier, `connected:${provider}:${userId}`);
      grant = await exchangeCode(app, userId, provider, data.requested, q.code, verifier);
    } catch (err) {
      takeFlow(app.db, 'connectedpending', guard);
      return fail(err.code === 'scope_missing' ? 'scope_missing' : 'token_exchange_failed');
    }
    if (!takeFlow(app.db, 'connectedpending', guard) || !activeSession(app, flow, req)) return fail('state_invalid');
    // Re-consent must not silently switch the account that owns existing
    // tasks. Changing accounts requires an explicit disconnect first.
    const current = status(app, userId, provider);
    if (current.connected && current.accountId !== grant.accountId) return fail('account_changed');
    if (data.app) {
      const code = putFlow(app.db, 'connectedfinish', {
        provider, userId, data: {
          sessionId: data.sessionId, challenge: data.appChallenge,
          sealed: app.sealer.seal(JSON.stringify(grant), finishKey(userId, provider)),
        },
      });
      return reply.redirect(appBack(app, provider, { code }));
    }
    saveLink(app, userId, provider, grant);
    return reply.redirect(webBack(app, provider, 'connected', data.returnTo));
  });

  app.post(`${api}/finish`, async (req) => {
    const uid = requireUser(req).id;
    const { provider } = req.params;
    configured(app, provider);
    const flow = takeFlow(app.db, 'connectedfinish', req.body?.code);
    if (!flow || flow.provider !== provider || flow.userId !== uid || flow.data.sessionId !== req.auth.sessionId ||
        !verifierMatches(flow.data.challenge, req.body?.verifier)) throw expired();
    let grant;
    try {
      grant = JSON.parse(app.sealer.open(flow.data.sealed, finishKey(uid, provider)));
    } catch {
      throw expired();
    }
    saveLink(app, uid, provider, grant);
    return status(app, uid, provider);
  });
}
