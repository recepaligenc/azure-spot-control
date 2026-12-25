import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { CryptoService } from '../../crypto/crypto.service';
import { MtAccountsService } from './mt-accounts.service';
import { mergeProviderResult } from '../../../../contracts/src/express-provider-readiness';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

// The seam's identity.credentialFor returns an azure ProviderCredentialV1 whose tokenCredential.getToken is the LIVE
// auth probe recheck now performs. `getToken` (default) resolves a token → ok; override to reject → token-error.
function make(over: { getToken?: jest.Mock; credentialFor?: jest.Mock; withSeams?: boolean; vault?: unknown; listManagedBoxes?: jest.Mock; managedSliceMtd?: jest.Mock; listAllResourceGroups?: jest.Mock; providers?: { read: jest.Mock } } = {}) {
  const repo = {
    list: jest.fn().mockResolvedValue([]),
    get: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockImplementation((_ctx, data) => ({ _id: 'a1', orgId: 'oeng', createdAt: new Date(), spOrgNonce: 'n', ...data })),
    remove: jest.fn().mockResolvedValue(true),
    setHealth: jest.fn().mockImplementation((_ctx, _id, h) => ({ _id: 'a1', orgId: 'oeng', name: 'x', subscriptionId: 's', source: 'sp-secret', isDefault: false, createdAt: new Date(), secretExpiresAt: null, ...h })),
    // The real repository merges into what is STORED; this double merges into the row `get` returned, with the real rule.
    mergeProviderReadiness: jest.fn(),
    update: jest.fn().mockImplementation((_ctx, id, set) => ({ _id: id, orgId: 'oeng', name: 'x', subscriptionId: 's', source: 'sp-secret', isDefault: false, createdAt: new Date(), secretExpiresAt: null, ...set })),
    setAccessWatch: jest.fn().mockResolvedValue(true),
    claimAccessWatch: jest.fn().mockResolvedValue(null),
    releaseAccessWatch: jest.fn().mockResolvedValue(undefined),
    mergeCapabilityIntent: jest.fn().mockImplementation((_ctx, id, key, intent, defaults) => ({ _id: id, orgId: 'oeng', name: 'x', subscriptionId: 's', source: 'sp-secret', isDefault: false, createdAt: new Date(), secretExpiresAt: null, capabilityIntent: { ...defaults, [key]: intent } })),
  };
  const auditRepo = { append: jest.fn().mockResolvedValue(undefined), appendAccessWatchChange: jest.fn().mockResolvedValue(undefined) };
  const transactionSession = { transaction: 'access-watch-unit' };
  const mongo = { withTransaction: jest.fn(async (fn) => fn(transactionSession)) };
  process.env.SECRETS_KEY = randomBytes(32).toString('base64');
  const getToken = over.getToken ?? jest.fn().mockResolvedValue({ token: 'tok', expiresOnTimestamp: Date.now() + 3600_000 });
  const credentialFor = over.credentialFor ?? jest.fn().mockResolvedValue({ provider: 'azure', tokenCredential: { getToken }, expiresAt: null });
  const listManagedBoxes = over.listManagedBoxes ?? jest.fn().mockResolvedValue([]);
  const managedSliceMtd = over.managedSliceMtd ?? jest.fn().mockResolvedValue({ status: 'ok', actual: 1.23, currency: 'USD' });
  const inventory: Record<string, jest.Mock> = { listManagedBoxes };
  if (over.listAllResourceGroups) inventory.listAllResourceGroups = over.listAllResourceGroups;
  const seams = over.withSeams === false ? undefined : { forContext: jest.fn().mockReturnValue({ identity: { credentialFor }, inventory, cost: { managedSliceMtd } }) };
  // Vault UNCONFIGURED by default → create() takes the Mongo-encrypted (SECRETS_KEY) fallback these tests assert on.
  // A test that exercises the Vault write path passes its own `over.vault` (configured:true + a write/destroy spy).
  const vault = over.vault ?? { configured: false, write: jest.fn(), destroy: jest.fn().mockResolvedValue(undefined), read: jest.fn() };
  const connectionMetrics = { recordExpressInventory: jest.fn().mockResolvedValue(true) };
  const svc = new MtAccountsService(repo as never, auditRepo as never, new CryptoService(), vault as never, seams as never, undefined, mongo as never, connectionMetrics as never, over.providers as never, undefined, updatedInstallationGuard());
  repo.mergeProviderReadiness.mockImplementation(async (_c: unknown, id: string, _g: unknown, readings: Array<{ namespace: string }>) => {
    const row = await repo.get(_c, id) as { providerReadiness?: Record<string, never> } | null;
    const next: Record<string, unknown> = { ...(row?.providerReadiness ?? {}) };
    for (const r of readings) next[r.namespace] = mergeProviderResult(row?.providerReadiness?.[r.namespace], r as never);
    return next;
  });
  return { svc, repo, auditRepo, getToken, credentialFor, seams, vault, listManagedBoxes, managedSliceMtd, connectionMetrics, mongo, transactionSession };
}
const ctx = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'org-admin', subtreeIds: [orgId] });
// A stored AccountDoc as the repo would return it (org-stamped, secretless ref buildable from it).
const doc = (over: Record<string, unknown> = {}) => ({ _id: 'a1', orgId: 'oeng', name: 'box', subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', spClientId: '99999999-8888-7777-6666-555555555555', source: 'sp-secret', spOrgNonce: 'n', isDefault: false, createdAt: new Date(), secretExpiresAt: null, lastTokenOkAt: null, lastError: null, ...over });

describe('MtAccountsService (org-scoped, credentials never leak)', () => {
  it('create encrypts the secret + returns a SAFE projection (no ciphertext/clientId/nonce)', async () => {
    const { svc, repo } = make();
    const out = await svc.create(ctx('oeng'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2027-01-01T00:00:00.000Z' });
    // the repo stored ENCRYPTED, not plaintext
    const stored = repo.create.mock.calls[0][1];
    expect(stored.spSecretEnc).toBeDefined();
    expect(stored.spSecretEnc).not.toContain('sek');
    // the response carries NO secret material
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('sek');
    expect(serialized).not.toMatch(/spSecretEnc|spCertEnc|spOrgNonce|spClientId/);
    expect(out).toMatchObject({ id: 'a1', name: 'a', source: 'sp-secret' });
  });

  it('passes the CALLER ctx to the repo (org scoping)', async () => {
    const { svc, repo } = make();
    await svc.list(ctx('oeng'));
    expect(repo.list).toHaveBeenCalledWith(ctx('oeng'));
  });

  it('returns only the stored public tenant hint, normalized, without copying credential fields', async () => {
    const { svc, repo } = make();
    repo.list.mockResolvedValue([doc({ azureTenantId: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', spSecretEnc: 'ciphertext', spOrgNonce: 'nonce-value' })]);
    const [row] = await svc.list(ctx('oeng'));
    expect(row.azureTenantId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(JSON.stringify(row)).not.toMatch(/ciphertext|nonce-value|spSecretEnc|spOrgNonce/);
    expect(repo.list).toHaveBeenCalledWith(ctx('oeng'));
  });

  it.each([undefined, null, '', 'bad-tenant', 'person@example.com', '9188040D-6C67-4C5B-B112-36A304B66DAD'])('does not suggest invalid or consumer directory %s', async azureTenantId => {
    const { svc, repo } = make();
    repo.list.mockResolvedValue([doc({ azureTenantId })]);
    expect((await svc.list(ctx('oeng')))[0].azureTenantId).toBeNull();
  });

  describe('capability intent + status (CAPABILITY-MANAGEMENT §5.5/§6)', () => {
    it('capabilities() derives the status list PURELY from stored markers (no live call)', async () => {
      const { svc, repo, credentialFor } = make();
      repo.get.mockResolvedValue(doc({ lastRoleOkAt: new Date(), lastCostOkAt: new Date(), capabilityIntent: { 'cost-billed': true } }));
      const rows = await svc.capabilities(ctx('oeng'), 'a1');
      expect(rows.find((r) => r.key === 'observe')!.grantState).toBe('declared');
      expect(rows.find((r) => r.key === 'cost-billed')!.effective).toBe(true);
      // a WRITE bundle is never `granted` from a read probe (round-2 F3)
      expect(rows.find((r) => r.key === 'power')!.grantState).toBe('declared');
      expect(credentialFor).not.toHaveBeenCalled(); // NO Azure call — pure derivation
    });

    it('setCapabilityIntent rejects a non-toggleable/unknown key → 400, NO side effect (§5.5 bad input)', async () => {
      const { svc, repo, auditRepo } = make();
      repo.get.mockResolvedValue(doc());
      await expect(svc.setCapabilityIntent(ctx('oeng'), 'a1', 'observe', true)).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.setCapabilityIntent(ctx('oeng'), 'a1', 'events', true)).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.setCapabilityIntent(ctx('oeng'), 'a1', 'nonsense', true)).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.mergeCapabilityIntent).not.toHaveBeenCalled();
      expect(auditRepo.append).not.toHaveBeenCalled();
    });

    it('setCapabilityIntent / capabilities on an unknown or cross-org id → 404, no update (§5.5 cross-tenant)', async () => {
      const { svc, repo } = make(); // repo.get returns null by default (a cross-org id is not in this org's collection)
      await expect(svc.setCapabilityIntent(ctx('other'), 'a1', 'cost-billed', true)).rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.capabilities(ctx('other'), 'a1')).rejects.toBeInstanceOf(NotFoundException);
      expect(repo.mergeCapabilityIntent).not.toHaveBeenCalled();
    });

    it('a valid toggle ATOMICally merges the key (§7 defaults ← current ← key) + writes an audit row', async () => {
      const { svc, repo, auditRepo } = make();
      repo.get.mockResolvedValue(doc({ capabilityIntent: { power: true } }));
      await svc.setCapabilityIntent(ctx('oeng'), 'a1', 'cost-billed', false);
      // atomic per-key merge in the repo (never a read-merge-replace) — passes the key + the §7 backfill defaults
      expect(repo.mergeCapabilityIntent).toHaveBeenCalledWith(ctx('oeng'), 'a1', 'cost-billed', false, expect.objectContaining({ power: true, 'run-command': true }));
      expect(repo.update).not.toHaveBeenCalled();
      expect(auditRepo.append).toHaveBeenCalledWith(ctx('oeng'), expect.objectContaining({ action: 'capability-intent:set' }));
    });
  });

  it('REFUSES neither/both secret+cert (exactly one)', async () => {
    const { svc } = make();
    await expect(svc.create(ctx('o'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.create(ctx('o'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'x', clientCertificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('REFUSES an unusable cert PEM (no private key)', async () => {
    const { svc } = make();
    await expect(svc.create(ctx('o'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientCertificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' })).rejects.toThrow(/PRIVATE KEY/i);
  });

  // ── false-healthy guard (§5.1 — enforced at the trust boundary, not just the UI) ──────────────────────────────
  it('REFUSES a clientSecret with NO secretExpiresAt (a never-warning credential must not be storable)', async () => {
    const { svc } = make();
    await expect(svc.create(ctx('o'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'x' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('REFUSES a clientSecret whose secretExpiresAt is in the PAST or UNPARSEABLE (no dead/invalid expiry stored — codex round-2/3)', async () => {
    const { svc } = make();
    const base = { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'x' };
    // a past date → already-dead credential
    await expect(svc.create(ctx('o'), { ...base, secretExpiresAt: '2020-01-01T00:00:00.000Z' })).rejects.toBeInstanceOf(BadRequestException);
    // an UNPARSEABLE date (new Date('x').getTime() → NaN) must also be rejected at the service boundary, not slip through
    await expect(svc.create(ctx('o'), { ...base, secretExpiresAt: 'not-a-date' })).rejects.toBeInstanceOf(BadRequestException);
  });

  // ── rollback-orphan hardening: Vault write BEFORE the Mongo insert (codex R1-LOW-3, §3.2) ────────────────────────
  it('VAULT PATH writes the secret to Vault BEFORE the Mongo insert, keyed by the SAME pre-generated id', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const { svc, repo } = make({ vault: { configured: true, write, destroy: jest.fn(), read: jest.fn() } });
    await svc.create(ctx('oeng'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2027-01-01T00:00:00.000Z' });
    // Vault write happens BEFORE the doc insert → a crash between leaves an invisible-inert orphan, never a broken row.
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(repo.create.mock.invocationCallOrder[0]);
    // the Vault path id === the id the doc is inserted with (same account), and NOTHING at rest in Mongo in vault mode.
    expect(write.mock.calls[0][0]).toContain(repo.create.mock.calls[0][1]._id);
    expect(repo.create.mock.calls[0][1].spSecretEnc).toBeUndefined();
  });

  it('VAULT PATH: an insert FAILURE after the Vault write DESTROYS the orphan Vault secret (no dangling secret)', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const destroy = jest.fn().mockResolvedValue(undefined);
    const { svc, repo } = make({ vault: { configured: true, write, destroy, read: jest.fn() } });
    repo.create.mockRejectedValueOnce(new Error('mongo insert failed'));
    await expect(svc.create(ctx('oeng'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2027-01-01T00:00:00.000Z' }))
      .rejects.toThrow('mongo insert failed');
    // the just-written Vault secret is rolled back (same path) so it doesn't linger orphaned.
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy.mock.calls[0][0]).toBe(write.mock.calls[0][0]);
  });

  // API-F-001: a name the org already uses hits the tenant `accounts` unique `name_1` index — a 409, never a 500.
  const dupName = (name: string) => Object.assign(new Error(`E11000 duplicate key error collection: t.o_oeng_accounts index: name_1 dup key: { name: "${name}" }`), { code: 11000, keyPattern: { name: 1 }, keyValue: { name } });
  it('create with a name the org already uses → 409 naming it, no audit row', async () => {
    const { svc, repo, auditRepo } = make();
    repo.create.mockRejectedValueOnce(dupName('taken'));
    const err = await svc.create(ctx('oeng'), { name: 'taken', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toBe('an account named taken already exists');
    expect(auditRepo.append).not.toHaveBeenCalled();
  });
  it('a duplicate key on ANOTHER index is not a name conflict — it still surfaces unchanged', async () => {
    const { svc, repo } = make();
    const other = Object.assign(new Error('E11000 duplicate key error index: isDefault_1'), { code: 11000, keyPattern: { isDefault: 1 } });
    repo.create.mockRejectedValueOnce(other);
    await expect(svc.create(ctx('oeng'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' })).rejects.toBe(other);
  });

  it('REFUSES an UNPARSEABLE cert (valid PEM blocks but certNotAfter null → expiry unreadable)', async () => {
    const { svc } = make();
    // passes validateSpCertPem (CERTIFICATE + unencrypted PRIVATE KEY blocks) but the cert body is not parseable →
    // certNotAfter returns null → no embedded expiry → reject (else credential-health could never warn).
    const pem = '-----BEGIN CERTIFICATE-----\nnotarealcert\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----';
    await expect(svc.create(ctx('o'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientCertificatePem: pem })).rejects.toThrow(/parseable|expiry/i);
  });

  it('get/remove a missing id → 404 (a cross-org id is just not in the org collection)', async () => {
    const { svc, repo } = make();
    await expect(svc.get(ctx('oeng'), 'gone')).rejects.toBeInstanceOf(NotFoundException);
    repo.remove.mockResolvedValue(false);
    await expect(svc.remove(ctx('oeng'), 'gone')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create without SECRETS_KEY AND no Vault → ConflictException (no at-rest store)', async () => {
    delete process.env.SECRETS_KEY;
    // Both stores unavailable: Vault unconfigured + crypto unconfigured → nowhere to persist the secret.
    const svc = new MtAccountsService({ create: jest.fn() } as never, { append: jest.fn() } as never, new CryptoService(), { configured: false } as never, undefined, undefined, undefined, undefined, undefined, undefined, updatedInstallationGuard());
    await expect(svc.create(ctx('o'), { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'x' })).rejects.toBeInstanceOf(ConflictException);
  });

  // ── health surface twin (the legacy SafeAccount.health, restored on the mt model) ──────────────────────────
  describe('health surface (GET /mt/accounts twin)', () => {
    it('list/get project a derived `health` + last-probe markers', async () => {
      const { svc, repo } = make();
      repo.list.mockResolvedValue([doc({ lastTokenOkAt: new Date(), lastError: null })]);
      const [row] = await svc.list(ctx('oeng'));
      expect(row.health.status).toBe('ok');
      expect(row.lastTokenOkAt).not.toBeNull();
      expect(row.lastError).toBeNull();
    });

    it('an unchecked account (no probe yet) → health.status "unchecked"', async () => {
      const { svc, repo } = make();
      repo.list.mockResolvedValue([doc({ lastTokenOkAt: null, lastError: null })]);
      expect((await svc.list(ctx('oeng')))[0].health.status).toBe('unchecked');
    });

    it('an expired-secret account → health.status "secret-expired" (via get)', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValue(doc({ source: 'sp-secret', secretExpiresAt: new Date(Date.now() - 86_400_000) }));
      expect((await svc.get(ctx('oeng'), 'a1')).health.status).toBe('secret-expired');
    });
  });

  // ── access watch (owner decision D2 = SELF, 2026-09-19) ──────────────────────────────────────────────────────
  describe('watchAccess — a claimed quiet recheck that atomically reports a CHANGE', () => {
    const T = new Date('2026-09-19T08:00:00Z');
    const before = { accessWatch: { state: { 'write:power': 'ok' }, at: T, generation: null } };
    function watchHarness(initial: Record<string, unknown>, observed: Record<string, unknown>) {
      const h = make();
      const lease = { owner: 'claim-owner', expiresAt: new Date(Date.now() + 60_000),
        generation: initial.credentialGeneration ?? null, scopeRg: initial.scopeRg ?? null };
      h.repo.claimAccessWatch.mockResolvedValue(doc({ ...initial, accessWatchLease: lease }));
      h.repo.get.mockResolvedValueOnce(doc({ ...initial, accessWatchLease: lease }))
        .mockResolvedValueOnce(doc({ ...observed, accessWatchLease: lease }));
      return { ...h, lease };
    }

    it('records the first baseline silently in a transaction and releases only its own claim', async () => {
      const h = watchHarness({}, { lastTokenOkAt: T, lastRoleOkAt: T, writeCheckAt: { power: T } });
      expect(await h.svc.watchAccess(ctx('oeng'), 'a1')).toEqual({ changes: [], recorded: true });
      expect(h.auditRepo.append).not.toHaveBeenCalled();
      expect(h.auditRepo.appendAccessWatchChange).not.toHaveBeenCalled();
      expect(h.repo.setAccessWatch).toHaveBeenCalledWith(ctx('oeng'), 'a1', expect.objectContaining({
        generation: null, state: expect.objectContaining({ 'write:power': 'ok', 'sign-in': 'ok' }),
      }), { lease: h.lease, prior: undefined }, h.transactionSession);
      expect(h.repo.releaseAccessWatch).toHaveBeenCalledWith(ctx('oeng'), 'a1', h.lease.owner);
    });

    it('a revoked permission writes one dedicated fact in the SAME transaction as its baseline', async () => {
      const h = watchHarness(before, { ...before, name: 'acme-prod', lastTokenOkAt: T, writeCheckDenied: { power: T } });
      const r = await h.svc.watchAccess(ctx('oeng'), 'a1', T);
      expect(r.changes).toEqual([{ dimension: 'write:power', from: 'ok', to: 'refused' }]);
      expect(h.auditRepo.append).not.toHaveBeenCalled();
      expect(h.auditRepo.appendAccessWatchChange).toHaveBeenCalledTimes(1);
      expect(h.auditRepo.appendAccessWatchChange).toHaveBeenCalledWith(ctx('oeng'), {
        accountId: 'a1', owner: h.lease.owner, at: expect.any(Date),
        detail: 'acme-prod: Azure access changed — no longer permitted: starting and stopping machines',
      }, h.transactionSession);
      expect(h.repo.setHealth.mock.calls[0][3]).toMatchObject({ accessWatchLease: h.lease });
      expect(h.repo.setAccessWatch.mock.calls[0][2].at.getTime()).toBeGreaterThan(T.getTime());
      expect(h.auditRepo.appendAccessWatchChange.mock.calls[0][1].at).toEqual(h.repo.setAccessWatch.mock.calls[0][2].at);
    });

    it('an unchanged or unknown reading writes no fact', async () => {
      const h = watchHarness(before, before);
      expect((await h.svc.watchAccess(ctx('oeng'), 'a1')).changes).toEqual([]);
      expect(h.auditRepo.appendAccessWatchChange).not.toHaveBeenCalled();
    });

    it.each([
      [{ credentialGeneration: 2 }, { generation: 1 }],
      [{ scopeRg: 'rg-new' }, { scopeRg: 'rg-old' }],
    ])('a prior record from a different identity/scope is a fresh baseline', async (identity, priorIdentity) => {
      const initial = { ...identity, accessWatch: { state: { 'write:power': 'ok' }, at: T, generation: null, ...priorIdentity } };
      const h = watchHarness(initial, { ...initial, writeCheckDenied: { power: T } });
      expect((await h.svc.watchAccess(ctx('oeng'), 'a1')).changes).toEqual([]);
      expect(h.auditRepo.appendAccessWatchChange).not.toHaveBeenCalled();
    });

    it('editing scope/credential clears the baseline and claim', async () => {
      const h = make();
      h.repo.get.mockResolvedValue(doc({ scopeRg: 'rg-old', ...before }));
      await h.svc.update(ctx('oeng'), 'a1', { scopeRg: 'rg-new' });
      expect(h.repo.update.mock.calls.at(-1)?.[2]).toMatchObject({ accessWatch: null, accessWatchLease: null });
    });

    it('a competing or expired claim that fails the final CAS writes no audit fact', async () => {
      const h = watchHarness(before, { ...before, writeCheckDenied: { power: T } });
      h.repo.setAccessWatch.mockResolvedValueOnce(false);
      expect(await h.svc.watchAccess(ctx('oeng'), 'a1')).toEqual({ changes: [], recorded: false });
      expect(h.auditRepo.appendAccessWatchChange).not.toHaveBeenCalled();
    });

    it.each([{ credentialGeneration: 2 }, { scopeRg: 'rg-changed' }])('mid-probe identity/scope change is discarded', async (changed) => {
      const h = watchHarness(before, { ...before, ...changed, writeCheckDenied: { power: T } });
      expect(await h.svc.watchAccess(ctx('oeng'), 'a1')).toEqual({ changes: [], recorded: false });
      expect(h.repo.setAccessWatch).not.toHaveBeenCalled();
      expect(h.auditRepo.appendAccessWatchChange).not.toHaveBeenCalled();
    });

    it('a missed claim never probes, and the due cutoff is passed to Mongo', async () => {
      const h = make();
      expect(await h.svc.watchAccess(ctx('oeng'), 'a1', new Date(), T)).toEqual({ changes: [], recorded: false });
      expect(h.repo.claimAccessWatch).toHaveBeenCalledWith(ctx('oeng'), 'a1', T);
      expect(h.credentialFor).not.toHaveBeenCalled();
      expect(h.repo.releaseAccessWatch).not.toHaveBeenCalled();
    });

    it('an audit failure rejects the transaction and still releases the claim', async () => {
      const h = watchHarness(before, { ...before, writeCheckDenied: { power: T } });
      h.auditRepo.appendAccessWatchChange.mockRejectedValueOnce(new Error('audit write failed'));
      await expect(h.svc.watchAccess(ctx('oeng'), 'a1')).rejects.toThrow('audit write failed');
      expect(h.repo.releaseAccessWatch).toHaveBeenCalledWith(ctx('oeng'), 'a1', h.lease.owner);
      // Rollback is asserted against real Mongo in account-access-watch-concurrency.e2e-spec.
    });

    it('a person pressing Re-check is still audited every time', async () => {
      const h = make(); h.repo.get.mockResolvedValue(doc());
      await h.svc.recheck(ctx('oeng'), 'a1');
      expect(h.auditRepo.append.mock.calls.map((c) => c[1].action)).toEqual(['account-recheck:ok']);
    });
  });

  // ── recheck twin (the legacy POST /accounts/:id/recheck) — a REAL live ARM token probe ─────────────────────
  describe('GRANT-1 W3 — the re-check re-reads provider status with the account\'s OWN identity', () => {
    const SUBID = '11111111-2222-3333-4444-555555555555';
    const v2 = (over: Record<string, unknown> = {}) => doc({ source: 'express-app', connectRoute: 'express', credentialGeneration: 4,
      expressManifest: { version: 2, digest: 'd', installedAt: new Date(), principalId: 'p', scope: 's', credentialGeneration: 4 }, ...over });
    const refused = { namespace: 'Microsoft.Network', subscriptionId: SUBID, observedState: 'unreadable', outcome: 'refused-forbidden',
      dispatch: 'sent', observedAt: '2026-10-08T09:00:00.000Z', observedBy: 'administrator', unresolvedRefusal: 'refused-forbidden' };

    it('a provider registered meanwhile in the portal clears the incomplete setup (written generation-guarded, observedBy app)', async () => {
      const read = jest.fn().mockResolvedValue({ registrationState: 'Registered' });
      const { svc, repo } = make({ providers: { read } });
      repo.get.mockResolvedValue(v2({ providerReadiness: { 'Microsoft.Network': refused } }));
      await svc.recheck(ctx('oeng'), 'a1');
      expect(read.mock.calls.map((c) => c[0].namespace)).toEqual(['Microsoft.Compute', 'Microsoft.Network']);
      const [, id, generation] = repo.mergeProviderReadiness.mock.calls[0];
      const readiness = await repo.mergeProviderReadiness.mock.results[0].value;
      expect([id, generation]).toEqual(['a1', 4]);
      expect(readiness['Microsoft.Network']).toMatchObject({ outcome: 'registered', observedBy: 'app', unresolvedRefusal: null });
    });

    it('a refused or failed read is "status unavailable" and never erases the stored refusal', async () => {
      const { ProviderReadError } = await import('../../mt-events/provider-registration');
      const read = jest.fn().mockRejectedValue(new ProviderReadError('forbidden', 'provider read refused (HTTP 403)'));
      const { svc, repo } = make({ providers: { read } });
      repo.get.mockResolvedValue(v2({ providerReadiness: { 'Microsoft.Network': refused } }));
      await svc.recheck(ctx('oeng'), 'a1');
      const readiness = await repo.mergeProviderReadiness.mock.results[0].value;
      expect(readiness['Microsoft.Network']).toMatchObject({ outcome: 'unavailable', unresolvedRefusal: 'refused-forbidden' });
      expect(readiness['Microsoft.Compute']).toMatchObject({ observedState: 'unreadable', outcome: 'unavailable' });
    });

    it('a failed readiness write never costs the account its other checks (isolated)', async () => {
      const read = jest.fn().mockResolvedValue({ registrationState: 'Registered' });
      const { svc, repo } = make({ providers: { read } });
      repo.get.mockResolvedValue(v2());
      repo.mergeProviderReadiness.mockRejectedValue(new Error('readiness write failed'));
      await svc.recheck(ctx('oeng'), 'a1');
      expect(repo.setHealth).toHaveBeenCalled();
    });

    it.each([
      ['an express account still on manifest v1', () => doc({ source: 'express-app', connectRoute: 'express', credentialGeneration: 4 })],
      ['a non-express account', () => doc({ source: 'sp-secret' })],
    ])('%s is not read (its role holds no providers/read)', async (_name, row) => {
      const read = jest.fn();
      const { svc, repo } = make({ providers: { read } });
      repo.get.mockResolvedValue(row());
      await svc.recheck(ctx('oeng'), 'a1');
      expect(read).not.toHaveBeenCalled(); expect(repo.mergeProviderReadiness).not.toHaveBeenCalled();
    });
  });

  describe('recheck (credential re-probe twin)', () => {
    it('happy: a live token is acquired → stamps lastTokenOkAt, clears error, health ok', async () => {
      const { svc, repo, getToken, credentialFor, seams } = make();
      repo.get.mockResolvedValue(doc());
      const out = await svc.recheck(ctx('oeng'), 'a1');
      // it minted via the ctx-bound seam (org-isolated decrypt), then did a LIVE getToken
      expect(seams!.forContext).toHaveBeenCalledWith(ctx('oeng'));
      expect(credentialFor).toHaveBeenCalledTimes(1);
      expect(getToken).toHaveBeenCalledWith('https://management.azure.com/.default');
      // the secretless ref carries the org id (server-resolved) + record id — never a secret
      const ref = credentialFor.mock.calls[0][0];
      expect(ref).toMatchObject({ orgScopeId: 'oeng', accountRecordId: 'a1', provider: 'azure' });
      expect(JSON.stringify(ref)).not.toMatch(/spSecretEnc|clientSecret|Enc/);
      // it persisted ok + returned health ok — sign-in ok ⇒ the role probe also ran (wizard-v2 Round-3)
      expect(repo.setHealth).toHaveBeenCalledWith(ctx('oeng'), 'a1', {
        lastTokenOkAt: expect.any(Date), lastError: null,
        lastRoleOkAt: expect.any(Date), lastRoleError: null, lastRoleErrorCategory: null, lastRoleBoxCount: 0,
        lastCostOkAt: expect.any(Date), lastCostError: null, lastCostErrorCategory: null, lastCostRetryAt: null,
      }, { credentialGeneration: null, scopeRg: null }); // identity-generation precondition (rotation-race guard)
      expect(out.health.status).toBe('ok');
      expect(out.lastError).toBeNull();
    });

    it('failure: the live token fetch throws → stores a SANITIZED category, keeps the prior lastTokenOkAt, token-error', async () => {
      const priorOk = new Date(Date.now() - 5 * 86_400_000);
      // a raw MSAL error with a secret-looking fragment — it must be reduced to a safe category, never stored raw
      const { svc, repo } = make({ getToken: jest.fn().mockRejectedValue(new Error('AADSTS7000215 invalid client secret s> abc123')) });
      repo.get.mockResolvedValue(doc({ source: 'sp-secret', lastTokenOkAt: priorOk }));
      const out = await svc.recheck(ctx('oeng'), 'a1');
      const stored = repo.setHealth.mock.calls[0][2];
      expect('lastTokenOkAt' in stored).toBe(false); // keep-last-known-good BY OMISSION — never a snapshot write-back
      expect(stored.lastError).toBeTruthy();
      expect(stored.lastError).not.toContain('abc123'); // the raw secret fragment never reaches storage (§5.3)
      expect(stored.lastErrorCategory).toBe('auth_failed'); // Azure REFUSED the credential — the watch may report it
      expect(out.health.status).toBe('token-error');
    });

    /**
     * 2026-09-22: a failed sign-in is stored with WHAT KIND of failure it was. The access watch reported any stored error
     * as "sign-in no longer permitted"; a timeout is not evidence of that, and must not reach the customer as lost access.
     */
    it('a TIMEOUT, an empty token or an unwired seam is stored as TRANSIENT — never as a refusal', async () => {
      const timeout = make({ getToken: jest.fn().mockRejectedValue(Object.assign(new Error('connect ETIMEDOUT 20.190.1.1:443'), { code: 'ETIMEDOUT' })) });
      timeout.repo.get.mockResolvedValue(doc({ source: 'sp-secret' }));
      await timeout.svc.recheck(ctx('oeng'), 'a1');
      expect(timeout.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastErrorCategory: 'transient' });
      // an Entra THROTTLE is not a refusal of the credential either (S1) — the message says AADSTS but the fault is temporary
      const throttled = make({ getToken: jest.fn().mockRejectedValue(new Error('temporarily_unavailable: AADSTS90033: A transient error has occurred.')) });
      throttled.repo.get.mockResolvedValue(doc({ source: 'sp-secret' }));
      await throttled.svc.recheck(ctx('oeng'), 'a1');
      expect(throttled.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastErrorCategory: 'transient' });
      const empty = make({ getToken: jest.fn().mockResolvedValue(null) });
      empty.repo.get.mockResolvedValue(doc());
      await empty.svc.recheck(ctx('oeng'), 'a1');
      expect(empty.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastErrorCategory: 'transient' });
      const unwired = make({ withSeams: false });
      unwired.repo.get.mockResolvedValue(doc({ source: 'wif' }));
      await unwired.svc.recheck(ctx('oeng'), 'a1');
      expect(unwired.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastErrorCategory: 'transient' });
    });

    it('a null token (no error but empty) → token-error (not a false ok)', async () => {
      const { svc, repo } = make({ getToken: jest.fn().mockResolvedValue(null) });
      repo.get.mockResolvedValue(doc());
      const out = await svc.recheck(ctx('oeng'), 'a1');
      expect(out.health.status).toBe('token-error');
    });

    it('an unwired seam surfaces a FAILED check (never a fake ok)', async () => {
      const { svc, repo } = make({ withSeams: false });
      repo.get.mockResolvedValue(doc({ source: 'wif' }));
      const out = await svc.recheck(ctx('oeng'), 'a1');
      expect(out.health.status).toBe('token-error');
      expect(out.lastError).toMatch(/not configured/i);
    });

    it('cross-org / missing id → 404 (never leaks existence, never probes)', async () => {
      const { svc, repo, credentialFor } = make();
      repo.get.mockResolvedValue(null);
      await expect(svc.recheck(ctx('oeng'), 'gone')).rejects.toBeInstanceOf(NotFoundException);
      expect(credentialFor).not.toHaveBeenCalled();
      expect(repo.setHealth).not.toHaveBeenCalled();
    });

    it('a concurrent delete between get and setHealth → 404', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValueOnce(doc()).mockResolvedValueOnce(null); // second get: genuinely gone
      repo.setHealth.mockResolvedValue(null); // matched nothing (deleted meanwhile)
      await expect(svc.recheck(ctx('oeng'), 'a1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ── update twin (PATCH /mt/accounts/:id) — in-place edit + credential rotation (owner un-deferred) ──────────
  describe('update (in-place edit / rotation)', () => {
    it('name-only edit updates the doc and KEEPS the probe markers (nothing about auth moved)', async () => {
      const { svc, repo, auditRepo } = make();
      repo.get.mockResolvedValue(doc({ lastTokenOkAt: new Date(), lastError: null }));
      await svc.update(ctx('oeng'), 'a1', { name: 'renamed' });
      const set = repo.update.mock.calls[0][2];
      expect(set).toMatchObject({ name: 'renamed' });
      expect(set).not.toHaveProperty('lastTokenOkAt'); // markers untouched
      expect(auditRepo.append).toHaveBeenCalledWith(ctx('oeng'), expect.objectContaining({ action: 'account-updated' }));
    });

    it('renaming to a name the org already uses → 409 naming it, no audit row', async () => {
      const { svc, repo, auditRepo } = make();
      repo.get.mockResolvedValue(doc());
      repo.update.mockRejectedValueOnce(dupName('taken'));
      const err = await svc.update(ctx('oeng'), 'a1', { name: 'taken' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toBe('an account named taken already exists');
      expect(auditRepo.append).not.toHaveBeenCalled();
    });
    it('rotating the SECRET stores it encrypted, resets markers to unchecked, and never logs the value', async () => {
      const { svc, repo, auditRepo } = make();
      repo.get.mockResolvedValue(doc({ lastTokenOkAt: new Date(), lastError: 'old-bad' }));
      const out = await svc.update(ctx('oeng'), 'a1', { clientSecret: 'new-sek', secretExpiresAt: '2028-01-01T00:00:00.000Z' });
      const set = repo.update.mock.calls[0][2];
      expect(set.spSecretEnc).toBeDefined();
      expect(set.spSecretEnc).not.toContain('new-sek');
      expect(set).toMatchObject({ source: 'sp-secret', lastTokenOkAt: null, lastError: null }); // honest reset
      expect(out.health.status).toBe('unchecked'); // re-verify after rotating
      expect(JSON.stringify(auditRepo.append.mock.calls)).not.toContain('new-sek'); // audit is secret-free
    });

    it('VAULT PATH: rotation overwrites the SAME account path and drops any crypto-fallback ciphertext', async () => {
      const write = jest.fn().mockResolvedValue(undefined);
      const { svc, repo } = make({ vault: { configured: true, write, destroy: jest.fn(), read: jest.fn() } });
      repo.get.mockResolvedValue(doc({ spSecretEnc: 'old-enc' }));
      await svc.update(ctx('oeng'), 'a1', { clientSecret: 'new-sek', secretExpiresAt: '2028-01-01T00:00:00.000Z' });
      expect(write.mock.calls[0][0]).toContain('a1'); // same accountSecretPath key
      expect(write.mock.calls[0][1]).toMatchObject({ clientSecret: 'new-sek' });
      expect(repo.update.mock.calls[0][3]).toEqual(expect.arrayContaining(['spSecretEnc', 'spCertEnc'])); // vault authoritative
    });

    it('a rename to a taken name WITH a secret rotation → 409 before the Vault write (nothing rotated, nothing updated)', async () => {
      const write = jest.fn().mockResolvedValue(undefined);
      const { svc, repo, auditRepo } = make({ vault: { configured: true, write, destroy: jest.fn(), read: jest.fn() } });
      repo.get.mockResolvedValue(doc());
      repo.list.mockResolvedValue([doc(), doc({ _id: 'a2', name: 'taken' })]);
      const err = await svc.update(ctx('oeng'), 'a1', { name: 'taken', clientSecret: 'new-sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toBe('an account named taken already exists');
      expect(write).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      expect(auditRepo.append).not.toHaveBeenCalled();
    });

    it('switching secret→cert flips source, reads the expiry from the PEM path, and unsets the superseded ciphertext', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValue(doc({ source: 'sp-secret', spSecretEnc: 'old' }));
      // an unparseable cert body is REJECTED (expiry unreadable — same guard as create)
      const badPem = '-----BEGIN CERTIFICATE-----\nnotreal\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----';
      await expect(svc.update(ctx('oeng'), 'a1', { clientCertificatePem: badPem })).rejects.toThrow(/parseable|expiry/i);
      expect(repo.update).not.toHaveBeenCalled(); // no partial write on a validation failure
    });

    it('REFUSES: empty patch · both credential fields · secret without expiry · past expiry · expiry with a cert', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValue(doc());
      await expect(svc.update(ctx('oeng'), 'a1', {})).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.update(ctx('oeng'), 'a1', { clientSecret: 'x', clientCertificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.update(ctx('oeng'), 'a1', { clientSecret: 'x' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.update(ctx('oeng'), 'a1', { clientSecret: 'x', secretExpiresAt: '2020-01-01T00:00:00.000Z' })).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('expiry-only correction is allowed on an sp-secret account (markers kept), REFUSED on sp-cert', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValue(doc({ source: 'sp-secret' }));
      await svc.update(ctx('oeng'), 'a1', { secretExpiresAt: '2028-06-01T00:00:00.000Z' });
      const set = repo.update.mock.calls[0][2];
      expect(set.secretExpiresAt).toEqual(new Date('2028-06-01T00:00:00.000Z'));
      expect(set).not.toHaveProperty('lastTokenOkAt'); // the credential itself didn't change
      repo.get.mockResolvedValue(doc({ source: 'sp-cert' }));
      await expect(svc.update(ctx('oeng'), 'a1', { secretExpiresAt: '2028-06-01T00:00:00.000Z' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('a WIF account only accepts a name edit (identity/credential fixes go through onboarding)', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValue(doc({ source: 'wif' }));
      await expect(svc.update(ctx('oeng'), 'a1', { clientSecret: 'x', secretExpiresAt: '2028-01-01T00:00:00.000Z' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.update(ctx('oeng'), 'a1', { subscriptionId: '11111111-2222-3333-4444-555555555555' })).rejects.toBeInstanceOf(BadRequestException);
      await svc.update(ctx('oeng'), 'a1', { name: 'renamed-wif' }); // name alone is fine
    });

    it('cross-org / missing id → 404, nothing written', async () => {
      const { svc, repo, vault } = make();
      repo.get.mockResolvedValue(null);
      await expect(svc.update(ctx('oeng'), 'gone', { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
      expect(repo.update).not.toHaveBeenCalled();
      expect((vault as { write: jest.Mock }).write).not.toHaveBeenCalled();
    });

    it('identity-field edit (clientId/tenant/subscription) resets the probe markers (stale green must not survive)', async () => {
      const { svc, repo } = make();
      repo.get.mockResolvedValue(doc({ lastTokenOkAt: new Date() }));
      await svc.update(ctx('oeng'), 'a1', { clientId: '99999999-8888-7777-6666-555555555555' });
      expect(repo.update.mock.calls[0][2]).toMatchObject({ spClientId: '99999999-8888-7777-6666-555555555555', lastTokenOkAt: null, lastError: null });
    });
  });
});

// ── wizard-v2 Round-3 (GATE-B 2026-07-04): the Step-5 scope choice, stored + threaded to the scoped list ──────────
describe('scope (the wizard Step-5 choice — stored on the account, drives the scoped list)', () => {
  const base = { name: 'a', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2027-01-01T00:00:00.000Z' };

  it('create stores a valid scopeRg (trimmed) and projects it on the SAFE account', async () => {
    const { svc, repo } = make();
    const out = await svc.create(ctx('oeng'), { ...base, scopeRg: '  rg-spot-dev ' });
    expect(repo.create.mock.calls[0][1].scopeRg).toBe('rg-spot-dev');
    expect(out.scopeRg).toBe('rg-spot-dev');
  });

  it('create without scopeRg → subscription scope (null projected, nothing stored)', async () => {
    const { svc, repo } = make();
    const out = await svc.create(ctx('oeng'), base);
    expect(repo.create.mock.calls[0][1].scopeRg).toBeUndefined();
    expect(out.scopeRg).toBeNull();
  });

  it('REFUSES an invalid resource-group name (bad chars / >90 / trailing dot) — 400, nothing stored', async () => {
    const { svc, repo } = make();
    for (const bad of ['rg/inject', 'a'.repeat(91), 'ends-in-dot.', 'has space']) {
      await expect(svc.create(ctx('oeng'), { ...base, scopeRg: bad })).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(repo.create).not.toHaveBeenCalled(); // no side effect on a validation reject (§5.5)
  });

  it('update sets/clears scopeRg and resets the ROLE markers only (token markers kept — sign-in truth did not move)', async () => {
    const { svc, repo } = make();
    repo.get.mockResolvedValue(doc({ scopeRg: 'old-rg', lastTokenOkAt: new Date('2026-07-01T00:00:00Z'), lastRoleOkAt: new Date('2026-07-01T00:00:00Z') }));
    await svc.update(ctx('oeng'), 'a1', { scopeRg: 'new-rg' });
    const set = repo.update.mock.calls[0][2];
    expect(set.scopeRg).toBe('new-rg');
    expect(set.lastRoleOkAt).toBeNull();
    expect(set.lastRoleError).toBeNull();
    expect(set.lastTokenOkAt).toBeUndefined(); // token markers untouched by a scope-only edit
    await svc.update(ctx('oeng'), 'a1', { scopeRg: null }); // null (or '') = back to subscription-wide
    expect(repo.update.mock.calls[1][2].scopeRg).toBeNull();
  });

  it('an IDENTITY edit also resets the role markers (the old role probe said nothing about the new identity)', async () => {
    const { svc, repo } = make();
    repo.get.mockResolvedValue(doc({ lastRoleOkAt: new Date('2026-07-01T00:00:00Z') }));
    await svc.update(ctx('oeng'), 'a1', { clientId: 'c2' });
    const set = repo.update.mock.calls[0][2];
    expect(set.lastRoleOkAt).toBeNull();
    expect(set.lastRoleError).toBeNull();
  });

  it('A5: an IDENTITY edit resets the MONITORING markers; a scope-only edit keeps them (subscription-level access)', async () => {
    const { svc, repo } = make();
    repo.get.mockResolvedValue(doc({ lastMonitoringOkAt: new Date('2026-07-01T00:00:00Z') }));
    await svc.update(ctx('oeng'), 'a1', { clientId: 'c2' }); // new principal → old monitoring proof void
    expect(repo.update.mock.calls[0][2].lastMonitoringOkAt).toBeNull();
    await svc.update(ctx('oeng'), 'a1', { scopeRg: 'new-rg' }); // scope says nothing about subscription-level reads
    const scopeSet = repo.update.mock.calls[1][2];
    expect('lastMonitoringOkAt' in scopeSet).toBe(false);
    expect('lastCostOkAt' in scopeSet).toBe(false); // cost follows the same subscription-level rule (A3)
  });
});

// ── wizard-v2 Round-3: recheck's role-usable probe (verify check 2 — catches "signs in but 403", the incident) ────
describe('recheck monitoring probe (verify check 4, A5)', () => {
  const withMonitoring = (probe: jest.Mock) => {
    const h = make();
    const base = h.seams!.forContext.getMockImplementation()?.() ?? h.seams!.forContext();
    h.seams!.forContext.mockReturnValue({ ...base, monitoring: { probeActivityRead: probe } });
    return h;
  };

  it('ok → stamps lastMonitoringOkAt + clears error/category (declared→proven upgrade evidence)', async () => {
    const h = withMonitoring(jest.fn().mockResolvedValue({ status: 'ok' }));
    h.repo.get.mockResolvedValue(doc());
    await h.svc.recheck(ctx('oeng'), 'a1');
    const stored = h.repo.setHealth.mock.calls[0][2];
    expect(stored.lastMonitoringOkAt).toEqual(expect.any(Date));
    expect(stored.lastMonitoringError).toBeNull();
    expect(stored.lastMonitoringErrorCategory).toBeNull();
  });

  it('forbidden → writes the categorized reason, keeps prior OkAt BY OMISSION (last-known-good)', async () => {
    const h = withMonitoring(jest.fn().mockResolvedValue({ status: 'forbidden' }));
    h.repo.get.mockResolvedValue(doc());
    await h.svc.recheck(ctx('oeng'), 'a1');
    const stored = h.repo.setHealth.mock.calls[0][2];
    expect('lastMonitoringOkAt' in stored).toBe(false);
    expect(stored.lastMonitoringError).toMatch(/Monitoring Reader/);
    expect(stored.lastMonitoringErrorCategory).toBe('forbidden');
  });

  it('unauthorized → distinct category (credential problem, never collapsed into forbidden)', async () => {
    const h = withMonitoring(jest.fn().mockResolvedValue({ status: 'unauthorized' }));
    h.repo.get.mockResolvedValue(doc());
    await h.svc.recheck(ctx('oeng'), 'a1');
    expect(h.repo.setHealth.mock.calls[0][2].lastMonitoringErrorCategory).toBe('unauthorized');
  });

  it('NO monitoring seam wired → writes NO monitoring keys at all (absence of a probe is not evidence)', async () => {
    const h = make(); // default seams have no `monitoring`
    h.repo.get.mockResolvedValue(doc());
    await h.svc.recheck(ctx('oeng'), 'a1');
    const stored = h.repo.setHealth.mock.calls[0][2];
    expect('lastMonitoringOkAt' in stored).toBe(false);
    expect('lastMonitoringError' in stored).toBe(false);
    expect('lastMonitoringErrorCategory' in stored).toBe(false);
  });
});

describe('recheck role-usable probe (verify check 2)', () => {
  it('records runtime inventory after a complete empty list with the exact context and stored account', async () => {
    const h = make();
    const context = ctx('oeng');
    const account = doc({ source: 'express-app', credentialGeneration: 4, scopeRg: 'limited-rg' });
    h.repo.get.mockResolvedValue(account);
    h.listManagedBoxes.mockImplementation(async () => {
      expect(h.connectionMetrics.recordExpressInventory).not.toHaveBeenCalled();
      return [];
    });

    await h.svc.recheck(context, account._id);

    expect(h.listManagedBoxes).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledWith(context, account);
    expect(h.connectionMetrics.recordExpressInventory.mock.calls[0][1]).toBe(account);
    expect(h.repo.setHealth.mock.calls[0][2].lastRoleBoxCount).toBe(0);
  });

  it('does not mark runtime inventory when the full-list provider promise rejects', async () => {
    const h = make({ listManagedBoxes: jest.fn().mockRejectedValue({ statusCode: 503, message: 'later page unavailable' }) });
    h.repo.get.mockResolvedValue(doc({ source: 'express-app', credentialGeneration: 4 }));

    await h.svc.recheck(ctx('oeng'), 'a1');

    expect(h.listManagedBoxes).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).not.toHaveBeenCalled();
    expect(h.repo.setHealth.mock.calls[0][2].lastRoleOkAt).toBeUndefined();
  });

  it('token ok + inventory lists → stamps lastRoleOkAt + the managed box count, clears the role error', async () => {
    const listManagedBoxes = jest.fn().mockResolvedValue([{ loc: { resourceId: 'x', name: 'v', groupOrName: 'rg' }, name: 'v', tags: {} }]);
    const { svc, repo } = make({ listManagedBoxes });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const h = repo.setHealth.mock.calls[0][2];
    expect(h.lastRoleOkAt).toBeInstanceOf(Date);
    expect(h.lastRoleError).toBeNull();
    expect(h.lastRoleBoxCount).toBe(1); // OK + 0 is NOT an error — the count is surfaced, not judged
  });

  it('token ok + inventory 403 → the SANITIZED forbidden category is stored; the prior lastRoleOkAt is kept', async () => {
    const prior = new Date('2026-07-01T00:00:00Z');
    const listManagedBoxes = jest.fn().mockRejectedValue({ statusCode: 403, message: 'AuthorizationFailed: no role assignment' });
    const { svc, repo } = make({ listManagedBoxes });
    repo.get.mockResolvedValue(doc({ lastRoleOkAt: prior, lastRoleBoxCount: 2 }));
    await svc.recheck(ctx('oeng'), 'a1');
    const h = repo.setHealth.mock.calls[0][2];
    expect(h.lastRoleError).toBe('The account lacks permission for this operation');
    expect('lastRoleOkAt' in h).toBe(false); // last-known-good survives BY OMISSION (never a stale write-back)
    expect('lastRoleBoxCount' in h).toBe(false);
  });

  it('token ok + cost read ok → stamps lastCostOkAt and clears the cost error (check 3 live)', async () => {
    const { svc, repo, managedSliceMtd } = make({});
    repo.get.mockResolvedValue(doc({ lastCostError: 'old reason' }));
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostOkAt).toEqual(expect.any(Date));
    expect(set.lastCostError).toBeNull();
    // org isolation pinned at the callsite: the probe carries the account's spotOrg nonce — and demands a
    // LIVE read (fresh: a verification may never be served from the cost cache, COST-401-GUIDANCE §3).
    expect(managedSliceMtd).toHaveBeenCalledWith(expect.anything(), 'n', { fresh: true });
  });

  it('token ok + cost FORBIDDEN → sanitized Cost-Management-Reader reason stored; prior lastCostOkAt kept; health = cost-blocked (ATTENTION — owner D4 2026-07-04: untracked spend is a health state, reversing the old optional stance)', async () => {
    const prior = new Date('2026-07-01T00:00:00Z');
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'forbidden' }) });
    repo.get.mockResolvedValue(doc({ lastCostOkAt: prior }));
    const res = await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostError).toMatch(/Cost Management Reader/);
    expect('lastCostOkAt' in set).toBe(false); // keep-last-known-good BY OMISSION, same contract as the role probe
    expect(res.health.status).toBe('cost-blocked'); // ATTENTION tier: spend untracked (overpayment risk) — VMs stay manageable
    expect(res.health.detail).toMatch(/spend untracked|overpayment/i);
  });

  it('cost throttle persists its retry deadline, keeps old success historical and returns the safe timestamp', async () => {
    const retryAt = new Date(Date.now() + 600_000);
    const h = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'unavailable', retryAt: retryAt.toISOString() }) });
    h.repo.get.mockResolvedValue(doc({ lastCostOkAt: new Date(0) }));
    const out = await h.svc.recheck(ctx('oeng'), 'a1');
    expect(h.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastCostRetryAt: retryAt, lastCostErrorCategory: 'transient' });
    expect(h.repo.setHealth.mock.calls[0][2]).not.toHaveProperty('lastCostOkAt');
    expect(out.lastCostRetryAt).toEqual(retryAt);
  });

  it('a persisted future retry survives service recreation; no cost query is issued, token and role checks still run', async () => {
    const retryAt = new Date(Date.now() + 600_000);
    const h = make();
    h.repo.get.mockResolvedValue(doc({ lastCostRetryAt: retryAt, lastCostErrorCategory: 'forbidden', lastCostError: 'prior denial' }));
    await h.svc.recheck(ctx('oeng'), 'a1');
    expect(h.managedSliceMtd).not.toHaveBeenCalled();
    expect(h.getToken).toHaveBeenCalled();
    expect(h.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastRoleOkAt: expect.any(Date), lastCostRetryAt: retryAt });
  });

  it.each(['expired', 'malformed'])('an %s deadline never becomes permission proof and a real successful retry clears it', async kind => {
    const h = make();
    h.repo.get.mockResolvedValue(doc({ lastCostRetryAt: new Date(kind === 'expired' ? 0 : NaN) }));
    await h.svc.recheck(ctx('oeng'), 'a1');
    expect(h.managedSliceMtd).toHaveBeenCalledTimes(1);
    expect(h.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastCostRetryAt: null, lastCostError: null, lastCostOkAt: expect.any(Date) });
  });

  it('malformed provider retry metadata is transient, not an indefinite persisted wait', async () => {
    const h = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'unavailable', retryAt: 'not-a-date' }) });
    h.repo.get.mockResolvedValue(doc());
    await h.svc.recheck(ctx('oeng'), 'a1');
    expect(h.repo.setHealth.mock.calls[0][2]).toMatchObject({ lastCostRetryAt: null, lastCostErrorCategory: 'transient' });
    expect(h.repo.setHealth.mock.calls[0][2]).not.toHaveProperty('lastCostOkAt');
  });

  it('cost-ack: unauthorized state is acknowledgeable (audited, health recomputes); forbidden → 400 no side effect; cross-org → 404', async () => {
    const { svc, repo, auditRepo } = make({});
    // set: unauthorized account
    repo.get.mockResolvedValue(doc({ lastTokenOkAt: new Date(), lastCostError: 'billed-cost access rejected by Azure Cost Management — not a role issue', lastCostErrorCategory: 'unauthorized' }));
    repo.update.mockImplementation((_c, _i, set) => ({ ...doc({ lastTokenOkAt: new Date(), lastCostError: 'x', lastCostErrorCategory: 'unauthorized' }), ...set }));
    const acked = await svc.setCostAck(ctx('oeng'), 'a1', true);
    expect(acked.health.status).toBe('ok'); // recomputed with the suppressed input; everything else healthy
    expect(acked.health.detail).toMatch(/acknowledged/i);
    expect(auditRepo.append.mock.calls.some((c) => c[1].action === 'account-cost-ack:set')).toBe(true);
    // forbidden is never acknowledgeable
    repo.get.mockResolvedValue(doc({ lastCostErrorCategory: 'forbidden' }));
    repo.update.mockClear();
    await expect(svc.setCostAck(ctx('oeng'), 'a1', true)).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.update).not.toHaveBeenCalled(); // no side effect on the 400
    // cross-org id → repo scoping returns null → 404
    repo.get.mockResolvedValue(null);
    await expect(svc.setCostAck(ctx('other'), 'a1', true)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cost-ack AUTO-CLEARS when a recheck lands a non-unauthorized category (a stale ack never suppresses a NEW problem)', async () => {
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'forbidden' }) });
    repo.get.mockResolvedValue(doc({ costAcknowledgedAt: new Date('2026-07-01T00:00:00Z') }));
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostErrorCategory).toBe('forbidden'); // the repo layer clears the ack on this transition (repo unit below)
  });

  it('cost FORBIDDEN status → lastCostErrorCategory "forbidden" persisted alongside the reason (structured, not string-sniffed)', async () => {
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'forbidden' }) });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostErrorCategory).toBe('forbidden');
  });

  it('cost UNAVAILABLE status → category "transient"', async () => {
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'unavailable' }) });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostErrorCategory).toBe('transient');
  });

  it('cost UNAUTHORIZED status → category "unauthorized" + a NOT-retryable, NOT-role reason (COST-401-GUIDANCE §1)', async () => {
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'unauthorized' }) });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostErrorCategory).toBe('unauthorized');
    expect(set.lastCostError).toBe('billed-cost access rejected by Azure Cost Management — not a role issue');
    expect(set.lastCostError).not.toMatch(/retry|transient/i); // never presented as retryable
  });

  it('cost UNAUTHORIZED after an old good read → prior lastCostOkAt survives by omission but is NOT re-stamped (freshness)', async () => {
    const prior = new Date('2026-07-01T00:00:00Z');
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockResolvedValue({ status: 'unauthorized' }) });
    repo.get.mockResolvedValue(doc({ lastCostOkAt: prior }));
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect('lastCostOkAt' in set).toBe(false); // a live 401 never renders as a fresh green
    expect(set.lastCostErrorCategory).toBe('unauthorized');
  });

  it('declared grants (D5R/D6R): set records the timestamp + audits; clear nulls it; cross-org → 404 no side effect', async () => {
    const { svc, repo, auditRepo } = make({});
    repo.get.mockResolvedValue(doc());
    repo.update.mockImplementation((_c, _i, set) => ({ ...doc(), ...set }));
    const out = await svc.declareGrant(ctx('oeng'), 'a1', 'network-contributor', true);
    expect(out.declaredGrants.networkContributor).toBeInstanceOf(Date);
    expect(repo.update.mock.calls[0][2].declaredNetworkContributorAt).toBeInstanceOf(Date);
    expect(auditRepo.append.mock.calls.some((c) => c[1].action === 'account-grant-declared')).toBe(true);
    await svc.declareGrant(ctx('oeng'), 'a1', 'monitoring-reader', false);
    expect(repo.update.mock.calls[1][2].declaredMonitoringReaderAt).toBeNull();
    repo.get.mockResolvedValue(null);
    repo.update.mockClear();
    await expect(svc.declareGrant(ctx('other'), 'a1', 'network-contributor', true)).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('a THROWN 401 (catch path, auth_failed) classifies as "unauthorized" — same cost-API rejection as the inline 401', async () => {
    const err = Object.assign(new Error('InvalidAuthenticationTokenTenant: token tenant mismatch'), { statusCode: 401 });
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockRejectedValue(err) });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostErrorCategory).toBe('unauthorized');
    // the FIXED rejection copy also on the catch path — never a generic credentials message under the guidance
    expect(set.lastCostError).toBe('billed-cost access rejected by Azure Cost Management — not a role issue');
  });

  it('a THROWN 403 (catch path) still classifies as "forbidden" — even though the safe message lacks the word (re-audit F1)', async () => {
    const err = Object.assign(new Error('AuthorizationFailed: client does not have authorization'), { statusCode: 403 });
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockRejectedValue(err) });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostError).toBe('The account lacks permission for this operation'); // no "forbidden" word
    expect(set.lastCostErrorCategory).toBe('forbidden'); // the CATEGORY carries the truth
  });

  it('cost OK clears the category with the error', async () => {
    const { svc, repo } = make({});
    repo.get.mockResolvedValue(doc({ lastCostError: 'old', lastCostErrorCategory: 'transient' }));
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostErrorCategory).toBeNull();
  });

  it('the cost probe NEVER throws — a seam explosion folds into a sanitized reason (no secret leak)', async () => {
    const { svc, repo } = make({ managedSliceMtd: jest.fn().mockRejectedValue(new Error('AADSTS700016 secret=hunter2 boom')) });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const set = repo.setHealth.mock.calls[0][2];
    expect(set.lastCostError).toBeTruthy();
    expect(set.lastCostError).not.toMatch(/hunter2/);
  });

  it('ROTATION RACE: any auth change mid-probe (even a SAME-client secret rotation) bumps the generation → the guarded setHealth misses, the stale probe is DISCARDED, the CURRENT state returned (no 404, no inherited green)', async () => {
    const { svc, repo } = make({});
    const before = doc({ credentialGeneration: 3 });
    const after = doc({ credentialGeneration: 4, lastTokenOkAt: null }); // rotated meanwhile (same client id!) → honest unchecked
    repo.get.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    repo.setHealth.mockResolvedValueOnce(null); // generation precondition missed
    const out = await svc.recheck(ctx('oeng'), 'a1');
    expect(out.health.status).toBe('unchecked'); // the NEW credential inherited NOTHING from the old probe
    expect(repo.setHealth.mock.calls[0][3]).toEqual({ credentialGeneration: 3, scopeRg: null }); // the probed generation, not the new one
  });

  it('update(): rotating the secret requests the ATOMIC generation bump (same client id — the ciphertext-invisible case); a name-only edit does NOT', async () => {
    const { svc, repo } = make({});
    repo.get.mockResolvedValue(doc({ credentialGeneration: 3 }));
    repo.update.mockResolvedValue(doc({ credentialGeneration: 4 }));
    await svc.update(ctx('oeng'), 'a1', { clientSecret: 'fresh', secretExpiresAt: '2033-01-01T00:00:00.000Z' } as never);
    expect(repo.update.mock.calls[0][4]).toBe(true); // $inc flag — stale-read-proof, never a computed +1
    repo.update.mockClear();
    repo.get.mockResolvedValue(doc({ credentialGeneration: 3 }));
    await svc.update(ctx('oeng'), 'a1', { name: 'renamed' } as never);
    expect(repo.update.mock.calls[0][4]).toBe(false); // identity untouched → generation untouched
  });

  it('token FAILURE → the cost probe does NOT run either (cost fields absent from the $set)', async () => {
    const getToken = jest.fn().mockRejectedValue(new Error('AADSTS700016 application not found'));
    const { svc, repo } = make({ getToken });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    const h = repo.setHealth.mock.calls[0][2];
    expect('lastCostOkAt' in h).toBe(false); // sign-in failed → cost state UNKNOWN, never overwritten
  });

  it('token FAILURE → the role probe does NOT run (no inventory call), role markers untouched', async () => {
    const getToken = jest.fn().mockRejectedValue(new Error('AADSTS700016 application not found'));
    const { svc, repo, listManagedBoxes } = make({ getToken });
    repo.get.mockResolvedValue(doc());
    await svc.recheck(ctx('oeng'), 'a1');
    expect(listManagedBoxes).not.toHaveBeenCalled();
    const h = repo.setHealth.mock.calls[0][2];
    expect('lastRoleOkAt' in h).toBe(false); // absent from the $set — sign-in failed, role state is UNKNOWN, not overwritten
  });

  it('the inventory probe carries the STORED scope on the ref (azureScopeRg threaded end-to-end)', async () => {
    const listManagedBoxes = jest.fn().mockResolvedValue([]);
    const { svc, repo } = make({ listManagedBoxes });
    repo.get.mockResolvedValue(doc({ scopeRg: 'rg-spot' }));
    await svc.recheck(ctx('oeng'), 'a1');
    expect(listManagedBoxes.mock.calls[0][0].azureScopeRg).toBe('rg-spot');
  });

  it('a role-blocked account surfaces on the derived health (status role-blocked — never a green lie)', async () => {
    const listManagedBoxes = jest.fn().mockRejectedValue({ statusCode: 403, message: 'AuthorizationFailed' });
    const { svc, repo } = make({ listManagedBoxes });
    repo.get.mockResolvedValue(doc());
    const out = await svc.recheck(ctx('oeng'), 'a1');
    expect(out.health.status).toBe('role-blocked');
    expect(out.lastRoleError).toBe('The account lacks permission for this operation');
  });
});

describe('MtAccountsService.listResourceGroups (Manage RG picker — derived from the SP\'s own managed boxes, post-grant)', () => {
  const boxes = (...rgs: string[]) => rgs.map((rg, i) => ({ loc: { resourceId: `id${i}`, name: `vm${i}`, groupOrName: rg }, name: `vm${i}`, tags: {} }));

  it('returns the DISTINCT resource groups with box counts, sorted, no reason', async () => {
    const { svc, repo } = make({ listManagedBoxes: jest.fn().mockResolvedValue(boxes('rg-b', 'rg-a', 'rg-b', 'rg-a', 'rg-b')) });
    repo.get.mockResolvedValue(doc());
    const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
    expect(res.reason).toBeNull();
    expect(res.resourceGroups).toEqual([{ resourceGroup: 'rg-a', boxCount: 2 }, { resourceGroup: 'rg-b', boxCount: 3 }]);
  });

  it('ARM discovery MERGES all readable resource groups (boxCount 0 for empty ones) with the managed-box counts', async () => {
    const { svc, repo } = make({
      listManagedBoxes: jest.fn().mockResolvedValue(boxes('rg-a', 'rg-a')),
      listAllResourceGroups: jest.fn().mockResolvedValue(['rg-c', 'rg-a', 'rg-b']), // rg-a already has boxes; rg-b/rg-c are empty
    });
    repo.get.mockResolvedValue(doc());
    const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
    expect(res.reason).toBeNull();
    expect(res.resourceGroups).toEqual([
      { resourceGroup: 'rg-a', boxCount: 2 }, // managed count preserved (not overwritten by discovery)
      { resourceGroup: 'rg-b', boxCount: 0 },
      { resourceGroup: 'rg-c', boxCount: 0 },
    ]);
  });

  it('ARM discovery forbidden → FAIL-OPEN: falls back to managed-box RGs + a disclosed reason (never throws)', async () => {
    const err = Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 });
    const { svc, repo } = make({
      listManagedBoxes: jest.fn().mockResolvedValue(boxes('rg-a')),
      listAllResourceGroups: jest.fn().mockRejectedValue(err),
    });
    repo.get.mockResolvedValue(doc());
    const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
    expect(res.resourceGroups).toEqual([{ resourceGroup: 'rg-a', boxCount: 1 }]); // managed-box RGs still returned
    expect(res.reason).toMatch(/grant Reader/i); // honest disclosure of the limited discovery
  });

  it('a cross-org / missing id throws NotFound (never leaks existence)', async () => {
    const { svc, repo } = make();
    repo.get.mockResolvedValue(null);
    await expect(svc.listResourceGroups(ctx('oeng'), 'nope')).rejects.toThrow(NotFoundException);
  });

  it('a SP that lacks VM-read (403) folds into a SAFE reason — NEVER throws, NEVER a fabricated empty', async () => {
    const err = Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 });
    const { svc, repo } = make({ listManagedBoxes: jest.fn().mockRejectedValue(err) });
    repo.get.mockResolvedValue(doc());
    const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
    expect(res.resourceGroups).toEqual([]);
    expect(res.reason).toBe('The account lacks permission for this operation'); // sanitized forbidden category (§5.3)
  });

  it('an unwired seam returns a clear reason (never a silent empty)', async () => {
    const { svc, repo } = make({ withSeams: false });
    repo.get.mockResolvedValue(doc());
    const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
    expect(res.resourceGroups).toEqual([]);
    expect(res.reason).toMatch(/inventory unavailable/i);
  });

  /**
   * GRANT-1 AC3 (2026-10-08): an express account bound to a resource group can only manage that group, and its role holds
   * no subscription-level group read, so the picker answers with the bound group and never asks for the subscription
   * list. The two regression fixtures keep today's subscription-wide discovery (review R8-1: scopeRg alone is not the
   * route).
   */
  describe('resource-group-bound express account (GRANT-1 AC3)', () => {
    it('returns the bound group (with its real box count, case-folded) and never calls the subscription-level list', async () => {
      const listAllResourceGroups = jest.fn().mockResolvedValue(['rg-other', 'spot-rg']);
      const { svc, repo } = make({ listManagedBoxes: jest.fn().mockResolvedValue(boxes('SPOT-RG', 'spot-rg')), listAllResourceGroups });
      repo.get.mockResolvedValue(doc({ source: 'express-app', connectRoute: 'express', scopeRg: 'spot-rg' }));
      const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
      expect(res).toEqual({ resourceGroups: [{ resourceGroup: 'spot-rg', boxCount: 2 }], reason: null });
      expect(listAllResourceGroups).not.toHaveBeenCalled();
    });

    it('a bound group with no boxes yet is still returned, with the real count 0 from a successful list', async () => {
      const listAllResourceGroups = jest.fn();
      const { svc, repo } = make({ listAllResourceGroups });
      repo.get.mockResolvedValue(doc({ source: 'express-app', connectRoute: 'express', scopeRg: 'spot-rg' }));
      expect(await svc.listResourceGroups(ctx('oeng'), 'a1')).toEqual({ resourceGroups: [{ resourceGroup: 'spot-rg', boxCount: 0 }], reason: null });
      expect(listAllResourceGroups).not.toHaveBeenCalled();
    });

    it.each([
      ['a subscription-scoped express account (scopeRg null)', { source: 'express-app', connectRoute: 'express', scopeRg: null }],
      ['an RG-bound NON-express account', { scopeRg: 'spot-rg' }],
    ])('REGRESSION: %s keeps the subscription-level discovery and its results', async (_name, extra) => {
      const listAllResourceGroups = jest.fn().mockResolvedValue(['rg-b', 'spot-rg']);
      const { svc, repo } = make({ listManagedBoxes: jest.fn().mockResolvedValue(boxes('spot-rg')), listAllResourceGroups });
      repo.get.mockResolvedValue(doc(extra));
      const res = await svc.listResourceGroups(ctx('oeng'), 'a1');
      expect(listAllResourceGroups).toHaveBeenCalledTimes(1);
      expect(res.resourceGroups).toEqual([{ resourceGroup: 'rg-b', boxCount: 0 }, { resourceGroup: 'spot-rg', boxCount: 1 }]);
    });
  });
});
