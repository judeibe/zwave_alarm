import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'node:net';
import type { Request, Response } from 'express';

// src/api/app.js (via ApiError) pulls in the config loader, which validates required env vars at import time.
let verifySameOrigin: typeof import('../../src/auth/csrf.js').verifySameOrigin;
let markIngressSocket: typeof import('../../src/api/ingress.js').markIngressSocket;

beforeAll(async () => {
  process.env.SERIAL_PORT = '/dev/ttyACM0';
  process.env.DB_PATH = ':memory:';
  process.env.HTTP_PORT = '3000';
  process.env.ZWAVE_SERVER_PORT = '3001';
  process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789';
  ({ verifySameOrigin } = await import('../../src/auth/csrf.js'));
  ({ markIngressSocket } = await import('../../src/api/ingress.js'));
});

function run(method: string, headers: Record<string, string>, options: { ingress?: boolean } = {}) {
  const next = vi.fn();
  const socket = {} as Socket;
  if (options.ingress) {
    markIngressSocket(socket);
  }
  verifySameOrigin({ method, headers, socket } as unknown as Request, {} as Response, next);
  return next.mock.calls[0]?.[0] as { status?: number } | undefined;
}

describe('verifySameOrigin', () => {
  it('lets safe methods through whatever the origin', () => {
    expect(run('GET', { host: 'alarm:3000', origin: 'https://evil.example' })).toBeUndefined();
  });

  it('lets a same-origin unsafe request through', () => {
    expect(run('POST', { host: 'alarm:3000', origin: 'http://alarm:3000' })).toBeUndefined();
    expect(run('PATCH', { host: 'alarm:3000', referer: 'http://alarm:3000/dashboard' })).toBeUndefined();
  });

  it('rejects a cross-origin unsafe request with 403', () => {
    expect(run('POST', { host: 'alarm:3000', origin: 'https://evil.example' })?.status).toBe(403);
    expect(run('DELETE', { host: 'alarm:3000', origin: 'http://alarm:3001' })?.status).toBe(403);
    expect(run('PUT', { host: 'alarm:3000', origin: 'not a url' })?.status).toBe(403);
  });

  it('lets non-browser and bearer-token requests through', () => {
    expect(run('POST', { host: 'alarm:3000' })).toBeUndefined();
    expect(run('POST', { host: 'alarm:3000', origin: 'https://evil.example', authorization: 'Bearer x' })).toBeUndefined();
  });

  describe('behind Home Assistant ingress', () => {
    // The browser's Origin is Home Assistant's address; Host is the app's own on the internal network.
    const headers = {
      host: '172.30.33.5:8099',
      origin: 'https://ha.example.org:8123',
      'x-forwarded-host': 'ha.example.org:8123',
    };

    it('accepts an Origin that matches X-Forwarded-Host on a connection from the Supervisor', () => {
      expect(run('POST', headers, { ingress: true })).toBeUndefined();
      expect(run('POST', { ...headers, origin: undefined as never, referer: 'https://ha.example.org:8123/x' }, { ingress: true })).toBeUndefined();
    });

    it('still rejects an Origin that matches neither Host nor X-Forwarded-Host', () => {
      expect(run('POST', { ...headers, origin: 'https://evil.example' }, { ingress: true })?.status).toBe(403);
      expect(run('POST', { ...headers, origin: 'not a url' }, { ingress: true })?.status).toBe(403);
    });

    it('ignores X-Forwarded-Host on the API listener, where anyone could send it', () => {
      expect(run('POST', headers)?.status).toBe(403);
    });

    it('does not let a missing X-Forwarded-Host match an unparseable Origin', () => {
      expect(run('POST', { host: 'alarm:3000', origin: 'not a url' }, { ingress: true })?.status).toBe(403);
    });
  });
});
