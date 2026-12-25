import { importSPKI, jwtVerify } from 'jose';
import { INTERNAL_CONTEXT_AUD, INTERNAL_CONTEXT_ISS } from '@idlezero/contracts';
import { ContextSigner, bodyHash } from './context-signer';

const CLAIMS = {
  userId: 'u1',
  idp: { iss: 'https://kc/realms/idlezero', sub: 'abc' },
  orgId: 'oaaa111',
  role: 'org-admin',
  subtreeIds: ['oaaa111', 'obbb222'],
  orgStatus: 'active' as const,
  authStrength: 'pwd+2fa' as const,
  corrId: 'corr-1',
  m: 'POST',
  p: '/api/mt/vms',
  bh: bodyHash(Buffer.from('{"a":1}')),
};

describe('ContextSigner (InternalContextV1, §3.3)', () => {
  it('mints a token the published public key verifies, with iss/aud/exp/jti pinned', async () => {
    const signer = await ContextSigner.create();
    const token = await signer.mint(CLAIMS);
    const key = await importSPKI(signer.publicKeyPem, 'ES256');
    const { payload, protectedHeader } = await jwtVerify(token, key, {
      issuer: INTERNAL_CONTEXT_ISS,
      audience: INTERNAL_CONTEXT_AUD,
    });
    expect(protectedHeader.alg).toBe('ES256');
    expect(protectedHeader.kid).toBe(signer.kid);
    expect(payload.v).toBe(1);
    expect(payload.userId).toBe('u1');
    expect(payload.orgId).toBe('oaaa111');
    expect(payload.role).toBe('org-admin');
    expect(payload.subtreeIds).toEqual(['oaaa111', 'obbb222']);
    expect(payload.m).toBe('POST');
    expect(payload.p).toBe('/api/mt/vms');
    expect(payload.bh).toBe(CLAIMS.bh);
    expect(typeof payload.jti).toBe('string');
    // per-request lifetime: ≤ 60s
    expect((payload.exp! - payload.iat!)).toBeLessThanOrEqual(60);
  });

  it('a DIFFERENT keypair refuses the token (no cross-deployment trust)', async () => {
    const signer = await ContextSigner.create();
    const other = await ContextSigner.create();
    const token = await signer.mint(CLAIMS);
    const wrongKey = await importSPKI(other.publicKeyPem, 'ES256');
    await expect(jwtVerify(token, wrongKey)).rejects.toBeTruthy();
  });

  it('bodyHash is a stable hex sha256', () => {
    expect(bodyHash(Buffer.from('x'))).toMatch(/^[0-9a-f]{64}$/);
    expect(bodyHash(Buffer.from('x'))).toBe(bodyHash(Buffer.from('x')));
    expect(bodyHash(Buffer.from('x'))).not.toBe(bodyHash(Buffer.from('y')));
  });
});
