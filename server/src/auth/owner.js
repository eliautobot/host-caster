// The server owner on a self-hosted server: the accounts in ADMIN_EMAILS when it is set, else the first account created
// on this server (the oldest one left). Only they see server information such as updates (updates/). The online edition
// has no server owner: it is deployed by its operator, and its admins are online/admin.js.

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {{ id: string, email?: string | null } | undefined} user
 */
export function isServerOwner(app, user) {
  if (!user || app.config.online.enabled) return false;
  const emails = app.config.ownerEmails;
  if (emails.length) return Boolean(user.email) && emails.includes(String(user.email).toLowerCase());
  const first = app.db.prepare('SELECT id FROM users ORDER BY created_at, rowid LIMIT 1').get();
  return first?.id === user.id;
}
