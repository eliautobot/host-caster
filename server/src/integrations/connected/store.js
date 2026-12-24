// Tokens and actual OAuth grants are sealed together and bound to a single
// listener, provider and account. App permissions can only narrow this grant.
import { randomBytes } from 'node:crypto';
import { HttpError } from '../../errors.js';

export const permissions = ['tasks', 'calendar', 'writeTasks', 'writeCalendar'];
const generation = () => randomBytes(16).toString('hex');
const aad = (uid, provider, account) => `connected:${uid}:${provider}:${account}`;

export function allowed(grants = {}, settings = grants) {
  const on = (key) => grants[key] === true && settings[key] === true;
  return {
    tasks: on('tasks'),
    calendar: on('calendar'),
    writeTasks: on('tasks') && on('writeTasks'),
    writeCalendar: on('calendar') && on('writeCalendar'),
  };
}

export function getLink(app, uid, provider) {
  const row = app.db.prepare('SELECT * FROM connected_links WHERE user_id=? AND provider=?').get(uid, provider);
  if (!row) return undefined;
  try {
    const { tokens, grants } = JSON.parse(app.sealer.open(row.tokens_enc, aad(uid, provider, row.account_id)));
    const settings = allowed(grants, JSON.parse(row.settings));
    if (!tokens?.accessToken) return undefined;
    return { accountId: row.account_id, grantId: row.grant_id, connectedAt: row.linked_at, tokens, grants, settings, sealed: row.tokens_enc };
  } catch {
    // A replaced server key or invalid record cannot authorize anything.
    return undefined;
  }
}

export function saveLink(app, uid, provider, { accountId, tokens, grants, settings = grants }) {
  const sealed = app.sealer.seal(JSON.stringify({ tokens, grants }), aad(uid, provider, accountId));
  app.db.prepare(`INSERT INTO connected_links (user_id, provider, account_id, grant_id, tokens_enc, settings, linked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, provider) DO UPDATE SET
        account_id=excluded.account_id, grant_id=excluded.grant_id, tokens_enc=excluded.tokens_enc,
        settings=excluded.settings, linked_at=excluded.linked_at`)
    .run(uid, provider, accountId, generation(), sealed, JSON.stringify(allowed(grants, settings)), Date.now());
}

// Compare-and-swap the exact token version used to refresh. A disconnect or
// new link always wins. Keep any concurrent change to the listener's switches.
export function rotate(app, uid, provider, previous, tokens, grants) {
  const sealed = app.sealer.seal(JSON.stringify({ tokens, grants }), aad(uid, provider, previous.accountId));
  app.db.prepare('UPDATE connected_links SET tokens_enc=? WHERE user_id=? AND provider=? AND tokens_enc=?')
    .run(sealed, uid, provider, previous.sealed);
}

export function setPermissions(app, uid, provider, current, settings) {
  if (permissions.some((key) => settings[key] && !current.grants[key])) {
    throw new HttpError(403, 'scope_missing', 'Reconnect to grant this permission');
  }
  const revoked = permissions.some((key) => current.settings[key] && !settings[key]);
  app.db.prepare('UPDATE connected_links SET settings=?, grant_id=? WHERE user_id=? AND provider=?')
    .run(JSON.stringify(settings), revoked ? generation() : current.grantId, uid, provider);
}

export function cancelFlows(app, uid, provider) {
  app.db.prepare(`DELETE FROM auth_flows WHERE user_id=? AND provider=?
    AND kind IN ('connectedstart','connectedoauth','connectedpending','connectedfinish')`).run(uid, provider);
}

export function removeLink(app, uid, provider, previous) {
  if (previous) {
    app.db.prepare('DELETE FROM connected_links WHERE user_id=? AND provider=? AND tokens_enc=?')
      .run(uid, provider, previous.sealed);
    return;
  }
  cancelFlows(app, uid, provider);
  app.db.prepare('DELETE FROM connected_links WHERE user_id=? AND provider=?').run(uid, provider);
}
