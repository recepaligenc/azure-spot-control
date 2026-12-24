import { Injectable } from '@nestjs/common';
import { isTenantRef } from './express-consent';
import { isPersonalAccountTenant } from './express-signin';

/**
 * Turn a directory REFERENCE the customer can actually read — `contoso.onmicrosoft.com` — into the GUID Microsoft
 * will hand back later.
 *
 * WHY THIS EXISTS. `start` accepts a GUID *or a verified domain*, deliberately, because a domain is the one
 * directory reference a customer can supply without being told to hunt a GUID out of a portal (the owner's
 * standing rule). But Microsoft always returns the **GUID** in the consent callback, and `verifyConsentCallback`
 * compares what it was told to expect against what came back, LITERALLY. So a customer who supplied a domain
 * completed the whole approval and was then refused with `tenant-mismatch` — a reviewer reproduced exactly that.
 * The one input that made the flow usable without a GUID was the one input that could not finish it.
 *
 * The fix is to resolve the reference at the START, so what we pin is what Microsoft will say.
 *
 * NOTHING HERE IS PRIVILEGED. A tenant's OpenID configuration is public by design — it is how any client discovers
 * where to send a user — needs no credential, costs nothing, and reveals nothing that a sign-in page would not.
 * The GUID is read from the `issuer`, which Microsoft documents as `https://login.microsoftonline.com/{tenantId}/v2.0`.
 *
 * IT FAILS CLOSED. If Microsoft cannot be reached, or answers something we cannot read, the reference is NOT
 * accepted with a shrug — resolution returns null and the caller refuses the start. Pinning a directory we could
 * not confirm would turn the tenant check into decoration, and that check is what stops a customer approving us in
 * the wrong directory.
 */
@Injectable()
export class TenantResolver {
  /**
   * A domain→GUID mapping is NOT permanent, and my first comment here said it was.
   *
   * A directory's GUID never changes — but the MAPPING does: a verified CUSTOM domain can be removed from one
   * tenant and verified in another, and caching that association forever would keep sending a customer's approval
   * to the directory that used to own their domain (review, 2026-08-30). An hour is long enough to spare the
   * repeated round trip within one onboarding and short enough that a moved domain corrects itself.
   */
  private static readonly TTL_MS = 60 * 60 * 1000;
  private static readonly MAX_CACHE_ENTRIES = 1000;
  private static readonly MAX_DOCUMENT_BYTES = 64 * 1024;
  private readonly cache = new Map<string, { guid: string; atMs: number }>();

  /**
   * @returns the tenant GUID, or `null` when the reference could not be resolved — never a guess.
   * @param fetchImpl injected only by tests; production always uses the global fetch.
   *
   * NOTE ON WORDS: `isTenantRef` checks the SHAPE of a domain, nothing more — it cannot know whether Microsoft has
   * ever heard of it. Calling that a "verified domain" reads as a claim we never made; the verification is this
   * lookup, and a domain that does not resolve is refused here rather than trusted there.
   */
  async toTenantId(ref: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
    const key = ref.trim().toLowerCase();
    if (!key || !isTenantRef(key) || isPersonalAccountTenant(key)) return null;
    // A GUID is already the answer. Resolving it would be a network round trip to be told what we were given.
    if (GUID.test(key)) return key;

    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.atMs < TenantResolver.TTL_MS) return hit.guid;
    if (hit) this.cache.delete(key);

    let body: unknown;
    try {
      const res = await fetchImpl(
        // The reference is a validated path segment (`isTenantRef`), the host is fixed, and the path is ours —
        // so nothing the customer supplied decides WHERE this goes (§5.1).
        `https://login.microsoftonline.com/${key}/v2.0/.well-known/openid-configuration`,
        { signal: AbortSignal.timeout(8000), redirect: 'error' }, // the fixed Microsoft host remains the only target
      );
      if (!res.ok || res.redirected || !res.body) return null;
      // Public metadata is small. Bound bytes as they arrive, including chunked responses without Content-Length.
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > TenantResolver.MAX_DOCUMENT_BYTES) { await reader.cancel(); return null; }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null; // unreachable, timed out, unparseable — all the same answer: we do not know
    }

    const issuer = (body as { issuer?: unknown })?.issuer;
    if (typeof issuer !== 'string') return null;
    /**
     * The GUID is EXTRACTED from the issuer rather than assumed to be the whole of it: the value is a URL, and a
     * substring that merely looks like a GUID somewhere in an unexpected response is not an answer. The shape is
     * anchored to Microsoft's documented issuer, so a different document cannot be read as a tenant.
     */
    const m = /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/v2\.0\/?$/i.exec(issuer.trim());
    if (!m || !GUID.test(m[1])) return null;
    const guid = m[1].toLowerCase();
    if (isPersonalAccountTenant(guid)) return null;
    while (this.cache.size >= TenantResolver.MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { guid, atMs: Date.now() });
    return guid;
  }
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
