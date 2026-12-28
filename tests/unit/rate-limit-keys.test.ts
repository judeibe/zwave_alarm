import { createServer, type Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

/** Same digest as src/auth/token.ts's hashToken, which cannot be imported before the env vars are set. */
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

let ingress: typeof import('../../src/api/ingress.js');
let rateLimit: typeof import('../../src/auth/rate-limit.js');
let tokenModule: typeof import('../../src/auth/token.js');

beforeAll(async () => {
  process.env.SERIAL_PORT = '/dev/ttyACM0';
  process.env.DB_PATH = ':memory:';
  process.env.HTTP_PORT = '3000';
  process.env.ZWAVE_SERVER_PORT = '3001';
  process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789';
  ingress = await import('../../src/api/ingress.js');
  rateLimit = await import('../../src/auth/rate-limit.js');
  tokenModule = await import('../../src/auth/token.js');
  tokenModule.configureHaLinkAuth({
    findByTokenHash: (hash) => {
      const links: Record<string, string> = { [hashToken('token-a')]: 'link-a', [hashToken('token-b')]: 'link-b' };
      const id = links[hash];
      return id === undefined ? undefined : { id, userId: 'u', label: id };
    },
  });
});

const servers: Server[] = [];

/** A failing-login endpoint behind the real login limiter (2 failures a minute), on an API or an ingress listener. */
function loginServer(onIngress: boolean): Server {
  const app = express();
  app.post('/login', rateLimit.createLoginRateLimiter({ limit: 2 }), (_req: Request, res: Response) => {
    res.status(401).json({});
  });
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express only treats four-parameter handlers as error middleware.
  app.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.status ?? 500).json({});
  });
  const server = createServer(app);
  if (onIngress) {
    ingress.guardIngressServer(server, ['127.0.0.1', '::1']);
  }
  servers.push(server);
  return server;
}

async function failedLogins(server: Server, count: number, headers: Record<string, string>): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < count; i++) {
    statuses.push((await request(server).post('/login').set(headers)).status);
  }
  return statuses;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('rate limit budgets', () => {
  it('give each browser behind ingress its own budget, by the address Home Assistant forwarded', async () => {
    const server = loginServer(true);

    expect(await failedLogins(server, 3, { 'X-Forwarded-For': '203.0.113.7' })).toEqual([401, 401, 429]);
    expect(await failedLogins(server, 2, { 'X-Forwarded-For': '203.0.113.8' })).toEqual([401, 401]);
  });

  it('cannot be dodged on the API listener by sending a different X-Forwarded-For each time', async () => {
    const server = loginServer(false);

    const statuses = [
      (await request(server).post('/login').set('X-Forwarded-For', '203.0.113.1')).status,
      (await request(server).post('/login').set('X-Forwarded-For', '203.0.113.2')).status,
      (await request(server).post('/login').set('X-Forwarded-For', '203.0.113.3')).status,
    ];

    expect(statuses).toEqual([401, 401, 429]);
  });

  it('count a Home Assistant link by its token, not by the shared address Home Assistant Core connects from', async () => {
    const server = loginServer(false);

    expect(await failedLogins(server, 3, { Authorization: 'Bearer token-a' })).toEqual([401, 401, 429]);
    // Same address, other link and an anonymous caller: separate budgets.
    expect(await failedLogins(server, 2, { Authorization: 'Bearer token-b' })).toEqual([401, 401]);
    expect(await failedLogins(server, 2, {})).toEqual([401, 401]);
  });

  it('do not hand out a fresh budget per guessed token', async () => {
    const server = loginServer(false);

    const statuses = [] as number[];
    for (const guess of ['g1', 'g2', 'g3']) {
      statuses.push((await request(server).post('/login').set('Authorization', `Bearer ${guess}`)).status);
    }

    expect(statuses).toEqual([401, 401, 429]);
  });
});

describe('rateLimitKey', () => {
  it('names the link for a known token and the client address otherwise', () => {
    const socket = { remoteAddress: '172.30.32.1' } as never;

    expect(rateLimit.rateLimitKey({ socket, headers: { authorization: 'Bearer token-a' } })).toBe('ha-link:link-a');
    expect(rateLimit.rateLimitKey({ socket, headers: { authorization: 'Bearer nope' } })).toBe('ip:172.30.32.1');
    expect(rateLimit.rateLimitKey({ socket, headers: {} })).toBe('ip:172.30.32.1');
  });
});
