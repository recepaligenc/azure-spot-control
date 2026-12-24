/**
 * §5.5 NEGATIVE-SECURITY tests for U1, at the FACTORY entry points — the ones every consumer actually calls.
 * The store's own negatives live in `secrets/account-secret.store.spec.ts`; these prove the public surface refuses
 * too, so a caller cannot reach a foreign secret through `credentialFor` / `toAccountRef`.
 *
 * Plus an ARCHITECTURE test: no production code may build an account Vault path outside the one seam.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MtAzureCredentialFactory } from './mt-azure-credential.factory';
import { CryptoService } from '../../crypto/crypto.service';
import { OrgIsolationError } from '../../secrets/account-secret.store';
import { trustedScopeFromContext } from '../trusted-org-scope';
import type { VaultClient } from '../../secrets/vault-client.service';
import type { AccountDoc } from '../repos/accounts.repo';

const makeFactory = (read: jest.Mock) => {
  const vault = { configured: true, read } as unknown as VaultClient;
  return new MtAzureCredentialFactory(new CryptoService(), undefined, vault);
};

/** A document belonging to org B. */
const docOfOrgB = (over: Partial<AccountDoc> = {}): AccountDoc =>
  ({
    _id: 'acct1',
    orgId: 'orgb',
    name: 'acct',
    subscriptionId: 'sub-1',
    azureTenantId: 'tenant-1',
    source: 'sp-secret',
    spClientId: 'client-1',
    ...over,
  }) as AccountDoc;

describe('MtAzureCredentialFactory — a foreign-org document is refused at the public surface (§5.5)', () => {
  const scopeA = trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' });

  it.each(['sp-secret', 'sp-cert'] as const)('toAccountRef refuses a %s doc from another org, with ZERO Vault reads', async (source) => {
    const read = jest.fn().mockResolvedValue({ clientSecret: 's', clientCertificatePem: 'pem' });
    await expect(makeFactory(read).toAccountRef(scopeA, docOfOrgB({ source }))).rejects.toBeInstanceOf(OrgIsolationError);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['sp-secret', 'sp-cert'] as const)('credentialFor refuses a %s doc from another org, with ZERO Vault reads', async (source) => {
    const read = jest.fn().mockResolvedValue({ clientSecret: 's', clientCertificatePem: 'pem' });
    await expect(makeFactory(read).credentialFor(scopeA, docOfOrgB({ source }))).rejects.toBeInstanceOf(OrgIsolationError);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a foreign WIF doc too — secretless is still a cross-company act', async () => {
    const read = jest.fn();
    await expect(makeFactory(read).credentialFor(scopeA, docOfOrgB({ source: 'wif' }))).rejects.toBeInstanceOf(OrgIsolationError);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a foreign WIF doc through toAccountRef as well (both entry points, not just credentialFor)', async () => {
    const read = jest.fn();
    await expect(makeFactory(read).toAccountRef(scopeA, docOfOrgB({ source: 'wif' }))).rejects.toBeInstanceOf(OrgIsolationError);
    expect(read).not.toHaveBeenCalled();
  });

  it('POSITIVE control — the same document under ITS OWN org resolves, reading the scope-derived path', async () => {
    const read = jest.fn().mockResolvedValue({ clientSecret: 'orgB-secret' });
    const ref = await makeFactory(read).toAccountRef(trustedScopeFromContext({ orgId: 'orgb', userId: 'u1', role: 'org-admin' }), docOfOrgB());
    expect(ref.spSecret).toBe('orgB-secret');
    expect(read).toHaveBeenCalledWith('orgs/orgb/accounts/acct1');
  });
});

describe('ARCHITECTURE — the account Vault path is built in exactly ONE place', () => {
  const SRC = join(__dirname, '..', '..');
  const ALLOWED = ['secrets/vault-client.service.ts', 'secrets/account-secret.store.ts'];

  /** Strip comments: a doc-comment that DESCRIBES the path (e.g. org-scoped-repo's tripwire note) is not a
   *  construction site. Matching prose would make the gate cry wolf and get it deleted. */
  const code = (f: string): string =>
    readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((e) => {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) return walk(p);
      return p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
    });

  it('no production file outside the seam constructs an orgs/<org>/accounts/<id> path', () => {
    const offenders = walk(SRC).filter((f) => {
      const rel = f.slice(SRC.length + 1).replace(/\\/g, '/');
      if (ALLOWED.includes(rel)) return false;
      return /['"`]orgs\/\$\{|['"`]orgs\/[^'"`]*\/accounts\//.test(code(f));
    });
    expect(offenders).toEqual([]);
  });

  it('no production file outside the seam calls accountSecretPath', () => {
    const offenders = walk(SRC).filter((f) => {
      const rel = f.slice(SRC.length + 1).replace(/\\/g, '/');
      if (ALLOWED.includes(rel)) return false;
      return /\baccountSecretPath\s*\(/.test(code(f));
    });
    expect(offenders).toEqual([]);
  });

  it('no production file outside trusted-org-scope.ts asserts INTO the TrustedOrgScope brand', () => {
    const offenders = walk(SRC).filter((f) => {
      const rel = f.slice(SRC.length + 1).replace(/\\/g, '/');
      if (rel === 'org/trusted-org-scope.ts') return false;
      return /as\s+(unknown\s+as\s+)?TrustedOrgScope\b/.test(code(f));
    });
    expect(offenders).toEqual([]);
  });
});
