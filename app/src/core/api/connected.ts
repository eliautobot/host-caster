// Only the Host-Caster session is used here. The server owns provider tokens.
import type { CalendarEvent, TaskProvider } from '../types';
import { api, request } from './client';
import { kvGet, kvSet, kvDelete } from '../db/kv';
import { createEmitter } from '../util/emitter';

export const SERVICES = { microsoft: 'Microsoft To Do', todoist: 'Todoist' } as const;
export const PROVIDERS = Object.keys(SERVICES) as TaskProvider[];
export interface Permissions {
  tasks: boolean;
  writeTasks: boolean;
  calendar: boolean;
  writeCalendar: boolean;
}
export interface ConnectionStatus extends Permissions {
  configured: boolean;
  connected: boolean;
  accountId?: string;
  grants: Permissions;
}
export interface TaskSnapshot {
  accountId: string;
  lists: { id: string; title: string; default?: boolean; editable?: boolean }[];
  tasks: { id: string; listId: string; title: string; status: 'needsAction' | 'completed'; due?: string; link?: string; recurring?: boolean; canDate?: boolean }[];
  partialLists: string[];
  partial?: boolean;
}
export interface Appointment extends Pick<CalendarEvent, 'id' | 'start' | 'title' | 'allDay' | 'location'> {
  end: number;
  editable: boolean;
  link?: string;
}
const path = (p: TaskProvider) => `/api/connected/${p}`;
const options = { timeoutMs: 30_000 };
export const serviceEvents = createEmitter<{ change: TaskProvider }>();
export const connected = {
  status: (p: TaskProvider) => request<ConnectionStatus>('GET', path(p) + '/status'),
  settings: (p: TaskProvider, patch: Partial<Permissions>) => request<ConnectionStatus>('PUT', path(p) + '/settings', patch),
  disconnect: (p: TaskProvider) => request<void>('DELETE', path(p)),
  tasks: (p: TaskProvider) => request<TaskSnapshot>('GET', path(p) + '/tasks', undefined, options),
  calendar: () => request<{ accountId: string; events: Appointment[]; partial?: boolean }>('GET', path('microsoft') + '/calendar', undefined, options),
};

const b64 = (v: Uint8Array) => btoa(String.fromCharCode(...v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const key = (p: TaskProvider) => `connected:pkce:${p}`;
const owner = () => JSON.stringify([api.baseUrl, api.session?.user?.id]);

export async function startConnection(p: TaskProvider, permissions: Permissions) {
  const { isNative, isDesktop, openAuthUrl } = await import('../native');
  const app = isNative || isDesktop;
  if (!app && (await import('./auth')).usesBearer()) throw new Error('Connect from Settings on your server’s own web app first.');
  const verifier = app ? b64(crypto.getRandomValues(new Uint8Array(32))) : undefined;
  const cc = verifier && b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const account = owner();
  const { url } = await request<{ url: string }>('POST', path(p) + '/start',
    { ...permissions, ...(app ? { app: true, cc } : { return: '/settings/connections' }) });
  if (account !== owner()) throw new Error('Account changed. Reconnect from Settings.');
  const origin = api.baseUrl || window.location.origin;
  const target = new URL(url, origin);
  if (!['https:', 'http:'].includes(target.protocol) || target.origin !== new URL(origin).origin) throw new Error('Unexpected sign-in destination.');
  if (app) await kvSet(key(p), { verifier, at: Date.now(), account });
  await openAuthUrl(target.href);
}

// A provider callback can include private details. Only show messages for known
// outcomes, never arbitrary error text or URLs supplied by the redirect.
const failures = ['account_changed', 'access_denied', 'scope_missing', 'token_exchange_failed', 'provider_error'] as const;
type Failure = typeof failures[number];
export function connectionError(p: TaskProvider, code: string) {
  if (code === 'account_changed') return 'Disconnect this service before switching accounts.';
  if (code === 'scope_missing') return 'The requested access was not granted. Check your switches and try again.';
  if (code === 'access_denied' || code === 'provider_error') return p === 'microsoft'
    ? 'Microsoft did not grant access. If you use a work or school account, your administrator may need to approve Host-Caster.'
    : 'Todoist did not grant access. Check your permissions and try again.';
  if (code === 'token_exchange_failed') return 'Could not verify the connection with the service. Please try again.';
  return 'Consent was cancelled or expired. Try again.';
}

export async function finishConnection(url: string, ready: () => Promise<unknown>): Promise<{ provider: TaskProvider; ok: boolean; error?: Failure } | undefined> {
  if (!url.startsWith('hostcaster://connected?')) return;
  const q = new URL(url).searchParams;
  const provider = q.get('provider');
  if (provider !== 'microsoft' && provider !== 'todoist') return;
  await ready();
  const saved = (await kvGet<{ verifier: string; account: string; at: number }>(key(provider)))?.value;
  const code = q.get('code');
  if (!saved || saved.account !== owner() || !api.signedIn || Date.now() - saved.at > 600_000) return { provider, ok: false };
  if (q.has('error')) return { provider, ok: false, error: failures.find((key) => key === q.get('error')) };
  if (!code) return { provider, ok: false };
  try {
    const result = await request<ConnectionStatus>('POST', path(provider) + '/finish', { code, verifier: saved.verifier });
    if (saved.account !== owner()) return;
    await kvDelete(key(provider));
    return { provider, ok: result.connected };
  } catch {
    return { provider, ok: false };
  }
}
