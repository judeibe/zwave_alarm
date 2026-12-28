import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

// client-ip.ts reaches the config loader (via the token module), which validates env vars when first imported.
let ingress: typeof import('../../src/api/ingress.js');
let clientIpModule: typeof import('../../src/api/client-ip.js');

beforeAll(async () => {
  process.env.SERIAL_PORT = '/dev/ttyACM0';
  process.env.DB_PATH = ':memory:';
  process.env.HTTP_PORT = '3000';
  process.env.ZWAVE_SERVER_PORT = '3001';
  process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789';
  ingress = await import('../../src/api/ingress.js');
  clientIpModule = await import('../../src/api/client-ip.js');
});

const servers: Server[] = [];

/** A server whose handler reports what the request looks like to the code under test. */
function whoAmI(options: { ingressPeers?: string[] } = {}): Server {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ingress: ingress.isIngressRequest(req), ip: clientIpModule.clientIp(req) }));
  });
  if (options.ingressPeers) {
    ingress.guardIngressServer(server, options.ingressPeers);
  }
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('isIngressPeer', () => {
  it('accepts only the Supervisor address, in IPv4 and IPv4-mapped IPv6 form', () => {
    expect(ingress.isIngressPeer('172.30.32.2')).toBe(true);
    expect(ingress.isIngressPeer('::ffff:172.30.32.2')).toBe(true);
    for (const other of ['172.30.32.1', '172.30.33.2', '127.0.0.1', '::1', '172.30.32.20', '', undefined]) {
      expect(ingress.isIngressPeer(other), String(other)).toBe(false);
    }
  });

  it('takes a different peer list for tests', () => {
    expect(ingress.isIngressPeer('127.0.0.1', ['127.0.0.1'])).toBe(true);
    expect(ingress.isIngressPeer('172.30.32.2', ['127.0.0.1'])).toBe(false);
  });
});

describe('guardIngressServer', () => {
  it('serves, and marks as ingress, a connection from an allowed peer', async () => {
    const res = await request(whoAmI({ ingressPeers: ['127.0.0.1', '::1'] })).get('/');

    expect(res.status).toBe(200);
    expect(res.body.ingress).toBe(true);
  });

  it('closes a connection from any other peer without answering', async () => {
    await expect(request(whoAmI({ ingressPeers: ['172.30.32.2'] })).get('/')).rejects.toThrow();
  });

  it('never marks requests on an unguarded server (the API listener) as ingress', async () => {
    const res = await request(whoAmI()).get('/').set('X-Forwarded-Host', 'homeassistant.local');

    expect(res.body.ingress).toBe(false);
  });
});

describe('clientIp', () => {
  const peers = ['127.0.0.1', '::1'];

  it('is the socket address on the API listener, whatever X-Forwarded-For says', async () => {
    const res = await request(whoAmI()).get('/').set('X-Forwarded-For', '203.0.113.7');

    expect(res.body.ip).toMatch(/^(127\.0\.0\.1|::1)$/);
  });

  it('is the right-most forwarded address outside the internal network on the ingress listener', async () => {
    const res = await request(whoAmI({ ingressPeers: peers })).get('/').set('X-Forwarded-For', '203.0.113.7');

    expect(res.body.ip).toBe('203.0.113.7');
  });

  it('skips Home Assistant\'s own hops and cannot be fooled by an entry the browser added itself', async () => {
    const res = await request(whoAmI({ ingressPeers: peers }))
      .get('/')
      .set('X-Forwarded-For', '1.2.3.4, 203.0.113.7, 172.30.32.1, 172.30.33.9');

    expect(res.body.ip).toBe('203.0.113.7');
  });

  it('understands IPv6 and IPv4-mapped entries', async () => {
    const v6 = await request(whoAmI({ ingressPeers: peers })).get('/').set('X-Forwarded-For', '2001:db8::1');
    const mapped = await request(whoAmI({ ingressPeers: peers })).get('/').set('X-Forwarded-For', '::ffff:198.51.100.4');

    expect(v6.body.ip).toBe('2001:db8::1');
    expect(mapped.body.ip).toBe('198.51.100.4');
  });

  it.each([
    ['no header', undefined],
    ['garbage', 'not-an-address'],
    ['only internal hops', '172.30.32.1, 172.30.33.4'],
  ])('falls back to the socket address with %s', async (_label, header) => {
    const req = request(whoAmI({ ingressPeers: peers })).get('/');
    const res = await (header === undefined ? req : req.set('X-Forwarded-For', header));

    expect(res.body.ip).toMatch(/^(127\.0\.0\.1|::1)$/);
  });
});
