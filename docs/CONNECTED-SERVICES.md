# Microsoft To Do, Outlook Calendar and Todoist

**Settings → Connections** lets each signed-in listener connect their own services. These are not sign-in methods.
A server owner registers each app once; that alone gives hosts no access to anyone's data.

## Choosing access

1. Turn on **Read** for the tasks or calendar you want to use. Sign in to the service and review its consent screen.
   Microsoft To Do and Outlook Calendar use the same Microsoft account, with separate controls.
2. To make changes at the source, turn on **Manage** for that service. If prompted, approve the additional permissions
   at Microsoft or Todoist. Check the switch afterward: a service may grant less than you requested.
3. Choose a default for new items if you want. This does not grant permission or move existing items between services.
4. Turn off **Manage** to keep reading but stop new changes. Turning off **Read** also turns off management.
   Turning off a switch does not delete originals or undo changes already sent to the service.

To change accounts, **Disconnect** first. Selecting a different account while adding permissions does not replace
the existing one. Use the server's own web app or an installed client for consent. A browser signed in to a different
server cannot complete the connection.

## Server setup

Use the server's actual HTTPS `PUBLIC_URL` as the base for the exact callbacks below. Plain HTTP is accepted only on
loopback for development. Use a stable server encryption key and protect it and database backups as described in
[Self-hosting](SELF-HOSTING.md). Configure the desired provider's two environment variables on the **server**, not the
client, then restart the server. Neither provider is enabled by default. Do not put secrets in a build or source control.

### Microsoft

1. Register an app in Microsoft Entra. For the default common authority, choose support for accounts in any
   organizational directory and personal Microsoft accounts. Use the **Web** platform, not SPA or a public client:
   Host-Caster's server performs the [authorization code exchange](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)
   even when consent starts on a phone.
2. Register the redirect URI `<PUBLIC_URL>/auth/connected/microsoft/callback`. Set `MICROSOFT_CLIENT_ID` to
   the application (client) ID and `MICROSOFT_CLIENT_SECRET` to the secret **value**, not its ID. Rotate it before expiry.
3. Use delegated permissions only. Host-Caster requests [User.Read](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0)
   for account identity and `offline_access` for refresh. It requests only the chosen service scopes:
   [To Do](https://learn.microsoft.com/en-us/graph/api/todotask-update?view=graph-rest-1.0) `Tasks.Read` or `Tasks.ReadWrite`;
   [Outlook](https://learn.microsoft.com/en-us/graph/api/event-update?view=graph-rest-1.0) `Calendars.Read` or `Calendars.ReadWrite`.
   Work or school tenants may require administrator approval. No mail or application-wide permissions are needed.

### Todoist

1. Register an OAuth app in the [Todoist App Management Console](https://app.todoist.com/app-console/) with the redirect
   URI `<PUBLIC_URL>/auth/connected/todoist/callback`. Use refresh tokens.
2. Set `TODOIST_CLIENT_ID` and `TODOIST_CLIENT_SECRET` from the registration. Do not supply a personal API token.
3. [Todoist API v1](https://developer.todoist.com/api/v1/) uses `data:read` for read-only access. Manage requests
   `data:read_write` and `data:delete` so task deletion and undoing a new task can work. These are broad provider
   scopes, not per-project permissions. Host-Caster restricts its own actions to supported task operations. If either
   write permission is missing, Host-Caster does not enable task management.

## Supported actions

- **Microsoft To Do and Todoist:** read, add, complete, reopen, rename, change a due day or delete.
  Editing requires a private, writable list. Timed and repeating dates cannot be rescheduled here.
  Microsoft recurring completions and changes with unsupported effects on subtasks are refused.
  Todoist can complete one dated, day-only occurrence; no Undo is offered for advancing a recurrence.
  Recent Todoist completion history covers seven days. Very large result sets may be partial: the server
  limits task imports to 20 lists and each paged query to four pages. Missing rows in partial results are not deletions.
- **Outlook:** read the next two weeks, create a timed appointment, or move, rename or delete your own upcoming
  timed appointment. Only the default calendar is supported. No guests, recurring series, all-day appointments or
  online meetings can be changed. Outlook writes and all deletions require explicit confirmation.
- **Dismiss** and **Snooze** affect Host-Caster only. **Done** requests a change to the linked original.
  To change a particular provider directly, say its name. If a new-task default is off or unavailable,
  hosts should ask for a different destination, not save a local substitute. Timed reminders stay in Host-Caster.
- Check **Your list → Done for you** for results. Undo is available for supported changes only while the original
  is unchanged and access remains valid. Microsoft and Todoist deletions cannot be undone here. If a service
  did not confirm an operation, inspect the original before retrying.

## How access is enforced

- The server checks the permission actually granted, the requested scope and the listener's current switches.
  A settings change alone cannot expand the OAuth grant. Connection status is local; it is not a live provider health check.
- The server checks single-use state, browser binding and session ownership. Native apps also redeem a short-lived code
  with their own verifier and session. Service credentials are never returned to the app. Avoid logging authorization
  query strings, headers or bodies in a reverse proxy.
- The server encrypts access and refresh tokens together with the granted permissions. Links are bound to a listener,
  provider and opaque account ID. Refreshes share a single request per credential in the server process. A late response
  cannot restore a disconnected link. A failed write is not retried automatically on an authorization error.
- Disconnect removes stored credentials and pending connection attempts locally. Host-Caster also attempts Todoist
  access-token revocation; an outage can prevent that. It does **not** invoke Microsoft's
  [global sign-out](https://learn.microsoft.com/graph/api/user-revokesigninsessions). To withdraw consent upstream,
  remove the integration at the provider as well (for work or school accounts, see
  [Microsoft My Apps](https://support.microsoft.com/en-us/accounts-billing/work-school/edit-or-revoke-application-permissions-in-the-my-apps-portal)).

## Release checks

From `server/` with the project's Node version and dependencies installed:

```sh
node --test test/connected-auth.test.js test/connected-providers.test.js
```

From `app/`, run `npm run typecheck`, `npm test`, then `npm run build` and `node e2e/connected.e2e.mjs dist`
with Playwright Chromium installed. The browser test signs in, grants read and write access separately, persists
defaults, loads a pending API proposal after a reload, verifies provider state, undoes changes and disconnects.
[Android](PHONE-ACTIONS.md) requires a new native build and separate device checks.

These tests use disposable local providers and databases, not live accounts. Before rollout, verify each registration
with dedicated test accounts and disposable items: deny consent, grant read-only, add management, change a test item,
inspect the original in the provider, refresh, then disable access before approving a pending change. Confirm no write
occurs after revocation, and check disconnect and reconnect on both web and installed clients.
