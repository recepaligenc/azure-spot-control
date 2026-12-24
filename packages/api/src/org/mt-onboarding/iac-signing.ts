/**
 * IaC artifact signing + verification with key rotation (design §4.4 / §5 A11 supply-chain). PURE crypto over
 * LOCAL artifacts (no cloud) — ✅ SAFE to build here; applying the signed bundle is the customer's GATE-D.
 *
 * The threat (A11): a tampered / stale template, or one signed by a rotated/revoked key, is applied — granting a
 * poisoned role. Defenses: every bundle carries (a) a content DIGEST (sha-256 of the bytes), (b) an HMAC SIGNATURE
 * keyed by a `kid`, and the verifier requires BOTH the digest and the signature to match a NON-revoked key. The
 * customer verifies signature+digest before apply; the dry-run/download serves ONLY the current, non-superseded
 * version (the service enforces version currency — this module enforces signature/digest/key-validity).
 *
 * Key rotation policy (design §4.4): overlapping `kid`s — a new key is added active while old keys can still VERIFY
 * during an overlap window, then are REVOKED. A bundle signed by a revoked `kid` fails verification (A11).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** A signing key in the ring. `state` gates verification: only `active`/`verify-only` keys verify; `revoked` fails. */
export interface SigningKey {
  kid: string;
  secret: string; // the HMAC secret (local artifact-signing key — NOT a cloud credential)
  state: 'active' | 'verify-only' | 'revoked';
}

/** The signature envelope attached to a published `iac_artifacts` bundle. */
export interface ArtifactSignature {
  kid: string;
  digest: string; // sha-256 hex of the artifact bytes
  signature: string; // hex HMAC-sha256 over `${digest}` keyed by the kid's secret
}

export type VerifyOutcome =
  | { ok: true }
  | { ok: false; reason: 'unknown-kid' | 'revoked-kid' | 'digest-mismatch' | 'bad-signature' };

/** sha-256 hex digest of the artifact bytes (the content-integrity anchor). */
export function digestOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * A keyring that signs with the (single) ACTIVE key and verifies against any non-revoked key (overlap window).
 * Pure + local; the secrets are artifact-signing HMAC keys, never returned by any API and never logged (§5.3).
 */
export class IacKeyring {
  private readonly byKid: Map<string, SigningKey>;
  constructor(keys: SigningKey[]) {
    this.byKid = new Map(keys.map((k) => [k.kid, k]));
  }

  /** Sign content with the current ACTIVE key. Throws if no active key (a misconfiguration, never silent). */
  sign(content: string): ArtifactSignature {
    const active = [...this.byKid.values()].find((k) => k.state === 'active');
    if (!active) throw new Error('no active IaC signing key in the ring');
    const digest = digestOf(content);
    const signature = createHmac('sha256', active.secret).update(digest).digest('hex');
    return { kid: active.kid, digest, signature };
  }

  /**
   * Verify a bundle: the kid must be KNOWN + NON-revoked, the digest must match the content, and the HMAC must
   * verify (constant-time). A revoked kid → `revoked-kid` (A11); a tampered body → `digest-mismatch`.
   */
  verify(content: string, sig: ArtifactSignature): VerifyOutcome {
    const key = this.byKid.get(sig.kid);
    if (!key) return { ok: false, reason: 'unknown-kid' };
    if (key.state === 'revoked') return { ok: false, reason: 'revoked-kid' };
    const expectedDigest = digestOf(content);
    if (expectedDigest !== sig.digest) return { ok: false, reason: 'digest-mismatch' };
    const expectedSig = createHmac('sha256', key.secret).update(sig.digest).digest('hex');
    if (!constantTimeEqualHex(expectedSig, sig.signature)) return { ok: false, reason: 'bad-signature' };
    return { ok: true };
  }
}

/** Constant-time hex string compare (length-checked first to avoid a throw on mismatched-length buffers). */
function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}
