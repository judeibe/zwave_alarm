import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket, type WebSocketServer } from 'ws';

let ws: typeof import('../../src/api/ws.js');

beforeAll(async () => {
  process.env.SERIAL_PORT = '/dev/ttyACM0';
  process.env.DB_PATH = ':memory:';
  process.env.HTTP_PORT = '3000';
  process.env.ZWAVE_SERVER_PORT = '3001';
  process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789';
  ws = await import('../../src/api/ws.js');
});

describe('one WebSocket server behind several HTTP listeners (API and ingress)', () => {
  const servers: Server[] = [];
  let wss: WebSocketServer | undefined;
  const clients: WebSocket[] = [];

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.terminate());
    wss?.close();
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function listener(): Promise<number> {
    const server = createServer();
    ws.routeUpgrades(server, wss!);
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return (server.address() as AddressInfo).port;
  }

  /** Resolves with the first message, or with the HTTP status that refused the upgrade. */
  function open(port: number, path: string): Promise<{ first: string } | { status: number }> {
    const client = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    clients.push(client);
    return new Promise((resolve) => {
      client.on('message', (data) => resolve({ first: data.toString() }));
      client.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode ?? 0 }));
      client.on('error', () => undefined);
    });
  }

  it('sends the same snapshot to a client of either listener', async () => {
    wss = ws.createWebSocketServer({ noServer: true, path: '/api/v1/stream' }, () => ({ type: 'snapshot', n: 1 }));
    const apiPort = await listener();
    const ingressPort = await listener();

    expect(await open(apiPort, '/api/v1/stream')).toEqual({ first: '{"type":"snapshot","n":1}' });
    expect(await open(ingressPort, '/api/v1/stream')).toEqual({ first: '{"type":"snapshot","n":1}' });
    expect(wss.clients.size).toBe(2);
  });

  it('refuses other paths and failed authentication on either listener', async () => {
    wss = ws.createWebSocketServer(
      { noServer: true, path: '/api/v1/stream', verifyClient: (info, done) => done(info.req.headers.authorization === undefined, 401, 'Unauthorized') },
      () => ({ type: 'snapshot' }),
    );
    const port = await listener();

    expect(await open(port, '/somewhere/else')).toEqual({ status: 400 });
    expect(await open(port, '/api/v1/stream')).toEqual({ first: '{"type":"snapshot"}' });
    // The default client sends no Authorization header, which this verifier lets in; a refusal needs one.
    const refused = new WebSocket(`ws://127.0.0.1:${port}/api/v1/stream`, { headers: { authorization: 'Bearer x' } });
    clients.push(refused);
    const status = await new Promise<number>((resolve) => {
      refused.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      refused.on('error', () => undefined);
    });
    expect(status).toBe(401);
  });
});
