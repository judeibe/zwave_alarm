import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { isIngressRequest, normalizeAddress } from './ingress.js';

/** Home Assistant's internal network (Core, the Supervisor and other apps). Never a real client. */
const INTERNAL_NETWORK = new BlockList();
INTERNAL_NETWORK.addSubnet('172.30.32.0', 23, 'ipv4');

type RequestLike = Pick<IncomingMessage, 'socket' | 'headers'>;

function forwardedFor(req: RequestLike): string[] {
  const header = req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header.join(',') : header;
  return (value ?? '').split(',').map((entry) => normalizeAddress(entry.trim()) ?? '');
}

/**
 * The address a request really came from, for rate limits and logs.
 *
 * On the API listener that is the socket's own address, and nothing the client sends changes it: `X-Forwarded-For`
 * is ignored there, so another app on the internal network cannot pick its own identity.
 *
 * On the ingress listener every connection comes from the Supervisor, so the socket says nothing about the person.
 * The address is then the right-most `X-Forwarded-For` entry that is a valid address outside Home Assistant's
 * internal network (the Supervisor and Core append themselves; the first outside entry is the browser as Home
 * Assistant saw it). If there is none the socket address is used, which puts everyone on one budget, never
 * one that is more lenient.
 */
export function clientIp(req: RequestLike): string {
  const peer = normalizeAddress(req.socket?.remoteAddress) ?? 'unknown';
  if (!isIngressRequest(req)) {
    return peer;
  }
  const hops = forwardedFor(req);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i];
    const family = isIP(hop);
    if (family !== 0 && !INTERNAL_NETWORK.check(hop, family === 6 ? 'ipv6' : 'ipv4')) {
      return hop;
    }
  }
  return peer;
}
