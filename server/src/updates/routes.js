// Server updates for the owner of a self-hosted server (auth/owner.js): GET /api/server/update says what runs and what
// GitHub's latest release is (check.js); POST /api/server/update/check asks now (at most once a minute). Everyone
// else gets 404, as if the routes were not there. The online edition has none of this (it is deployed by its operator).
import { isServerOwner } from '../auth/owner.js';
import { HttpError } from '../errors.js';
import { createUpdateChecker } from './check.js';

/** Registered on the root app (like devices/): the schedule starts when the server listens. */
export async function registerUpdates(app) {
  if (app.config.online.enabled) return;
  const checker = createUpdateChecker(app);
  app.decorate('updates', checker);
  app.addHook('onListen', async () => checker.start());
  app.addHook('onClose', async () => checker.stop());

  const ownerOnly = (req) => {
    if (!isServerOwner(app, req.user)) throw new HttpError(404, 'not_found', 'Not found');
  };
  let lastCheckNow = 0;

  app.get('/api/server/update', async (req) => {
    ownerOnly(req);
    return checker.status();
  });

  app.post('/api/server/update/check', async (req, reply) => {
    ownerOnly(req);
    if (!app.config.updates.enabled) {
      throw new HttpError(409, 'update_check_off', 'Update checks are off on this server (UPDATE_CHECK=off)');
    }
    const wait = lastCheckNow + app.config.updates.checkNowMs - Date.now();
    if (wait > 0) {
      reply.header('retry-after', String(Math.ceil(wait / 1000)));
      throw new HttpError(429, 'too_soon', 'Checked a moment ago. Try again in a minute.');
    }
    lastCheckNow = Date.now();
    await checker.check();
    return checker.status();
  });
}
