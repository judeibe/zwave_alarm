import type { RequestHandler } from 'express';
import type { IncomingMessage } from 'node:http';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { ApiError } from '../api/app.js';
import { createLogger } from '../config/logger.js';
import { clientIp } from '../api/client-ip.js';
import { resolveHaLink } from './token.js';

const logger = createLogger('auth/rate-limit');

/**
 * What a rate limiter counts a request against. A request carrying the token of a Home Assistant link is counted
 * against that link: Home Assistant Core connects from one shared address, so by address one failing automation
 * would throttle every call it makes. Anything else (no token, an unknown one, a browser) is counted against its
 * client address, so guessing tokens does not buy a fresh budget per guess.
 */
export function rateLimitKey(req: Pick<IncomingMessage, 'socket' | 'headers'>): string {
  const link = resolveHaLink(req.headers.authorization);
  if (link !== undefined) {
    return `ha-link:${link.id}`;
  }
  return `ip:${ipKeyGenerator(clientIp(req))}`;
}

export interface LoginRateLimitOptions {
  /** Failed login attempts allowed per IP per window. Defaults to 5. */
  limit?: number;
  windowMs?: number;
  /** What the limiter protects, for the 429 message and the log. Defaults to login. */
  action?: 'login' | 'disarm';
}

const DEFAULT_LIMIT = 5;
const DEFAULT_WINDOW_MS = 60_000;

/**
 * Per-IP throttle for `POST /api/v1/auth/login`, independent of (and in
 * addition to) the per-account lockout policy (FR-016, src/auth/lockout-service.ts):
 * that policy can only attribute a failed attempt to a user it can identify,
 * and login identifies a user purely by the code that matched — so a wrong
 * code never reaches it. This limiter is what bounds code-guessing at login.
 *
 * Only failed attempts (status >= 400) count against the budget, so a
 * household member logging in normally is never throttled. Over the limit the
 * request is rejected with `429` in the contract's standard error format.
 * State is in-memory per process, which fits this single-instance service.
 *
 * The budget is per client address (`clientIp`, which understands the Home Assistant ingress proxy) or, for a
 * Home Assistant link's bearer token, per link (`rateLimitKey`). Express's `trust proxy` stays off on purpose:
 * it would let any caller choose its own address with `X-Forwarded-For`.
 */
/**
 * Per-IP ceiling on account creation, `POST /api/v1/users`: 30 requests a minute, successful or not. It is
 * generous for an administrator setting people up, and bounds the one unauthenticated path (the first-run
 * bootstrap) and anything that gets hold of an administrator session.
 */
export function createWriteRateLimiter(options: { limit?: number; windowMs?: number } = {}): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
    limit: options.limit ?? 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: rateLimitKey,
    handler: (req, _res, next) => {
      logger.warn('write rate limit exceeded', { ip: clientIp(req) });
      next(new ApiError(429, 'too_many_requests', 'Too many requests. Try again in a minute.'));
    },
  });
}

export function createLoginRateLimiter(options: LoginRateLimitOptions = {}): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
    limit: options.limit ?? DEFAULT_LIMIT,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: rateLimitKey,
    handler: (req, _res, next) => {
      const action = options.action ?? 'login';
      logger.warn(`${action} rate limit exceeded`, { ip: clientIp(req) });
      next(new ApiError(429, 'too_many_requests', `Too many ${action} attempts. Try again in a minute.`));
    },
  });
}
