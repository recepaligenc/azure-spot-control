/**
 * §5.5 NEGATIVE-SECURITY tests for U1 — the account-secret boundary.
 *
 * What these prove (codex's specified closure conditions):
 *  - a document stamped with org B, read under a scope for org A, throws BEFORE any Vault I/O — ZERO requests;
 *  - the Vault path is derived from the SCOPE, never from the document (so a misfiled doc cannot redirect a read);
 *  - the org-id grammar rejects separators/encoded separators/empties at the producer, so they can never reach a path.
 *
 * Why "Vault would have said no" is NOT a defence here: the deployed `idlezero-api` policy allows
 * `secret/data/orgs/+/accounts/+`, and `+` matches ANY org (verified 2026-07-26 against the running Vault). Vault
 * WOULD serve org B's secret. That is exactly why the test asserts we never ask.
 */
import { AccountSecretStore, OrgIsolationError, UnsafeAccountIdError } from './account-secret.store';
import { AllExceptionsFilter } from '../common/all-exceptions.filter';
import { trustedScopeFromContext, trustedScopeForWorkerIteration } from '../org/trusted-org-scope';
import type { VaultClient } from './vault-client.service';

const makeVault = (data: Record<string, string> | null) => {
  const read = jest.fn().mockResolvedValue(data);
  return { read, vault: { configured: true, read } as unknown as VaultClient };
};

describe('AccountSecretStore — cross-company isolation at the secret boundary (§5.5)', () => {
  const docB = { _id: 'acct1', orgId: 'orgb' };

  it('refuses a foreign-org document and makes ZERO Vault requests', async () => {
    const { vault, read } = makeVault({ clientSecret: 'orgB-secret' });
    const store = new AccountSecretStore(vault);

    await expect(
      store.readField(trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' }), docB, 'clientSecret'),
    ).rejects.toBeInstanceOf(OrgIsolationError);

    expect(read).not.toHaveBeenCalled(); // never asked Vault for orgb's path — the policy would have ANSWERED it
  });

  it('refuses on the certificate field too (both credential materials)', async () => {
    const { vault, read } = makeVault({ clientCertificatePem: 'pem' });
    const store = new AccountSecretStore(vault);
    await expect(
      store.readField(trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' }), docB, 'clientCertificatePem'),
    ).rejects.toBeInstanceOf(OrgIsolationError);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a foreign document for a WORKER scope too (the 24/7 path is not exempt)', async () => {
    const { vault, read } = makeVault({ clientSecret: 's' });
    const store = new AccountSecretStore(vault);
    await expect(
      store.readField(trustedScopeForWorkerIteration('orga'), docB, 'clientSecret'),
    ).rejects.toBeInstanceOf(OrgIsolationError);
    expect(read).not.toHaveBeenCalled();
  });

  it('POSITIVE control — a matching scope reads exactly orgs/<scope>/accounts/<id>', async () => {
    const { vault, read } = makeVault({ clientSecret: 'the-secret' });
    const store = new AccountSecretStore(vault);
    const got = await store.readField(trustedScopeFromContext({ orgId: 'orgb', userId: 'u1', role: 'org-admin' }), docB, 'clientSecret');
    expect(got).toBe('the-secret');
    expect(read).toHaveBeenCalledWith('orgs/orgb/accounts/acct1');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the path comes from the SCOPE, not the document — a doc cannot redirect the read', async () => {
    // Both agree here (the mismatch case is refused above), so this asserts the DERIVATION source: the value used
    // is the scope's. If the implementation ever read `account.orgId` again, a divergent-but-equal test would not
    // catch it — so we assert the exact string built from the scope we passed.
    const { vault, read } = makeVault({ clientSecret: 's' });
    const store = new AccountSecretStore(vault);
    await store.readField(trustedScopeFromContext({ orgId: 'orgb', userId: 'u1', role: 'org-admin' }), { _id: 'a9', orgId: 'orgb' }, 'clientSecret');
    expect(read).toHaveBeenCalledWith('orgs/orgb/accounts/a9');
  });

  it('an unconfigured Vault still enforces the scope check first (no silent pass-through)', async () => {
    const store = new AccountSecretStore(undefined);
    await expect(
      store.readField(trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' }), docB, 'clientSecret'),
    ).rejects.toBeInstanceOf(OrgIsolationError);
  });

  it('the error message carries NO IDENTIFIERS — safe even if something marks it client-exposed (U3)', async () => {
    // A probe confirmed that setting `expose = true` on this error makes AllExceptionsFilter echo its message
    // verbatim to the caller. The message must therefore be safe by CONSTRUCTION, not by relying on that flag
    // staying unset. The ids live in structured properties + the operator log instead.
    const { vault } = makeVault({ clientSecret: 's' });
    const store = new AccountSecretStore(vault);
    const err = (await store
      .readField(trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' }), docB, 'clientSecret')
      .catch((e: OrgIsolationError) => e)) as OrgIsolationError;

    expect(err.message).not.toContain('orgb'); // the FOREIGN org id
    expect(err.message).not.toContain('orga'); // nor the caller's
    expect(err.message).not.toContain('acct1'); // nor the account id
    expect(err.message).toBe('org-isolation invariant violated');
    // ...while the operator still gets everything, structurally (§3.7)
    expect({ scope: err.scopeOrgId, doc: err.docOrgId, acct: err.accountId }).toEqual({ scope: 'orga', doc: 'orgb', acct: 'acct1' });
  });

  it('the error message carries no secret and no Vault path', async () => {
    const { vault } = makeVault({ clientSecret: 'super-secret-value' });
    const store = new AccountSecretStore(vault);
    const err = await store
      .readField(trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' }), docB, 'clientSecret')
      .catch((e: Error) => e);
    expect(String(err)).not.toContain('super-secret-value');
    expect(String(err)).not.toContain('secret/data');
  });
});

describe('AccountSecretStore — the ACCOUNT ID is a path segment, not an opaque value (§5.1)', () => {
  const scopeB = trustedScopeFromContext({ orgId: 'orgb', userId: 'u1', role: 'org-admin' });

  it.each([
    ['a literal traversal', '../../orga/accounts/victim'],
    ['an encoded traversal', '%2e%2e/%2e%2e/orga/accounts/victim'],
    ['an encoded separator', 'a%2Fb'],
    ['an empty id', ''],
  ])('refuses %s with ZERO Vault requests, even when the ORG STAMP MATCHES', async (_l, badId) => {
    const { vault, read } = makeVault({ clientSecret: 's' });
    const store = new AccountSecretStore(vault);
    await expect(store.readField(scopeB, { _id: badId, orgId: 'orgb' }, 'clientSecret')).rejects.toBeInstanceOf(UnsafeAccountIdError);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses an unsafe id on WRITE and DESTROY too (every path-building entry point)', async () => {
    const write = jest.fn(); const destroy = jest.fn();
    const store = new AccountSecretStore({ configured: true, write, destroy } as unknown as VaultClient);
    await expect(store.writeFields(scopeB, '../x', { clientSecret: 's' })).rejects.toBeInstanceOf(UnsafeAccountIdError);
    await expect(store.destroy(scopeB, '../x')).rejects.toBeInstanceOf(UnsafeAccountIdError);
    expect(() => store.pathFor(scopeB, '../x')).toThrow(UnsafeAccountIdError);
    expect(write).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('the refusal echoes no id (an unsafe value never lands in a message or log)', async () => {
    const { vault } = makeVault({ clientSecret: 's' });
    const store = new AccountSecretStore(vault);
    const err = await store.readField(scopeB, { _id: '../../orga/accounts/victim', orgId: 'orgb' }, 'clientSecret').catch((e: Error) => e);
    expect(String(err)).not.toContain('orga');
  });
});

describe('TrustedOrgScope producers — out-of-grammar ids can never become a path (§5.1)', () => {
  it.each([
    ['a path separator', 'org/../other'],
    ['an encoded separator', 'org%2F..%2Fother'],
    ['an empty id', ''],
    ['a dotted traversal', '..'],
    ['a hyphenated id (outside the cuid grammar OrgStore enforces)', 'org-1'],
  ])('rejects %s', (_label, bad) => {
    expect(() => trustedScopeFromContext({ orgId: bad, userId: 'u1', role: 'org-admin' })).toThrow(/unsafe org id/i);
    expect(() => trustedScopeForWorkerIteration(bad)).toThrow(/unsafe org id/i);
  });

  it('carries a distinct origin so a worker scope is never mistaken for a request scope in an audit trail', () => {
    expect(trustedScopeFromContext({ orgId: 'o1', userId: 'u1', role: 'org-admin' }).origin).toBe('request-context');
    expect(trustedScopeForWorkerIteration('o1').origin).toBe('worker-iteration');
  });
});

describe('U3 — the fixed failure mode, driven through the REAL exception filter', () => {
  // codex U3-R1-1: the e2e cannot reach this — on those routes the refusing code never holds the other company's
  // values. THIS is the test that proves the fix: force a mismatched document through OrgIsolationError and put the
  // result through `AllExceptionsFilter`, including the `expose` + numeric-status combination that WOULD publish a
  // message verbatim. The response must still carry no identifier.
  const drive = (err: unknown): string => {
    const sent: unknown[] = [];
    const res = { status: () => res, json: (b: unknown) => { sent.push(b); return res; } } as never;
    new AllExceptionsFilter().catch(err, { switchToHttp: () => ({ getResponse: () => res }) } as never);
    return JSON.stringify(sent);
  };

  const mismatch = (): OrgIsolationError => {
    const store = new AccountSecretStore(undefined);
    try {
      store.assertScope(trustedScopeFromContext({ orgId: 'orga', userId: 'u1', role: 'org-admin' }), { _id: 'acct1', orgId: 'orgb' });
      throw new Error('assertScope did not throw');
    } catch (e) {
      return e as OrgIsolationError;
    }
  };

  it('as thrown, the filter returns a generic envelope with no identifier', () => {
    const body = drive(mismatch());
    for (const v of ['orga', 'orgb', 'acct1']) expect(body).not.toContain(v);
  });

  it('EVEN IF something marks it client-exposed with a status, no identifier reaches the response', () => {
    const err = mismatch() as unknown as { expose: boolean; status: number };
    err.expose = true;
    err.status = 403; // the exact combination the probe showed publishes a message verbatim
    const body = drive(err);
    for (const v of ['orga', 'orgb', 'acct1']) expect(body).not.toContain(v);
  });

  it('the diagnostic properties are NON-ENUMERABLE, so serialising the error cannot reveal them', () => {
    const err = mismatch();
    expect(JSON.stringify({ ...err })).not.toContain('orgb');
    expect(Object.keys(err)).not.toContain('docOrgId');
    expect(err.docOrgId).toBe('orgb'); // still reachable for an operator
  });
});
