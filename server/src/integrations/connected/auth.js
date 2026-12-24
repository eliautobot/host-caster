// Delegated Microsoft Graph and Todoist OAuth grants for the signed-in listener.
// These are service connections, never identities for signing in to Host-Caster.
import { createHmac } from 'node:crypto';
import { deriveKey } from '../../crypto.js';
import { HttpError } from '../../errors.js';
import { providerFetch } from '../../net/http.js';
import { allowed, getLink, removeLink, rotate } from './store.js';

export const providers = ['microsoft', 'todoist'];

export function configOf(app, provider) {
  if (!providers.includes(provider)) throw new HttpError(404, 'unknown_provider', 'Unknown service');
  return app.config[provider];
}

export function status(app, uid, provider) {
  const configured = configOf(app, provider).enabled;
  const link = configured && getLink(app, uid, provider);
  if (!link || (!link.tokens.refreshToken && !(link.tokens.expiresAt > Date.now()))) return { configured, connected: false, ...allowed(), grants: allowed() };
  const { accountId, connectedAt, grants, settings } = link;
  return { configured, connected: true, accountId, connectedAt, ...settings, grants: allowed(grants) };
}

function scopes(provider, requested) {
  if (provider === 'todoist') return requested.writeTasks ? 'data:read_write,data:delete' : 'data:read';
  const names = ['User.Read', 'offline_access'];
  if (requested.tasks) names.push(requested.writeTasks ? 'Tasks.ReadWrite' : 'Tasks.Read');
  if (requested.calendar) names.push(requested.writeCalendar ? 'Calendars.ReadWrite' : 'Calendars.Read');
  return names.join(' ');
}

// Providers may grant fewer scopes than requested, or return previous scopes.
// Never infer consent to write from a successful OAuth exchange.
function grantsFrom(provider, scope, requested) {
  if (typeof scope !== 'string') return allowed();
  const names = new Set(scope.split(/[,\s]+/).map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//, '')));
  const grants = provider === 'microsoft'
    ? {
        tasks: names.has('Tasks.Read') || names.has('Tasks.ReadWrite'),
        calendar: names.has('Calendars.Read') || names.has('Calendars.ReadWrite'),
        writeTasks: names.has('Tasks.ReadWrite'),
        writeCalendar: names.has('Calendars.ReadWrite'),
      }
    : {
        tasks: names.has('data:read') || names.has('data:read_write'),
        writeTasks: names.has('data:read_write') && names.has('data:delete'),
      };
  return allowed(grants, requested);
}

const redirectUri = (app, provider) => `${app.config.publicUrl}/auth/connected/${provider}/callback`;
const reconnect = () => new HttpError(409, 'connection_expired', 'Reconnect this service in Settings, Connections');
const denied = () => new HttpError(403, 'service_off', 'This action is turned off in Settings, Connections');
const invalidToken = () => new HttpError(502, 'token_exchange_failed', 'This service did not complete authorization');

export function authorizeUrl(app, provider, requested, state, challenge) {
  const config = configOf(app, provider);
  const query = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    state,
    redirect_uri: redirectUri(app, provider),
    scope: scopes(provider, requested),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(provider === 'microsoft' ? { prompt: 'select_account', response_mode: 'query' } : {}),
  });
  return `${config.authUrl}?${query}`;
}

// Bound the decompressed response before buffering, including error pages.
async function smallJson(res) {
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) break;
      chunks.push(chunk);
    }
    if (bytes <= 256 * 1024) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // Malformed, cancelled or incomplete response: no credentials were proven.
  }
  throw invalidToken();
}

async function tokenRequest(app, provider, requested, params, previous) {
  const config = configOf(app, provider);
  const res = await providerFetch(config.tokenUrl, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  const body = await smallJson(res);
  if (!res.ok) {
    if (previous && ['invalid_grant', 'invalid_refresh_token', 'interaction_required'].includes(body?.error)) throw reconnect();
    throw invalidToken();
  }
  if (typeof body?.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(body.access_token) || !/^bearer$/i.test(body.token_type)) throw invalidToken();
  if (typeof body.expires_in !== 'number' && !(typeof body.expires_in === 'string' && /^\d+$/.test(body.expires_in))) throw invalidToken();
  const lifetime = Number(body.expires_in);
  const expiresAt = Date.now() + lifetime * 1000;
  if (!Number.isSafeInteger(lifetime) || lifetime <= 0 || !Number.isSafeInteger(expiresAt)) throw invalidToken();
  if (body.scope != null && typeof body.scope !== 'string') throw invalidToken();
  const grants = previous && body.scope == null ? requested : grantsFrom(provider, body.scope, requested);
  if (!grants.tasks && !grants.calendar) {
    if (previous) throw reconnect();
    throw new HttpError(403, 'scope_missing', 'Grant access to at least one requested service');
  }
  const refreshToken = body.refresh_token ?? previous?.refreshToken;
  if (refreshToken != null && (typeof refreshToken !== 'string' || !/^\S+$/.test(refreshToken))) throw invalidToken();
  return { tokens: { accessToken: body.access_token, refreshToken, expiresAt }, grants };
}

export async function exchangeCode(app, uid, provider, requested, code, verifier) {
  const { grants, tokens } = await tokenRequest(app, provider, requested, {
    grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri(app, provider),
  });
  // Get the account id from the authenticated service, not a display name,
  // email address, unsigned token contents or app-supplied identifier.
  const profile = provider === 'microsoft' ? '/me?$select=id' : '/user';
  const res = await providerFetch(configOf(app, provider).apiBase + profile, {
    redirect: 'error',
    headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw invalidToken();
  }
  const id = (await smallJson(res))?.id;
  if (typeof id !== 'string' || !id.trim() || id.length > 512) throw invalidToken();
  const accountId = createHmac('sha256', deriveKey(app.config.secretKey, 'connected-account'))
    .update(JSON.stringify([uid, provider, id])).digest('hex');
  return { accountId, grants, tokens };
}

// One refresh per credential even when multiple agent tools, sync and a tap
// hit the same expiry. Refresh tokens can rotate and must not be reused.
const refreshing = new WeakMap();

async function refresh(app, uid, provider, link) {
  try {
    const { grants, tokens } = await tokenRequest(app, provider, link.grants, {
      grant_type: 'refresh_token',
      refresh_token: link.tokens.refreshToken,
      ...(provider === 'microsoft' ? { scope: scopes(provider, link.grants) } : {}),
    }, link.tokens);
    rotate(app, uid, provider, link, tokens, grants);
  } catch (err) {
    // Only a definitive rejection invalidates the link. Network outages and
    // temporary provider errors leave the encrypted refresh token intact.
    if (err.code === 'connection_expired') removeLink(app, uid, provider, link);
    throw err;
  }
}

/** Called after a 401. Never replay an uncertain write. */
export function invalidateAccess(app, uid, provider, token) {
  const current = getLink(app, uid, provider);
  if (!current || current.tokens.accessToken !== token || refreshing.get(app)?.has(current.sealed)) return;
  if (!current.tokens.refreshToken) return removeLink(app, uid, provider, current);
  rotate(app, uid, provider, current, { ...current.tokens, expiresAt: 0 }, current.grants);
}

export async function access(app, uid, provider, capability, write = false) {
  const config = configOf(app, provider);
  if (!config.enabled) throw new HttpError(409, 'provider_disabled', 'This service is not configured');
  if (!['tasks', 'calendar'].includes(capability) || (provider === 'todoist' && capability !== 'tasks')) throw denied();
  const key = write ? (capability === 'tasks' ? 'writeTasks' : 'writeCalendar') : capability;
  const read = () => {
    const link = getLink(app, uid, provider);
    if (!link) throw reconnect();
    if (!link.settings[key]) throw denied();
    return link;
  };
  let link = read();
  if (link.tokens.expiresAt <= Date.now() + 60_000 && link.tokens.refreshToken) {
    const pending = refreshing.get(app) ?? new Map();
    refreshing.set(app, pending);
    // A permission toggle changes the grant generation but not the refresh
    // token. New readers must still share the in-flight token exchange.
    if (!pending.has(link.sealed)) {
      const current = link;
      pending.set(current.sealed, refresh(app, uid, provider, current).finally(() => pending.delete(current.sealed)));
    }
    await pending.get(link.sealed);
    const current = read();
    if (current.grantId !== link.grantId || current.accountId !== link.accountId) throw denied();
    link = current;
  }
  if (!(link.tokens.expiresAt > Date.now())) throw reconnect();
  return { token: link.tokens.accessToken, accountId: link.accountId, grantId: link.grantId, baseUrl: config.apiBase };
}

/** Remove locally first, cancelling pending grants even if the network is down.
 * Todoist offers per-token revocation. Never revoke an entire Microsoft session. */
export async function forgetConnected(app, uid, only) {
  if (only !== undefined) configOf(app, only);
  const selected = only === undefined ? providers : [only];
  for (const provider of selected) {
    const link = getLink(app, uid, provider);
    removeLink(app, uid, provider);
    const config = configOf(app, provider);
    if (provider !== 'todoist' || !link || !config.enabled) continue;
    await providerFetch(config.revokeUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: link.tokens.accessToken, token_type_hint: 'access_token' }),
    }, 5000).then((res) => res.body?.cancel()).catch(() => undefined);
  }
}
