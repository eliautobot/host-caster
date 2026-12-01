// Your devices: the server routes (.work/device-share.md, "Server"), on core/api/client.ts `request`. Every call
// throws ApiError with the server's code (409 key_exists, stale_rev, no_device ...).
import { request as defaultRequest, type RequestOptions } from '../api/client';
import type { AccountDevice, AccountDevicePlatform, DevicesListResponse, SocketTicket } from './types';

export type RequestFn = <T>(method: string, path: string, body?: unknown, opts?: RequestOptions) => Promise<T>;

export interface RegisterBody {
  /** an earlier device of this account with the SAME publicKey: rebinds it to this session (status kept) */
  id?: string;
  name: string;
  platform: AccountDevicePlatform;
  publicKey: string;
  serves?: boolean;
  /** a rebind proves it holds the row's private key (crypto.ts rebindProof over a fresh challenge) */
  proof?: { challenge: string; mac: string };
}

/** POST /api/devices/challenge: an ephemeral server key for one rebind proof (2 minutes, one use, this session) */
export interface RebindChallenge {
  id: string;
  serverKey: string;
  expiresAt?: number;
}

export interface AccountKeyBlob {
  keyId: string;
  recovery: string;
  createdAt: number;
}

export interface SealedCatalog {
  rev: number;
  count: number;
  sealed: string;
  updatedAt: number;
}

/** catalogs can be 12 MB: more time than the default 30 s */
const CATALOG_TIMEOUT = 120_000;
const id = (deviceId: string) => encodeURIComponent(deviceId);

export function createDevicesClient(request: RequestFn = defaultRequest) {
  return {
    list: (opts?: RequestOptions) => request<DevicesListResponse>('GET', '/api/devices', undefined, opts),
    register: (body: RegisterBody) => request<{ device: AccountDevice }>('POST', '/api/devices', body),
    challenge: () => request<RebindChallenge>('POST', '/api/devices/challenge'),
    update: (deviceId: string, patch: { name?: string; serves?: boolean }) =>
      request<{ device?: AccountDevice } | undefined>('PATCH', `/api/devices/${id(deviceId)}`, patch),
    /** 'me' = this session's device */
    remove: (deviceId: string | 'me', opts?: RequestOptions) => request<void>('DELETE', `/api/devices/${id(deviceId)}`, undefined, opts),
    createKey: (body: { keyId: string; recovery: string; wrappedKey: string }) => request<unknown>('POST', '/api/devices/key', body),
    getKey: () => request<AccountKeyBlob>('GET', '/api/devices/key'),
    putRecovery: (body: { keyId: string; recovery: string }) => request<unknown>('PUT', '/api/devices/key/recovery', body),
    /** Start over: deletes the key and every catalog; every device back to pending */
    deleteKey: () => request<void>('DELETE', '/api/devices/key'),
    approve: (deviceId: string, wrappedKey: string) => request<unknown>('POST', `/api/devices/${id(deviceId)}/approve`, { wrappedKey }),
    deny: (deviceId: string) => request<unknown>('POST', `/api/devices/${id(deviceId)}/deny`),
    /** this session's pending device approves itself (it opened the recovery blob) */
    recover: (wrappedKey: string) => request<unknown>('POST', '/api/devices/me/recover', { wrappedKey }),
    myKey: () => request<{ wrappedKey: string; keyId: string }>('GET', '/api/devices/me/key'),
    putCatalog: (body: { rev: number; count: number; sealed: string }) =>
      request<unknown>('PUT', '/api/devices/me/catalog', body, { timeoutMs: CATALOG_TIMEOUT }),
    deleteCatalog: () => request<void>('DELETE', '/api/devices/me/catalog'),
    getCatalog: (deviceId: string) => request<SealedCatalog>('GET', `/api/devices/${id(deviceId)}/catalog`, undefined, { timeoutMs: CATALOG_TIMEOUT }),
    socketTicket: () => request<SocketTicket>('POST', '/api/devices/socket'),
  };
}

export type DevicesClient = ReturnType<typeof createDevicesClient>;
