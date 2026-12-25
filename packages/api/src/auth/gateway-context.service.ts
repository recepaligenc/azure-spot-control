import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { importSPKI, jwtVerify, type KeyLike } from 'jose';
import type { InternalContextClaimsV1 } from '@idlezero/contracts';
// VALUE imports from contracts use the relative path (repo convention — see packages/api/Dockerfile note).
import {
  INTERNAL_CONTEXT_AUD,
  INTERNAL_CONTEXT_HEADER,
  INTERNAL_CONTEXT_ISS,
  INTERNAL_CONTEXT_TTL_S,
} from '../../../contracts/src/gateway-context';
import type { Request } from 'express';

/**
 * Verifier for the gateway's signed InternalContextV1 (design/ARCH-GATEWAY-KEYCLOAK.md §3.3) — the api side of
 * the gateway↔api trust contract. FAIL CLOSED everywhere:
 *  - no configured public key → gateway mode DISABLED and any presented context header is REFUSED (401), never
 *    silently ignored (a spoofed header must not degrade to session auth);
 *  - signature / iss / aud / exp / method / path / body-hash mismatch → 401;
 *  - a REPLAYED jti on a mutating request within the token TTL window → 401 (in-memory cache is enough: the
 *    tokens are per-request and live ≤60s; a multi-replica api would move this to a shared store).
 * The verified claims are attached as `req.gatewayContext`; guards downstream treat them as the authenticated
 * principal (SessionAuthGuard) and the org authority hint the api RE-CHECKS (OrgContextGuard, §2.2).
 */
export interface GatewayBoundRequest extends Request {
  gatewayContext?: InternalContextClaimsV1 & { exp?: number };
  rawBody?: Buffer;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

@Injectable()
export class GatewayContextService {
  private readonly logger = new Logger(GatewayContextService.name);
  /** The key-LOADING promise (not a done-flag + value: a flag set before the async import completes let a
   *  concurrent cold-start request read a still-null key and 401 spuriously — codex round-2). All first
   *  requests await this same promise; an import failure resolves to null (refusal), never a cached rejection. */
  private keyPromise: Promise<KeyLike | null> | null = null;
  /** jti → expiry(ms) of recently seen MUTATING tokens (replay guard, swept lazily). */
  private readonly seenJti = new Map<string, number>();
  /**
   * Per-request verification memo. SessionAuthGuard is BOTH a global APP_GUARD and a route-level @UseGuards on
   * many controllers, so verify() runs twice for one request — the second run must reuse the first's result, not
   * trip the jti replay guard against the request's own token. The cache authority is this PRIVATE WeakMap keyed
   * by the request object (codex hardening: never trust the public req.gatewayContext property as the cache — a
   * future middleware assigning it must not be able to mint an authenticated principal). Caching the PROMISE also
   * makes concurrent same-request calls idempotent. A genuine cross-request replay presents a fresh request
   * object, misses this cache, and dies in the jti check.
   */
  private readonly verifiedByReq = new WeakMap<object, Promise<InternalContextClaimsV1 | null>>();

  /** Gateway mode is ON iff a verification key is configured (env PEM or file path). */
  private loadKey(): Promise<KeyLike | null> {
    this.keyPromise ??= (async () => {
      let pem = process.env.GATEWAY_CONTEXT_PUBLIC_KEY;
      const file = process.env.GATEWAY_CONTEXT_PUBLIC_KEY_FILE;
      if (!pem && file) {
        try {
          pem = readFileSync(file, 'utf8');
        } catch {
          pem = undefined; // missing file = mode disabled; a presented header will then be refused below
        }
      }
      if (!pem) return null;
      try {
        return await importSPKI(pem, 'ES256');
      } catch {
        // A malformed/wrong-type PEM must FAIL CLOSED as a refusal, not surface as an uncaught 500 with the
        // rejected promise cached forever (codex V2-B5). null → every presented header is refused below.
        this.logger.error('gateway context verification key is configured but NOT importable (ES256 SPKI) — all presented contexts will be refused');
        return null;
      }
    })();
    return this.keyPromise;
  }

  get enabled(): boolean {
    return Boolean(process.env.GATEWAY_CONTEXT_PUBLIC_KEY || process.env.GATEWAY_CONTEXT_PUBLIC_KEY_FILE);
  }

  /**
   * Verify the request's internal-context header. Returns null when NO header is present (caller falls back to
   * session auth — coexistence, §9.1-style). Throws 401 on ANY invalid/refused header.
   */
  async verify(req: GatewayBoundRequest): Promise<InternalContextClaimsV1 | null> {
    const cached = this.verifiedByReq.get(req);
    if (cached) return cached;
    const result = this.verifyOnce(req);
    this.verifiedByReq.set(req, result);
    return result;
  }

  private async verifyOnce(req: GatewayBoundRequest): Promise<InternalContextClaimsV1 | null> {
    const token = req.headers[INTERNAL_CONTEXT_HEADER];
    if (typeof token !== 'string' || token.length === 0) return null;
    const key = await this.loadKey();
    if (!key) throw new UnauthorizedException('gateway context refused — no verification key configured');
    let payload: InternalContextClaimsV1 & { jti?: string; exp?: number };
    try {
      const result = await jwtVerify(token, key, {
        issuer: INTERNAL_CONTEXT_ISS,
        audience: INTERNAL_CONTEXT_AUD,
        maxTokenAge: `${INTERNAL_CONTEXT_TTL_S}s`,
      });
      payload = result.payload as unknown as typeof payload;
    } catch {
      throw new UnauthorizedException('gateway context invalid');
    }
    if (payload.v !== 1 || !payload.userId || !payload.orgId || !payload.role) {
      throw new UnauthorizedException('gateway context malformed');
    }
    // per-request binding (§3.3): a token minted for one call authorizes exactly that call
    const path = (req.originalUrl ?? req.url ?? '').split('?')[0];
    if (payload.m !== req.method.toUpperCase() || payload.p !== path) {
      throw new UnauthorizedException('gateway context bound to a different request');
    }
    if (MUTATING.has(req.method.toUpperCase())) {
      const raw = req.rawBody ?? Buffer.alloc(0);
      const bh = createHash('sha256').update(raw).digest('hex');
      if (payload.bh !== bh) throw new UnauthorizedException('gateway context body mismatch');
      // replay guard on mutations (jti is unique per minted token)
      const now = Date.now();
      for (const [jti, exp] of this.seenJti) if (exp < now) this.seenJti.delete(jti); // lazy sweep
      const jti = payload.jti ?? '';
      if (!jti || this.seenJti.has(jti)) throw new UnauthorizedException('gateway context replayed');
      this.seenJti.set(jti, (payload.exp ? payload.exp * 1000 : now) + 5_000);
    }
    req.gatewayContext = payload;
    return payload;
  }
}

/** The authenticated principal of a request under EITHER auth mode (gateway context or DB-backed session). */
export function requestUserId(req: GatewayBoundRequest): string | undefined {
  return req.gatewayContext?.userId ?? (req.session as { userId?: string } | undefined)?.userId;
}
