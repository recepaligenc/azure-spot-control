/**
 * The reverse-proxy core — hand-rolled over node:http (no proxy dependency; the two shapes we need are small
 * and fully testable): a STREAMING pass-through (machine routes + Keycloak) and a BUFFERED forward (user
 * routes, where the body hash must be computed BEFORE headers are sent upstream, §3.3).
 *
 * Security invariants enforced here:
 *  - every inbound `x-idlezero-internal-*` header is STRIPPED (spoof defense — only the gateway sets the context),
 *    and so is the same prefix under the product's old name, so neither generation can be forged from outside;
 *  - the organisation header (new and old name) is the browser's INPUT to the gateway and never goes on to the api:
 *    the gateway's checked decision travels only inside the signed context;
 *  - hop-by-hop headers are never forwarded (RFC 9110 §7.6.1);
 *  - upstream failures map to one typed 503 envelope, never a hung socket or a leaked stack.
 */
import http from 'node:http';
import type { Request, Response } from 'express';

const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
]);

export const INTERNAL_HEADER_PREFIX = 'x-idlezero-internal';
/** The prefix before the rename. Nothing sets it any more; it is still removed from every inbound request. */
export const LEGACY_INTERNAL_HEADER_PREFIX = 'x-spot-internal'; // rename-keep
/** Which organisation the browser means: read and checked by the gateway (app.ts), never forwarded. */
export const ORG_HEADER = 'x-idlezero-org';
export const LEGACY_ORG_HEADER = 'x-spot-org'; // rename-keep

/** Copy request headers for forwarding: hop-by-hop dropped, internal headers stripped, host rewritten. */
export function forwardableHeaders(req: Request, targetHost: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n)) continue;
    if (n.startsWith(INTERNAL_HEADER_PREFIX) || n.startsWith(LEGACY_INTERNAL_HEADER_PREFIX)) continue; // spoof defense (§3.3) — includes the context header
    if (n === ORG_HEADER || n === LEGACY_ORG_HEADER) continue; // an input to the gateway, not a fact for the api
    if (n === 'host') continue;
    if (value === undefined) continue;
    out[n] = value;
  }
  out['host'] = targetHost;
  // X-Forwarded-* so Keycloak/api see the real edge origin (the edge sets the outermost values; append client ip)
  const prior = req.headers['x-forwarded-for'];
  out['x-forwarded-for'] = prior ? `${prior}, ${req.socket.remoteAddress ?? ''}` : (req.ip ?? '');
  out['x-forwarded-proto'] = (req.headers['x-forwarded-proto'] as string) ?? req.protocol;
  out['x-forwarded-host'] = (req.headers['x-forwarded-host'] as string) ?? (req.headers['host'] as string) ?? '';
  return out;
}

function copyResponse(upstream: http.IncomingMessage, res: Response): void {
  res.status(upstream.statusCode ?? 502);
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase()) || value === undefined) continue;
    res.setHeader(name, value);
  }
  upstream.pipe(res);
}

function fail503(res: Response, corrId: string | undefined): void {
  if (res.headersSent) return void res.end();
  res.status(503).json({ statusCode: 503, message: 'upstream unavailable — try again', code: 'upstream_unavailable', corrId });
}

export interface ProxyTarget {
  /** e.g. http://api:6100 (no trailing slash). */
  baseUrl: string;
}

/**
 * STREAMING pass-through: the inbound request body is piped verbatim (machine routes: HMAC over the RAW body
 * must survive, §3.4; Keycloak: form posts + assets). MUST be mounted BEFORE any body parser.
 */
export function streamProxy(req: Request, res: Response, target: ProxyTarget, opts?: { extraHeaders?: Record<string, string>; corrId?: string }): void {
  const url = new URL(target.baseUrl + req.originalUrl);
  const headers = { ...forwardableHeaders(req, url.host), ...(opts?.extraHeaders ?? {}) };
  const upstream = http.request(
    url,
    { method: req.method, headers },
    (up) => copyResponse(up, res),
  );
  upstream.on('error', () => fail503(res, opts?.corrId));
  req.pipe(upstream);
  // client aborted → tear down the upstream leg too (no orphaned sockets)
  res.on('close', () => upstream.destroy());
}

/**
 * BUFFERED forward for user-authenticated api routes: the (already size-limited) raw body was read so its hash
 * could be bound into the signed context; forward it with explicit content-length.
 */
export function forwardBuffered(
  req: Request,
  res: Response,
  target: ProxyTarget,
  body: Buffer,
  extraHeaders: Record<string, string>,
  corrId?: string,
): void {
  const url = new URL(target.baseUrl + req.originalUrl);
  const headers = { ...forwardableHeaders(req, url.host), ...extraHeaders };
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  headers['content-length'] = String(body.length);
  const upstream = http.request(url, { method: req.method, headers }, (up) => copyResponse(up, res));
  upstream.on('error', () => fail503(res, corrId));
  upstream.end(body);
  res.on('close', () => upstream.destroy());
}
