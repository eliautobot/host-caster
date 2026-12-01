import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appRoute } from '../main/appRoute.js';

describe('app:// routing (appProtocol.js)', () => {
  it('routes on the raw path: /_remote/ and /_device/ as they came, decoded paths for the handlers', () => {
    assert.deepEqual(appRoute('/_remote/dev-1/song%201'), { kind: 'remote', path: '/_remote/dev-1/song 1' });
    assert.deepEqual(appRoute('/_device/abc/x%2Fy.flac'), { kind: 'device', path: '/_device/abc/x/y.flac' });
    assert.deepEqual(appRoute('/index.html'), { kind: 'file', path: '/index.html' });
    assert.deepEqual(appRoute('/spotify/callback'), { kind: 'file', path: '/spotify/callback' });
  });

  it('an encoded prefix (which the request gate does not see) is not found, not served', () => {
    assert.deepEqual(appRoute('/_remote%2Fdev-1/s1'), { kind: 'hidden' });
    assert.deepEqual(appRoute('/%5Fremote/dev-1/s1'), { kind: 'hidden' });
    assert.deepEqual(appRoute('/_remote%2fdev-1/s1'), { kind: 'hidden' });
    assert.deepEqual(appRoute('/_device%2Fabc/x.mp3'), { kind: 'hidden' });
    assert.deepEqual(appRoute('/%5F%64evice/abc/x.mp3'), { kind: 'hidden' });
  });

  it('an undecodable path is a bad request', () => {
    assert.deepEqual(appRoute('/%E0%A4%A'), { kind: 'bad' });
  });
});
