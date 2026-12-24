import { digestOf, IacKeyring, type SigningKey } from './iac-signing';

const RING = (over: Partial<Record<string, SigningKey['state']>> = {}): IacKeyring =>
  new IacKeyring([
    { kid: 'k1', secret: 'secret-one-xxxxxxxxxxxxxxxxxxxxx', state: over.k1 ?? 'active' },
    { kid: 'k0', secret: 'secret-zero-xxxxxxxxxxxxxxxxxxxx', state: over.k0 ?? 'verify-only' },
    { kid: 'kR', secret: 'secret-revoked-xxxxxxxxxxxxxxxx', state: over.kR ?? 'revoked' },
  ]);

const TEMPLATE = 'terraform { module "spot" { role = "least-priv" } }';

describe('IaC signing — supply-chain integrity (design §4.4 / §5 A11)', () => {
  it('signs with the ACTIVE key and verifies a clean bundle', () => {
    const ring = RING();
    const sig = ring.sign(TEMPLATE);
    expect(sig.kid).toBe('k1'); // the active key
    expect(sig.digest).toBe(digestOf(TEMPLATE));
    expect(ring.verify(TEMPLATE, sig)).toEqual({ ok: true });
  });

  it('A11 — a TAMPERED template (digest mismatch) is rejected, not served', () => {
    const ring = RING();
    const sig = ring.sign(TEMPLATE);
    expect(ring.verify(TEMPLATE + ' // injected', sig)).toEqual({ ok: false, reason: 'digest-mismatch' });
  });

  it('A11 — a bundle signed by a REVOKED kid is rejected', () => {
    // sign under k1, then revoke k1 → verification must fail revoked-kid
    const signed = RING().sign(TEMPLATE);
    const ringAfterRotation = RING({ k1: 'revoked' });
    expect(ringAfterRotation.verify(TEMPLATE, signed)).toEqual({ ok: false, reason: 'revoked-kid' });
  });

  it('A11 — an UNKNOWN kid is rejected', () => {
    const ring = RING();
    const sig = ring.sign(TEMPLATE);
    expect(ring.verify(TEMPLATE, { ...sig, kid: 'k-does-not-exist' })).toEqual({ ok: false, reason: 'unknown-kid' });
  });

  it('A11 — a forged signature (right digest, wrong HMAC) is rejected', () => {
    const ring = RING();
    const sig = ring.sign(TEMPLATE);
    const forged = { ...sig, signature: sig.signature.replace(/.$/, (c) => (c === '0' ? '1' : '0')) };
    expect(ring.verify(TEMPLATE, forged)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rotation overlap — a key in verify-only state still VERIFIES (old bundles during the overlap window)', () => {
    // sign while k0 is the active key, then move k0 → verify-only and k1 → active (rotation)
    const oldActive = new IacKeyring([{ kid: 'k0', secret: 'secret-zero-xxxxxxxxxxxxxxxxxxxx', state: 'active' }]);
    const sig = oldActive.sign(TEMPLATE);
    const afterRotation = RING({ k0: 'verify-only', k1: 'active' });
    expect(afterRotation.verify(TEMPLATE, sig)).toEqual({ ok: true });
  });

  it('throws (never silently) when there is no active signing key', () => {
    const noActive = new IacKeyring([{ kid: 'k0', secret: 's', state: 'verify-only' }]);
    expect(() => noActive.sign(TEMPLATE)).toThrow();
  });
});
