// Your devices (both editions; never in src/online): a person's own signed-in devices list each other and play each
// other's music, end-to-end encrypted. The server introduces devices (routes.js), keeps their sealed catalogs, runs the
// hub socket (hub.js) and, when DEVICE_RELAY is on, relays ciphertext. Contract: .work/device-share.md.
import { routePath } from '../auth/session.js';
import { createHub } from './hub.js';
import { createChallenges } from './proof.js';
import { deviceRoutes } from './routes.js';

/** Requests after which a session may have ended: the account's sockets re-check their sessions at once. */
const SESSION_ENDS = new Set(['POST /api/auth/logout', 'DELETE /api/me/sessions', 'DELETE /api/me']);

/**
 * Called by createServer before the other routes (so the hook below sees every route): decorates app.deviceHub,
 * takes WebSocket upgrades on /api/devices/socket and registers the REST routes.
 */
export async function registerDevices(app) {
  const hub = createHub(app);
  app.decorate('deviceHub', hub);
  // rebind proofs (proof.js): open challenges live in memory, like hub tickets
  app.decorate('deviceChallenges', createChallenges());
  const onUpgrade = (req, socket, head) => {
    if (hub.handleUpgrade(req, socket, head)) return;
    // nobody else takes upgrades: answer instead of leaving the connection open
    if (app.server.listenerCount('upgrade') === 1) {
      socket.on('error', () => {});
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  };
  app.server.on('upgrade', onUpgrade);
  // sign-out and account deletion end the account's sockets now (the 25 s ping re-check catches every other way)
  app.addHook('onResponse', async (req, reply) => {
    if (req.user && reply.statusCode < 400 && SESSION_ENDS.has(`${req.method} ${routePath(req)}`)) hub.recheckUser(req.user.id);
  });
  // open sockets would keep the HTTP server from closing: they go before it does
  app.addHook('preClose', async () => {
    app.server.off('upgrade', onUpgrade);
    await hub.close();
  });
  await app.register(deviceRoutes);
}
