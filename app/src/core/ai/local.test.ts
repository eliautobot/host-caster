import { describe, expect, it } from 'vitest';
import { hostOf, isLocalAddress, isLoopbackAddress } from './local';

describe('isLocalAddress', () => {
  it.each([
    'http://localhost:11434/v1',
    'http://LOCALHOST:1234/v1',
    'http://app.localhost/v1',
    'http://127.0.0.1:8880/v1',
    'http://127.4.5.6/v1',
    'http://[::1]:11434/v1',
    'http://10.0.0.7:8000/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.254/v1',
    'http://192.168.1.20:11434/v1',
    'http://169.254.10.10/v1',
    'http://100.64.0.1/v1',
    'http://100.90.10.20:11434/v1',
    'http://100.127.255.255/v1',
    'http://[fd12:3456::1]:8000/v1',
    'http://[fc00::1]/v1',
    'http://[fe80::1]/v1',
    'http://[::ffff:192.168.1.2]/v1',
    'http://studio-pc.local:11434/v1',
    'https://gpu-box.tail1234.ts.net/v1',
    'http://nas.home.arpa:5000/v1',
    'http://studio-pc:11434/v1',
    '192.168.1.20:11434/v1',
  ])('%s is local', (url) => expect(isLocalAddress(url)).toBe(true));

  it.each([
    'https://api.openai.com/v1',
    'https://api.anthropic.com',
    'https://openrouter.ai/api/v1',
    'http://8.8.8.8/v1',
    'http://172.32.0.1/v1',
    'http://172.15.0.1/v1',
    'http://100.63.255.255/v1',
    'http://100.128.0.1/v1',
    'http://192.169.1.1/v1',
    'http://[2001:db8::1]/v1',
    'http://localhost.example.com/v1',
    'http://my.local.example.com/v1',
    'ftp://192.168.1.2/',
    '',
    undefined,
    'not a url at all',
  ])('%s is not local', (url) => expect(isLocalAddress(url)).toBe(false));

  it('loopback: only this very device', () => {
    expect(isLoopbackAddress('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackAddress('http://127.0.0.1:1234')).toBe(true);
    expect(isLoopbackAddress('http://[::1]/v1')).toBe(true);
    expect(isLoopbackAddress('http://192.168.1.20:11434/v1')).toBe(false);
    expect(isLoopbackAddress('http://studio-pc.local/v1')).toBe(false);
    expect(isLoopbackAddress('https://api.openai.com/v1')).toBe(false);
  });

  it('hostOf', () => {
    expect(hostOf('http://[::1]:80/x')).toBe('::1');
    expect(hostOf('HTTP://Studio-PC.Local./v1')).toBe('studio-pc.local');
    expect(hostOf('mailto:a@b.c')).toBeUndefined();
  });
});
