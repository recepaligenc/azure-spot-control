import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { JWK } from 'jose';

export const GCP_ASSERTION_TTL_SECONDS = 120;
const kid = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const publicKey = z.object({ kty: z.literal('EC'), crv: z.literal('P-256'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/), y: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const key = z.union([
  z.object({ kid, privateKeyPem: z.string().max(8192) }).strict(),
  z.object({ kid, publicJwk: publicKey }).strict(),
]);
const schema = z.object({ v: z.literal(1), defaultKid: kid, legacyKid: kid.optional(), keys: z.array(key).min(1).max(8) }).strict();
export class GcpSigningConfigurationError extends Error {
  constructor() { super('Google Cloud workload signing configuration is invalid'); }
}
export interface GcpSigningKey {
  kid: string; thumbprint: string; privateKey: KeyObject | null; publicJwk: JWK;
}
export interface GcpSigningKeyringSnapshot {
  source: 'legacy' | 'keyring'; issuer: string; defaultKid: string; legacyKid: string | null;
  keys: ReadonlyMap<string, GcpSigningKey>; publicJwks: { keys: JWK[] }; publicDigest: string;
}
function thumbprint(jwk: { crv?: string; kty?: string; x?: string; y?: string }): string {
  return createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
}
function readPrivate(pem: string): KeyObject {
  if (!pem.trim().startsWith('-----BEGIN PRIVATE KEY-----')) throw new GcpSigningConfigurationError();
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new GcpSigningConfigurationError();
  return key;
}

/** Pure, bounded config parse shared by readiness, mint, artifacts and operator metadata checks.
 * Capture strings once: an async signing operation must never reread a different kid/key from process.env.
 * Invalid canonical config never falls back to legacy secrets. Errors never contain input material.
 */
export function parseGcpSigningKeyring(env: NodeJS.ProcessEnv = process.env): GcpSigningKeyringSnapshot | null {
  const raw = env.GCP_WIF_SIGNING_KEYRING_JSON, issuer = env.GCP_WIF_ISSUER;
  const legacyPem = env.GCP_WIF_SIGNING_KEY_PEM, legacyId = env.GCP_WIF_KEY_ID;
  if (![raw, issuer, legacyPem, legacyId].some(v => v !== undefined && v !== '')) return null;
  try {
    const uri = new URL(issuer!);
    if (uri.protocol !== 'https:' || uri.username || uri.password || uri.search || uri.hash || issuer!.endsWith('/') || issuer !== issuer!.trim()) throw new Error();
    if (raw !== undefined && (raw.length === 0 || Buffer.byteLength(raw) > 65536)) throw new Error();
    const source = raw === undefined ? 'legacy' : 'keyring';
    const parsed = schema.parse(raw === undefined
      ? { v: 1, defaultKid: legacyId, legacyKid: legacyId, keys: [{ kid: legacyId, privateKeyPem: legacyPem }] }
      : JSON.parse(raw));
    const keys = new Map<string, GcpSigningKey>(), materials = new Set<string>();
    for (const entry of parsed.keys) {
      const privateKey = 'privateKeyPem' in entry ? readPrivate(entry.privateKeyPem) : null;
      const pub = privateKey ? createPublicKey(privateKey) : createPublicKey({ key: (entry as { publicJwk: z.infer<typeof publicKey> }).publicJwk, format: 'jwk' });
      const jwk = pub.export({ format: 'jwk' });
      if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error();
      if ('publicJwk' in entry && (jwk.x !== entry.publicJwk.x || jwk.y !== entry.publicJwk.y)) throw new Error();
      const fingerprint = thumbprint(jwk);
      if (keys.has(entry.kid) || materials.has(fingerprint)) throw new Error();
      materials.add(fingerprint);
      keys.set(entry.kid, { kid: entry.kid, thumbprint: fingerprint, privateKey,
        publicJwk: Object.freeze({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: entry.kid, alg: 'ES256', use: 'sig' }) });
    }
    if (!keys.get(parsed.defaultKid)?.privateKey || (parsed.legacyKid && !keys.get(parsed.legacyKid)?.privateKey)) throw new Error();
    if (source === 'keyring' && (legacyPem || legacyId)) {
      // Keeping legacy variables during rollout is allowed only when they describe that exact legacy key.
      if (!legacyPem || !legacyId || legacyId !== parsed.legacyKid ||
        thumbprint(createPublicKey(readPrivate(legacyPem)).export({ format: 'jwk' })) !== keys.get(legacyId)?.thumbprint) throw new Error();
    }
    if (env.GATEWAY_CONTEXT_PUBLIC_KEY) {
      let gatewayFingerprint: string | undefined;
      try { gatewayFingerprint = thumbprint(createPublicKey(env.GATEWAY_CONTEXT_PUBLIC_KEY).export({ format: 'jwk' })); } catch { /* unrelated config is validated by its owner */ }
      if (gatewayFingerprint && materials.has(gatewayFingerprint)) throw new Error();
    }
    const publicJwks = { keys: [...keys.values()].sort((a, b) => a.kid < b.kid ? -1 : a.kid > b.kid ? 1 : 0).map(k => k.publicJwk) };
    const publicDigest = createHash('sha256').update(JSON.stringify({ issuer, ...publicJwks })).digest('hex');
    return { source, issuer: issuer!, defaultKid: parsed.defaultKid, legacyKid: parsed.legacyKid ?? null, keys, publicJwks, publicDigest };
  } catch { throw new GcpSigningConfigurationError(); }
}

/** Safe to serialize; intentionally contains no private key objects/PEM or raw parse errors. */
export function gcpSigningConfigurationMetadata(env: NodeJS.ProcessEnv = process.env) {
  const empty = { configured: false, valid: false, source: null as 'legacy' | 'keyring' | null, issuer: null as string | null,
    defaultKid: null as string | null, legacyKid: null as string | null, publicDigest: null as string | null,
    keys: [] as Array<{ kid: string; thumbprint: string; canSign: boolean }> };
  try {
    const config = parseGcpSigningKeyring(env);
    if (!config) return empty;
    return { configured: true, valid: true, source: config.source, issuer: config.issuer, defaultKid: config.defaultKid,
      legacyKid: config.legacyKid, publicDigest: config.publicDigest,
      keys: [...config.keys.values()].map(k => ({ kid: k.kid, thumbprint: k.thumbprint, canSign: !!k.privateKey })) };
  } catch { return { ...empty, configured: true }; }
}
