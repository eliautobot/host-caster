// ICE servers handed to the devices with each hub ticket: ICE_SERVERS (STUN, or TURN with fixed credentials in the JSON
// form) plus, when TURN_URLS and TURN_SECRET are set, short-lived TURN credentials in coturn's use-auth-secret format.
// No import of config.js here (config.js imports this file).
import { createHmac, randomBytes } from 'node:crypto';

export const DEFAULT_ICE_SERVERS = 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478';

const ICE_URL = /^(stuns?|turns?):[^\s,]+$/i;
const isTurn = (url) => /^turns?:/i.test(url);

function checkUrls(urls, where) {
  const list = Array.isArray(urls) ? urls : [urls];
  if (!list.length || !list.every((u) => typeof u === 'string' && ICE_URL.test(u))) {
    throw new Error(`${where}: every address must start with stun:, stuns:, turn: or turns: (got ${JSON.stringify(urls)})`);
  }
  return list;
}

/**
 * ICE_SERVERS -> RTCIceServer[]. A comma (or space) list of stun: addresses, `none` for no servers, or a JSON array of
 * RTCIceServer objects (TURN with fixed credentials: { urls, username, credential }). Throws on a value a browser
 * would refuse (a turn: address without credentials makes RTCPeerConnection throw on every device).
 * @param {string | undefined} value
 */
export function parseIceServers(value) {
  const text = String(value ?? '').trim() || DEFAULT_ICE_SERVERS;
  if (/^none$/i.test(text)) return [];
  if (text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('ICE_SERVERS: not valid JSON (use a JSON array of { urls, username?, credential? })');
    }
    if (!Array.isArray(parsed)) throw new Error('ICE_SERVERS: the JSON form must be an array');
    return parsed.map((s, i) => {
      const where = `ICE_SERVERS[${i}]`;
      if (!s || typeof s !== 'object') throw new Error(`${where}: must be an object with urls`);
      const urls = checkUrls(s.urls, where);
      const out = { urls: Array.isArray(s.urls) ? urls : urls[0] };
      if (s.username !== undefined || s.credential !== undefined || urls.some(isTurn)) {
        if (typeof s.username !== 'string' || typeof s.credential !== 'string' || !s.username || !s.credential) {
          throw new Error(`${where}: turn: addresses need a username and a credential`);
        }
        out.username = s.username;
        out.credential = s.credential;
      }
      return Object.freeze(out);
    });
  }
  const urls = checkUrls(text.split(/[\s,]+/).filter(Boolean), 'ICE_SERVERS');
  const turn = urls.find(isTurn);
  if (turn) {
    throw new Error(`ICE_SERVERS: ${turn} needs credentials: use TURN_URLS with TURN_SECRET, or the JSON form with username and credential`);
  }
  return urls.map((u) => Object.freeze({ urls: u }));
}

/** TURN_URLS -> the list (turn:/turns: only); empty = no TURN credentials minted. */
export function parseTurnUrls(value, secret) {
  const urls = String(value ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!urls.length) return [];
  checkUrls(urls, 'TURN_URLS');
  if (!urls.every(isTurn)) throw new Error('TURN_URLS: only turn: and turns: addresses (put stun: ones in ICE_SERVERS)');
  if (!secret) throw new Error('TURN_URLS needs TURN_SECRET (the static-auth-secret of coturn use-auth-secret)');
  return urls;
}

/**
 * Time-limited TURN credentials (coturn use-auth-secret / the TURN REST API draft): username `<expiry>:<random>`,
 * credential base64(HMAC-SHA1(secret, username)). The random part keeps account ids out of the TURN server's logs.
 */
export function turnCredentials(secret, ttlSec, now = Date.now()) {
  const username = `${Math.floor(now / 1000) + ttlSec}:${randomBytes(8).toString('hex')}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

/** The ICE list for one ticket: the configured servers, then the operator's TURN with fresh credentials. */
export function iceServersFor(devicesConfig, now = Date.now()) {
  const list = devicesConfig.iceServers.map((s) => ({ ...s }));
  if (devicesConfig.turnUrls.length) {
    list.push({ urls: [...devicesConfig.turnUrls], ...turnCredentials(devicesConfig.turnSecret, devicesConfig.turnTtl, now) });
  }
  return list;
}
