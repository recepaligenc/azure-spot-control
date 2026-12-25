import { createHash, generateKeyPairSync } from 'node:crypto';
import { computeKid, convergeContextKey, derivePublicPem, generateContextKey, isValidP256Pkcs8 } from './context-key';

const freshPair = () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    priv: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
};

describe('context-key convergence (plan §5 — Wave V2)', () => {
  it('validates ONLY EC P-256 PKCS8 private keys (what importPKCS8(ES256) accepts)', () => {
    const { priv } = freshPair();
    expect(isValidP256Pkcs8(priv)).toBe(true);
    expect(isValidP256Pkcs8('not a pem')).toBe(false);
    const wrongCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(isValidP256Pkcs8(wrongCurve)).toBe(false); // P-384 must be rejected
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(isValidP256Pkcs8(rsa)).toBe(false);
  });

  it('kid matches the gateway signer algorithm: sha256(SPKI PEM) hex, first 16 chars', () => {
    const { priv, pub } = freshPair();
    expect(computeKid(derivePublicPem(priv))).toBe(createHash('sha256').update(pub).digest('hex').slice(0, 16));
  });

  it('generateContextKey emits a coherent valid triple', () => {
    const k = generateContextKey();
    expect(isValidP256Pkcs8(k.privatePem)).toBe(true);
    expect(derivePublicPem(k.privatePem)).toBe(k.publicPem);
    expect(computeKid(k.publicPem)).toBe(k.kid);
  });

  describe('convergeContextKey (injected IO — pure orchestration)', () => {
    const io = (over: Partial<Parameters<typeof convergeContextKey>[0]> = {}) => {
      const writes: Record<string, Record<string, string>> = {};
      return {
        writes,
        deps: {
          readKv: jest.fn(async () => undefined as Record<string, string> | undefined),
          writeKv: jest.fn(async (path: string, data: Record<string, string>) => {
            writes[path] = data;
          }),
          readLegacyPrivate: jest.fn(() => undefined as string | undefined),
          ...over,
        },
      };
    };

    it('fresh install: generates a key and writes BOTH paths coherently', async () => {
      const { deps, writes } = io();
      const res = await convergeContextKey(deps);
      expect(res.action).toBe('generated');
      const ctx = writes['idlezero-gateway-context'];
      const pub = writes['idlezero-context-public'];
      expect(isValidP256Pkcs8(ctx.privatePem)).toBe(true);
      expect(pub.publicPem).toBe(ctx.publicPem);
      expect(pub.kid).toBe(ctx.kid);
      expect(computeKid(pub.publicPem)).toBe(pub.kid);
    });

    it('ADOPTS a valid legacy volume key even when its public file is missing/mismatched (public is derived)', async () => {
      const { priv } = freshPair();
      const { deps, writes } = io({ readLegacyPrivate: jest.fn(() => priv) });
      const res = await convergeContextKey(deps);
      expect(res.action).toBe('adopted');
      expect(writes['idlezero-gateway-context'].privatePem).toBe(priv);
      expect(writes['idlezero-context-public'].publicPem).toBe(derivePublicPem(priv));
    });

    it('existing VALID stored private key is authoritative — never replaced; stale public path repaired', async () => {
      const { priv } = freshPair();
      const stored: Record<string, Record<string, string> | undefined> = {
        'idlezero-gateway-context': { privatePem: priv, publicPem: 'stale', kid: 'stale' },
        'idlezero-context-public': undefined,
      };
      const { deps, writes } = io({ readKv: jest.fn(async (p: string) => stored[p]) });
      const res = await convergeContextKey(deps);
      expect(res.action).toBe('repaired');
      expect(writes['idlezero-gateway-context'].privatePem).toBe(priv); // same key, repaired derivations
      expect(writes['idlezero-gateway-context'].publicPem).toBe(derivePublicPem(priv));
      expect(writes['idlezero-context-public'].kid).toBe(computeKid(derivePublicPem(priv)));
    });

    it('coherent stored state → no writes at all (idempotent no-op)', async () => {
      const { priv } = freshPair();
      const pub = derivePublicPem(priv);
      const kid = computeKid(pub);
      const stored: Record<string, Record<string, string>> = {
        'idlezero-gateway-context': { privatePem: priv, publicPem: pub, kid },
        'idlezero-context-public': { publicPem: pub, kid },
      };
      const { deps } = io({ readKv: jest.fn(async (p: string) => stored[p]) });
      const res = await convergeContextKey(deps);
      expect(res.action).toBe('noop');
      expect(deps.writeKv).not.toHaveBeenCalled();
    });

    it('INVALID stored private key → throws context-key-invalid (a stored secret is never silently replaced)', async () => {
      const stored: Record<string, Record<string, string>> = {
        'idlezero-gateway-context': { privatePem: 'garbage', publicPem: 'x', kid: 'y' },
      };
      const { deps } = io({ readKv: jest.fn(async (p: string) => stored[p]) });
      await expect(convergeContextKey(deps)).rejects.toThrow(/context-key-invalid/);
      expect(deps.writeKv).not.toHaveBeenCalled();
    });

    it('EXISTING document with privatePem MISSING → throws too (partial/malformed state never re-keys — V2-B3)', async () => {
      const stored: Record<string, Record<string, string>> = {
        'idlezero-gateway-context': { publicPem: 'orphan', kid: 'orphan' },
      };
      const { deps } = io({ readKv: jest.fn(async (p: string) => stored[p]) });
      await expect(convergeContextKey(deps)).rejects.toThrow(/context-key-invalid/);
      expect(deps.writeKv).not.toHaveBeenCalled();
    });
  });
});
