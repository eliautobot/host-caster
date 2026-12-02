// Server updates in the app: the Settings card and the Home notice (owner of a self-hosted server only), and the calls.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/core/api';
import { UPDATE_COMMANDS, type ServerUpdate } from '@/core/api/serverUpdate';
import type { ApiSession, ServerConfig } from '@/core/types';
import { checkServerUpdateNow, dismissServerUpdate, infoFor, loadServerUpdate, useServerUpdate, whose } from '@/state/serverUpdate';
import { useSession } from '@/state/session';
import Server, { HowToCard, UpdateCardView } from '../screens/settings/Server';
import { noticeVersion, ServerUpdateBanner } from './ServerUpdateNotice';

const BASE = 'http://server.test';

const update = (more: Partial<ServerUpdate> = {}): ServerUpdate => ({
  current: '0.1.12',
  enabled: true,
  repo: 'example/host-caster',
  checkedAt: Date.now() - 60_000,
  available: true,
  latest: {
    version: '0.1.13',
    name: 'Host-Caster 0.1.13',
    url: 'https://github.com/example/host-caster/releases/tag/v0.1.13',
    publishedAt: Date.UTC(2026, 11, 2),
    notes: "## What's new\n\n- **Faster** start\n- <img src=x onerror=alert(1)>\n- [bad](javascript:alert(1)) and [docs](https://example.com/docs)",
  },
  ...more,
});

/** Signs in an account on a server of `edition`; `owner` = the server says this account runs it. */
function signIn({ owner = true, edition = 'selfhosted' as 'selfhosted' | 'online' } = {}) {
  const session = { kind: 'app', token: 't', user: { id: 'u1', name: 'DJ', providers: ['local'], ...(owner ? { serverOwner: true } : {}) } } as ApiSession;
  const config = { edition, version: '0.1.12' } as ServerConfig;
  api.configure({ baseUrl: BASE, session });
  Object.assign(api, { config, available: true });
  useSession.setState({ session, config, available: true, ready: true });
}

/** The answer as the store keeps it for the signed-in account. */
function answer(info: ServerUpdate) {
  useServerUpdate.setState({ info, key: `${BASE}|u1`, at: Date.now() });
}

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

beforeEach(() => {
  useServerUpdate.setState({ info: undefined, key: '', at: 0, loading: false, checking: false, dismissed: '' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  api.configure({ baseUrl: '', session: undefined });
  Object.assign(api, { config: undefined, available: false });
  useSession.setState({ session: undefined, config: undefined });
});

const noop = () => {};
/** The card (rendered on the server: views take what the hooks would give them). */
const card = (info: ServerUpdate | undefined, more: { loading?: boolean } = {}) =>
  html(createElement(UpdateCardView, { info, loading: more.loading ?? false, checking: false, onCheck: noop, onRetry: noop }));

describe('Home notice', () => {
  it('the owner sees the new version and How to update', () => {
    const v = noticeVersion(true, update(), '');
    expect(v).toBe('0.1.13');
    const out = html(createElement(ServerUpdateBanner, { version: v!, current: '0.1.12', onDismiss: noop }));
    expect(out).toContain('Host-Caster 0.1.13 is out for your server (it runs 0.1.12).');
    expect(out).toContain('How to update');
    expect(out).toContain('aria-label="Dismiss"');
  });

  it('nothing for others, when up to date, or once put away for that version; a newer one shows again', () => {
    expect(noticeVersion(false, update(), '')).toBeUndefined();
    expect(noticeVersion(true, update({ available: false }), '')).toBeUndefined();
    expect(noticeVersion(true, undefined, '')).toBeUndefined();
    expect(noticeVersion(true, update(), '0.1.13')).toBeUndefined();
    expect(noticeVersion(true, update({ latest: { ...update().latest!, version: '0.1.14' } }), '0.1.13')).toBe('0.1.14');
    dismissServerUpdate('0.1.13');
    expect(useServerUpdate.getState().dismissed).toBe('0.1.13');
  });

  it('an answer kept for another account or server is not used', () => {
    signIn();
    useServerUpdate.setState({ info: update(), key: `${BASE}|someone-else`, at: Date.now() });
    expect(infoFor(useServerUpdate.getState(), whose())).toBeUndefined();
    answer(update());
    expect(infoFor(useServerUpdate.getState(), whose())?.latest?.version).toBe('0.1.13');
  });
});

describe('Settings, Server updates', () => {
  it('the new version and its notes as text (never HTML)', () => {
    const out = card(update());
    expect(out).toContain('Host-Caster 0.1.13 is available (this server runs 0.1.12).');
    expect(out).toContain('<strong>Faster</strong>');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('href="javascript:');
    expect(out).toContain('href="https://example.com/docs"');
    expect(out).toContain('Release page');
    expect(out).toContain('Check now');
  });

  it('the commands to copy and the backup line', () => {
    const out = html(createElement(HowToCard, { repo: 'example/host-caster' }));
    expect(out).toContain(UPDATE_COMMANDS.docker.replace(/&/g, '&amp;'));
    expect(out).toContain(UPDATE_COMMANDS.node.replace(/&/g, '&amp;'));
    expect(out).toContain(UPDATE_COMMANDS.restart);
    expect((out.match(/>Copy</g) ?? []).length).toBe(3);
    expect(out).toContain('Your data stays; the server backs up its database automatically before an update changes it.');
    expect(out).toContain('https://github.com/example/host-caster/blob/main/docs/SELF-HOSTING.md#11-backups-updates-and-moving');
  });

  it('up to date, checks off, a failed try, no answer yet', () => {
    let out = card(update({ available: false, latest: { ...update().latest!, version: '0.1.12' } }));
    expect(out).toContain('This server runs Host-Caster 0.1.12, the newest version.');
    expect(out).toContain('Up to date');
    out = card(update({ available: false, enabled: false, latest: undefined, checkedAt: undefined }));
    expect(out).toContain('Update checks are off on this server (UPDATE_CHECK=off)');
    expect(out).not.toContain('Check now');
    expect(card(update({ available: false, error: 'GitHub did not answer in 10 seconds' }))).toContain('Last try: GitHub did not answer in 10 seconds.');
    expect(card(undefined)).toContain('Try again');
    expect(card(undefined, { loading: true })).toContain('Asking your server');
  });

  it('the page for someone who is not the owner: no update information', () => {
    signIn({ owner: false });
    answer(update());
    const out = html(createElement(Server));
    expect(out).not.toContain('0.1.13');
    expect(out).toContain('For the person who runs this server');
  });
});

describe('calls', () => {
  it('only the owner asks the server; Check now says when it is too soon', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      seen.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
      if (init.method === 'POST') {
        return new Response(JSON.stringify({ error: { code: 'too_soon', message: 'Checked a moment ago. Try again in a minute.' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(update()), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    signIn({ owner: false });
    await loadServerUpdate(true);
    expect(seen).toEqual([]);
    signIn();
    await loadServerUpdate();
    expect(seen).toEqual(['GET /api/server/update']);
    expect(useServerUpdate.getState().info?.latest?.version).toBe('0.1.13');
    // fresh: Home does not ask again within the hour
    await loadServerUpdate();
    expect(seen.length).toBe(1);
    expect(await checkServerUpdateNow()).toBe('Checked a moment ago. Try again in a minute.');
    expect(seen.at(-1)).toBe('POST /api/server/update/check');
  });
});
