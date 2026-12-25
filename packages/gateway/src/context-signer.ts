/**
 * InternalContextV1 issuer (design §3.3): a PER-REQUEST ES256 JWS the api verifies and fails closed on.
 * Never a reusable bearer — bound to method+path (+ body hash on mutations) with a ≤60s lifetime and a jti.
 * Key material: PKCS8 PEM from config (Vault-seeded in compose); dev/test fall back to an EPHEMERAL keypair
 * (the api side then runs session-auth only, so an unset key can never silently weaken production — the api
 * refuses gateway mode without the matching public key).
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { SignJWT, importPKCS8, type KeyLike } from 'jose';
import type { InternalContextClaimsV1 } from '@idlezero/contracts';
// VALUE imports from contracts go via the relative path (repo convention — tsc compiles contracts into dist;
// a package-name value import would require() TS sources at runtime).
import { INTERNAL_CONTEXT_AUD, INTERNAL_CONTEXT_ISS, INTERNAL_CONTEXT_TTL_S } from '../../contracts/src/gateway-context';

export type MintInput = Omit<InternalContextClaimsV1, 'v'>;

export class ContextSigner {
  private constructor(
    private readonly key: KeyLike,
    /** SPKI PEM of the verification key — published to the api via env (kid = its SHA-256 prefix). */
    readonly publicKeyPem: string,
    readonly kid: string,
  ) {}

  /** Load the configured PKCS8 PEM, or mint an ephemeral dev keypair when none is configured. */
  static async create(privateKeyPem?: string): Promise<ContextSigner> {
    let pkcs8 = privateKeyPem;
    let spki: string;
    if (pkcs8) {
      // derive the public half from the private PEM
      const { createPrivateKey, createPublicKey } = await import('node:crypto');
      spki = createPublicKey(createPrivateKey(pkcs8)).export({ type: 'spki', format: 'pem' }).toString();
    } else {
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      pkcs8 = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      spki = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    }
    const key = await importPKCS8(pkcs8, 'ES256');
    const kid = createHash('sha256').update(spki).digest('hex').slice(0, 16);
    return new ContextSigner(key, spki, kid);
  }

  /** Sign one request's context. `iat/nbf/exp/jti/iss/aud` are stamped here — callers pass only the claims. */
  async mint(input: MintInput): Promise<string> {
    const claims: InternalContextClaimsV1 = { v: 1, ...input };
    return new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: this.kid, typ: 'idlezero-internal-context+jwt' })
      .setIssuer(INTERNAL_CONTEXT_ISS)
      .setAudience(INTERNAL_CONTEXT_AUD)
      .setIssuedAt()
      .setNotBefore('0s')
      .setExpirationTime(`${INTERNAL_CONTEXT_TTL_S}s`)
      .setJti(randomUUID())
      .sign(this.key);
  }
}

/** Hex SHA-256 of a raw request body (the `bh` claim on mutations). */
export function bodyHash(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}
