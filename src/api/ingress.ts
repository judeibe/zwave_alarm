import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';

/**
 * Home Assistant ingress. The Supervisor proxies every ingress request to the app from this one address on the
 * internal network, and sets (after stripping whatever the browser sent) the headers it adds. Those headers are
 * therefore only worth believing on connections that came from it, which is what the ingress listener enforces.
 */
export const INGRESS_PEER = '172.30.32.2';

const INGRESS_SOCKET = Symbol('zwave-alarm.ingress');

type IngressSocket = Socket & { [INGRESS_SOCKET]?: true };

/** `::ffff:172.30.32.2` (an IPv4 peer seen on a dual-stack socket) -> `172.30.32.2`. */
export function normalizeAddress(address: string | undefined): string | undefined {
  return address?.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

export function isIngressPeer(address: string | undefined, allowedPeers: readonly string[] = [INGRESS_PEER]): boolean {
  const normalized = normalizeAddress(address);
  return normalized !== undefined && allowedPeers.includes(normalized);
}

/**
 * Locks `server` to the ingress peer: any other connection is closed before a byte of HTTP is read, and an
 * accepted one is marked so the request handlers can tell ingress traffic from direct traffic
 * (`isIngressRequest`). `allowedPeers` is a parameter so tests can use the loopback address.
 */
/** Marks `socket` as an accepted ingress connection (what `guardIngressServer` does; exported for tests). */
export function markIngressSocket(socket: Socket): void {
  (socket as IngressSocket)[INGRESS_SOCKET] = true;
}

export function guardIngressServer(server: Server, allowedPeers: readonly string[] = [INGRESS_PEER]): void {
  server.on('connection', (socket: IngressSocket) => {
    if (!isIngressPeer(socket.remoteAddress, allowedPeers)) {
      socket.destroy();
      return;
    }
    markIngressSocket(socket);
  });
}

/** True when the request arrived on a socket accepted by `guardIngressServer`. Never true on the API listener. */
export function isIngressRequest(req: Pick<IncomingMessage, 'socket'>): boolean {
  return (req.socket as IngressSocket | undefined)?.[INGRESS_SOCKET] === true;
}
