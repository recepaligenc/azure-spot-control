import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';

/**
 * ES256 context-key convergence (design/VAULT-SENSITIVE-KEYS-PLAN.md §5 — Wave V2).
 * The PRIVATE key is the single source of truth; the public half + kid are ALWAYS derived from it, so a
 * stale/missing/mismatched public path is repaired on every run and can never win. An existing VALID stored
 * private key is never replaced; an INVALID one fails LOUDLY (`context-key-invalid`) — a stored secret is
 * never silently regenerated. "Valid" is pinned to what the gateway signer accepts: EC P-256 in PKCS8.
 */

/** EC P-256 PKCS8 private key — the exact class `importPKCS8(…, 'ES256')` accepts at gateway boot. */
export function isValidP256Pkcs8(pem: string): boolean {
  if (!/^-----BEGIN PRIVATE KEY-----/.test(pem?.trim?.() ?? '')) return false; // PKCS8 header, not SEC1/RSA-specific
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ec') return false;
    return key.asymmetricKeyDetails?.namedCurve === 'prime256v1'; // P-256
  } catch {
    return false;
  }
}

export function derivePublicPem(privatePem: string): string {
  return createPublicKey(createPrivateKey(privatePem)).export({ type: 'spki', format: 'pem' }).toString();
}

/** MUST match the gateway signer (context-signer.ts): sha256 over the SPKI PEM, first 16 lowercase hex. */
export function computeKid(publicPem: string): string {
  return createHash('sha256').update(publicPem).digest('hex').slice(0, 16);
}

export function generateContextKey(): { privatePem: string; publicPem: string; kid: string } {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privatePem, publicPem, kid: computeKid(publicPem) };
}

export interface ContextKeyIo {
  /** KV-v2 read of `secret/<path>` → inner data, or undefined when absent. */
  readKv: (path: string) => Promise<Record<string, string> | undefined>;
  /** KV-v2 put (whole-doc) of `secret/<path>`. */
  writeKv: (path: string, data: Record<string, string>) => Promise<void>;
  /** The legacy gateway-keys volume's private PEM, when present (adoption source). */
  readLegacyPrivate: () => string | undefined;
}

export type ConvergeResult = { action: 'noop' | 'repaired' | 'adopted' | 'generated'; kid: string };

const PRIVATE_PATH = 'idlezero-gateway-context';
const PUBLIC_PATH = 'idlezero-context-public';

export async function convergeContextKey(io: ContextKeyIo): Promise<ConvergeResult> {
  const stored = await io.readKv(PRIVATE_PATH);
  let privatePem: string;
  let action: ConvergeResult['action'];

  if (stored !== undefined) {
    // An EXISTING document is authoritative state — a missing or invalid private field is a malformed/partial
    // migration and must fail LOUDLY (never silently establish a NEW key over stored state — codex V2-B3).
    if (stored.privatePem === undefined || !isValidP256Pkcs8(stored.privatePem)) {
      throw new Error('context-key-invalid: secret/idlezero-gateway-context exists but privatePem is missing or not an EC P-256 PKCS8 key the signer can use — delete the entry to re-adopt/generate');
    }
    privatePem = stored.privatePem;
    action = 'repaired'; // may be downgraded to noop below when everything already coheres
  } else {
    const legacy = io.readLegacyPrivate();
    if (legacy !== undefined && isValidP256Pkcs8(legacy)) {
      privatePem = legacy;
      action = 'adopted';
    } else {
      privatePem = generateContextKey().privatePem;
      action = 'generated';
    }
  }

  const publicPem = derivePublicPem(privatePem);
  const kid = computeKid(publicPem);
  const wantPrivate = { privatePem, publicPem, kid };
  const wantPublic = { publicPem, kid };

  const publicDoc = await io.readKv(PUBLIC_PATH);
  const privateCoherent = stored?.privatePem === privatePem && stored?.publicPem === publicPem && stored?.kid === kid;
  const publicCoherent = publicDoc?.publicPem === publicPem && publicDoc?.kid === kid;

  if (privateCoherent && publicCoherent) return { action: 'noop', kid };
  if (!privateCoherent) await io.writeKv(PRIVATE_PATH, wantPrivate);
  if (!publicCoherent) await io.writeKv(PUBLIC_PATH, wantPublic);
  return { action, kid };
}
