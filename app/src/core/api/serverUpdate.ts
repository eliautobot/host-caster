// Server updates for the owner of a self-hosted server (the server's updates/): which version it runs and GitHub's
// latest release, as the server last checked it. Only the server owner gets an answer (others: 404); the online
// edition has none. The app never asks GitHub itself.
import { api, request } from './client';
import { isOnline } from './online';

export interface ServerRelease {
  version: string;
  name: string;
  /** the release page (https) */
  url: string;
  publishedAt?: number;
  /** the release notes (Markdown, up to 20,000 characters): shown as text, never as HTML */
  notes: string;
}

export interface ServerUpdate {
  /** the version the server runs */
  current: string;
  /** false: the server owner turned the check off (UPDATE_CHECK=off) */
  enabled: boolean;
  /** owner/name on GitHub */
  repo?: string;
  /** when GitHub last answered */
  checkedAt?: number;
  latest?: ServerRelease;
  /** the latest release is newer than what runs */
  available: boolean;
  /** the last try failed (plain words) */
  error?: string;
}

/** The commands in docs/SELF-HOSTING.md, section 11 (Updating), run in the folder the server was set up from. */
export const UPDATE_COMMANDS = {
  docker: 'git pull && docker compose up -d --build',
  /** without Docker: get the new code, build the web app, install the server's packages; then restart it */
  node: 'git pull && cd app && npm ci && npm run build && cd ../server && npm ci --omit=dev && cd ..',
  restart: 'sudo systemctl restart hostcaster',
} as const;

/** True when this account runs the self-hosted server it is signed in to. */
export const isServerOwner = (): boolean => !isOnline() && Boolean(api.session?.user.serverOwner);

export const serverUpdate = {
  get: () => request<ServerUpdate>('GET', '/api/server/update'),
  /** asks GitHub now (the server allows it once a minute: 429 too_soon) */
  check: () => request<ServerUpdate>('POST', '/api/server/update/check'),
};
