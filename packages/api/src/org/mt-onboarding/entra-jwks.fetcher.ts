import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { OidcJwks } from '../../auth/oidc/oidc-provider.port';

/**
 * Fetches Microsoft's PUBLIC signing keys, so an identity token can actually be verified.
 *
 * WHY THIS EXISTS SEPARATELY FROM `EntraOidcProvider`. That provider's `getJwks()` is a deliberate stub — it throws
 * `live Entra JWKS fetch is not wired (W3-live / GATE-D)` — because the USER-SSO login path it belongs to is gated
 * behind a wider piece of work. Express reused it and inherited the stub, so every sign-in came back
 * "could not be verified" with nothing in the log to say why (2026-08-09). Rather than un-gate someone else's
 * feature, express gets its own fetcher for the one thing it needs.
 *
 * NOTHING HERE IS PRIVILEGED. A JWKS document is public by design: it is how anyone verifies a Microsoft token, it
 * needs no credential, costs nothing, and reveals nothing. That is why wiring it does not touch the gate that keeps
 * live Entra *authentication* deferred.
 *
 * CACHED, AND BOUNDED. Verifying every callback with a fresh network round trip would make sign-in as slow and as
 * fragile as Microsoft's edge on its worst day. The cache is a single document with a TTL — not a map that grows
 * per tenant, which for a multi-tenant product would grow with the customer count.
 */
@Injectable()
export class EntraJwksFetcher {
  /** Microsoft rotates signing keys on the order of weeks; an hour is fresh enough and cheap. */
  private static readonly TTL_MS = 60 * 60 * 1000;

  /** ONE entry, never a per-tenant map: `common` publishes the keys for every directory. */
  private cached: { jwks: OidcJwks; fetchedAtMs: number } | null = null;

  async get(nowMs = Date.now()): Promise<OidcJwks> {
    if (this.cached && nowMs - this.cached.fetchedAtMs < EntraJwksFetcher.TTL_MS) return this.cached.jwks;

    let res: Response;
    try {
      res = await fetch('https://login.microsoftonline.com/common/discovery/v2.0/keys', {
        signal: AbortSignal.timeout(8000), // never hang a customer's browser on Microsoft's edge (§3.4)
      });
    } catch (err) {
      // A stale key set still verifies tokens signed before the rotation, so serving it beats failing the sign-in —
      // but only while it is genuinely stale, never as a permanent substitute for a reachable Microsoft.
      if (this.cached) return this.cached.jwks;
      throw new ServiceUnavailableException(`could not reach Microsoft to fetch signing keys: ${String((err as Error)?.message ?? err)}`);
    }

    if (!res.ok) {
      if (this.cached) return this.cached.jwks;
      throw new ServiceUnavailableException(`Microsoft returned ${res.status} for its signing keys`);
    }

    const body = (await res.json()) as OidcJwks;
    if (!body || !Array.isArray(body.keys) || body.keys.length === 0) {
      if (this.cached) return this.cached.jwks;
      // An empty key set is not "no keys" — it is an answer we cannot use, and treating it as one would make every
      // token unverifiable for an hour.
      throw new ServiceUnavailableException('Microsoft returned no usable signing keys');
    }

    this.cached = { jwks: body, fetchedAtMs: nowMs };
    return body;
  }
}
