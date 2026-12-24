import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { OidcJwks, OidcProvider, OidcTokenSet } from './oidc-provider.port';

/**
 * A MOCK Entra harness shared by the OIDC unit + e2e specs. It mints a real RSA keypair, exports the public key as
 * a JWKS, and signs RS256 ID tokens — so tests verify the ACTUAL signature/claims path (§2 boundary tests) WITHOUT
 * ever touching live Entra (the W3 scope: mocked only). This is the fake behind the OIDC_PROVIDER seam.
 */
export interface FakeEntraOptions {
  clientId: string;
  issuerTemplate?: string; // default the Entra v2.0 public issuer template
}

export interface MintIdTokenInput {
  tid: string;
  oid: string;
  nonce: string;
  email?: string;
  /** The sign-in name claim, when a test needs it to differ from `email`. */
  preferredUsername?: string;
  amr?: string[];
  name?: string;
  clientIdOverride?: string; // for the bad-audience negative test
  issuerOverride?: string; // for the bad-issuer negative test
  expOverride?: number; // for the expired-token negative test (epoch seconds)
  algOverride?: string; // for the alg:none / HS256 confusion negative test
  kidOverride?: string; // for the wrong-kid negative test
  signWithWrongKey?: boolean; // for the bad-signature negative test
}

export class FakeEntra implements OidcProvider {
  private readonly kid = 'test-kid-1';
  private readonly clientId: string;
  private readonly issuerTemplate: string;
  private readonly privateKey: KeyObject;
  private readonly wrongPrivateKey: KeyObject;
  readonly jwks: OidcJwks;

  /** code → the id/access token pair the exchange returns; a code is CONSUMED on first use (single-use, replay test). */
  private readonly codes = new Map<string, OidcTokenSet>();
  private readonly usedCodes = new Set<string>();
  exchangeFails = false; // toggle to simulate a provider outage

  constructor(opts: FakeEntraOptions) {
    this.clientId = opts.clientId;
    this.issuerTemplate = opts.issuerTemplate ?? 'https://login.microsoftonline.com/{tenantid}/v2.0';
    const kp = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = kp.privateKey;
    const wrong = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.wrongPrivateKey = wrong.privateKey;
    const jwk = kp.publicKey.export({ format: 'jwk' }) as OidcJwks['keys'][number];
    jwk.kid = this.kid;
    jwk.alg = 'RS256';
    jwk.use = 'sig';
    this.jwks = { keys: [jwk] };
  }

  private b64url(obj: unknown): string {
    return Buffer.from(JSON.stringify(obj)).toString('base64url');
  }

  /** Mint a signed ID token. Overrides drive the negative tests (bad aud/iss/exp/alg/kid/signature). */
  mintIdToken(input: MintIdTokenInput): string {
    const alg = input.algOverride ?? 'RS256';
    const header = { alg, typ: 'JWT', kid: input.kidOverride ?? this.kid };
    const iss = input.issuerOverride ?? this.issuerTemplate.replace('{tenantid}', input.tid);
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = {
      iss,
      aud: input.clientIdOverride ?? this.clientId,
      tid: input.tid,
      oid: input.oid,
      sub: input.oid,
      nonce: input.nonce,
      email: input.email,
      ...(input.preferredUsername ? { preferred_username: input.preferredUsername } : {}),
      amr: input.amr,
      name: input.name,
      iat: nowSec,
      nbf: nowSec,
      exp: input.expOverride ?? nowSec + 3600,
    };
    const signingInput = `${this.b64url(header)}.${this.b64url(payload)}`;
    if (alg === 'none') return `${signingInput}.`; // alg:none — no signature
    const key = input.signWithWrongKey ? this.wrongPrivateKey : this.privateKey;
    const sig = cryptoSign('RSA-SHA256', Buffer.from(signingInput), key).toString('base64url');
    return `${signingInput}.${sig}`;
  }

  /** Register a code so a later exchange returns this token set (mirrors Entra minting a code at /authorize). */
  primeCode(code: string, tokens: OidcTokenSet): void {
    this.codes.set(code, tokens);
  }

  // ── OidcProvider ──────────────────────────────────────────────────────────────────────────────────────────
  async exchangeCode(input: { code: string }): Promise<OidcTokenSet> {
    if (this.exchangeFails) throw new Error('simulated network failure');
    if (this.usedCodes.has(input.code)) {
      // Single-use: a replayed code is rejected (Entra behaviour) — the provider raises a typed refusal.
      const { OidcError } = await import('./oidc-provider.port');
      throw new OidcError('oidc-code-invalid', 'authorization code already redeemed');
    }
    const tokens = this.codes.get(input.code);
    if (!tokens) {
      const { OidcError } = await import('./oidc-provider.port');
      throw new OidcError('oidc-code-invalid', 'unknown or expired authorization code');
    }
    this.usedCodes.add(input.code);
    return tokens;
  }

  async getJwks(): Promise<OidcJwks> {
    return this.jwks;
  }
}
