import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { EventSourcesService, deriveEventSourceProvider, InconsistentAccountStateError } from './event-sources.service';

const ctx = { userId: 'u1', orgId: 'oeng', role: 'org-admin' } as never;

function harness(opts: { account?: Record<string, unknown> | null; existing?: Record<string, unknown> | null } = {}) {
  const account = opts.account === undefined
    ? { _id: 'aeng', orgId: 'oeng', subscriptionId: 'sub-1', azureTenantId: '3f2c1b8a-9d41-4e7f-b6a2-5c8e0d13a947' /* a real GUID: a stand-in is a shape the column cannot hold, which is how a check like this gets weakened to pass */, spOrgNonce: 'n' + 'a'.repeat(24) }
    : opts.account;
  const inserted: Record<string, unknown>[] = [];
  const registry = {
    findById: jest.fn().mockResolvedValue(opts.existing ?? null),
    insert: jest.fn().mockImplementation(async (d: Record<string, unknown>) => { inserted.push(d); return d; }),
    listByOrg: jest.fn().mockResolvedValue([]),
    rotateSecret: jest.fn().mockImplementation(async () => ({ ...(opts.existing ?? {}), ingestSecretEnc: 'enc(new)', createdAt: new Date(), status: 'active', authMode: 'eventgrid-secret', subscriptionId: 'sub-1', _id: 'esX', orgId: 'oeng' })),
    setStatus: jest.fn().mockImplementation(async () => ({ ...(opts.existing ?? {}), status: 'disabled', createdAt: new Date(), authMode: 'eventgrid-secret', subscriptionId: 'sub-1', _id: 'esX', orgId: 'oeng' })),
    markDelivery: jest.fn(), markValidated: jest.fn(),
  };
  const accounts = { get: jest.fn().mockResolvedValue(account) };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };
  const crypto = { encrypt: jest.fn().mockImplementation((p: string) => 'enc(' + p + ')'), decrypt: jest.fn(), configured: true };
  // evt-4c reads Azure through a port; this suite is about the registry, so the port is a stub that would
  // FAIL LOUDLY if a test in here ever reached it by accident.
  const prereqStub = { read: () => { throw new Error('prerequisite read not expected in this suite'); } };
  const svc = new EventSourcesService(registry as never, accounts as never, audit as never, crypto as never, prereqStub as never);
  return { svc, registry, accounts, audit, crypto, inserted };
}

describe('EventSourcesService.create — register an inbound channel (design §8.4)', () => {
  it('mints a 128-bit endpointId, returns the one-time secret ONCE, and NEVER returns secret material in the view', async () => {
    const h = harness();
    const res = await h.svc.create(ctx, { accountId: 'aeng', authMode: 'eventgrid-secret' });
    expect(res.source.endpointId).toMatch(/^es[0-9a-f]{32}$/); // 16 bytes hex = 128-bit
    expect(res.oneTimeSecret).toBeTruthy();
    expect(JSON.stringify(res.source)).not.toContain(res.oneTimeSecret!); // the view leaks no secret (T1)
    expect((res.source as unknown as Record<string, unknown>).ingestSecretEnc).toBeUndefined();
    expect(res.source.webhookPath).toBe(`/ingest/azure/${res.source.endpointId}`);
  });

  it('persists the secret ENCRYPTED (never plaintext) and audits the creation', async () => {
    const h = harness();
    const res = await h.svc.create(ctx, { accountId: 'aeng', authMode: 'eventgrid-secret' });
    const stored = h.inserted[0] as { ingestSecretEnc: string };
    expect(stored.ingestSecretEnc).toContain('enc('); // encrypted at rest
    expect(stored.ingestSecretEnc).not.toBe(res.oneTimeSecret);
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'event-source-created' }));
  });

  it('an eventgrid-entra source exposes NO shared secret (oneTimeSecret is null)', async () => {
    const h = harness();
    const res = await h.svc.create(ctx, { accountId: 'aeng', authMode: 'eventgrid-entra' });
    expect(res.oneTimeSecret).toBeNull();
  });

  it('binds the source subscription to the ACCOUNT, never to caller input (T3)', async () => {
    const h = harness();
    const res = await h.svc.create(ctx, { accountId: 'aeng', authMode: 'eventgrid-secret' });
    expect(res.source.subscriptionId).toBe('sub-1'); // from the account, not from the request
  });

  it('persists and returns both accepted Azure subscription names so each validation can pass', async () => {
    const h = harness();
    const res = await h.svc.create(ctx, {
      accountId: 'aeng', authMode: 'eventgrid-secret',
      expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'],
    });
    expect(h.inserted[0]).toMatchObject({ expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'] });
    expect(res.source).toMatchObject({ expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'] });
  });

  it('rejects malformed additional names before creating a source', async () => {
    const h = harness();
    await expect(h.svc.create(ctx, {
      accountId: 'aeng', authMode: 'eventgrid-secret', expectedSubscriptionNames: ['spot-health', '../other'],
    })).rejects.toBeInstanceOf(BadRequestException);
    expect(h.registry.insert).not.toHaveBeenCalled();
  });

  it('rejects a create for an account NOT in this org → 400, nothing inserted (cross-org defense, T3)', async () => {
    const h = harness({ account: null });
    await expect(h.svc.create(ctx, { accountId: 'aFOREIGN', authMode: 'eventgrid-secret' }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(h.registry.insert).not.toHaveBeenCalled();
  });

  it('rejects an invalid authMode → 400 (boundary)', async () => {
    const h = harness();
    await expect(h.svc.create(ctx, { accountId: 'aeng', authMode: 'totally-invalid' as never }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('EventSourcesService.rotateKey — zero-downtime secret rotation (§6.4)', () => {
  it('rotates and returns a NEW one-time secret; audits the rotation', async () => {
    const h = harness({ existing: { _id: 'esX', orgId: 'oeng', authMode: 'eventgrid-secret', ingestSecretEnc: 'enc(old)' } });
    const res = await h.svc.rotateKey(ctx, 'esX');
    expect(res.oneTimeSecret).toBeTruthy();
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'event-source-rotated' }));
  });

  it('a cross-org / unknown endpoint → 404 (no leak), no rotation', async () => {
    const h = harness({ existing: { _id: 'esX', orgId: 'oOTHER', authMode: 'eventgrid-secret' } });
    await expect(h.svc.rotateKey(ctx, 'esX')).rejects.toBeInstanceOf(NotFoundException);
    expect(h.registry.rotateSecret).not.toHaveBeenCalled();
  });

  it('rotating an eventgrid-entra source (no shared secret) → 400', async () => {
    const h = harness({ existing: { _id: 'esX', orgId: 'oeng', authMode: 'eventgrid-entra' } });
    await expect(h.svc.rotateKey(ctx, 'esX')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('EventSourcesService.disable — fail-closed offboarding', () => {
  it('disables a source and audits it', async () => {
    const h = harness({ existing: { _id: 'esX', orgId: 'oeng', authMode: 'eventgrid-secret' } });
    const view = await h.svc.disable(ctx, 'esX');
    expect(view.status).toBe('disabled');
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'event-source-disabled' }));
  });

  it('a cross-org / unknown endpoint → 404 (no leak), no status change', async () => {
    const h = harness({ existing: { _id: 'esX', orgId: 'oOTHER', authMode: 'eventgrid-secret' } });
    await expect(h.svc.disable(ctx, 'esX')).rejects.toBeInstanceOf(NotFoundException);
    expect(h.registry.setStatus).not.toHaveBeenCalled();
  });
});

describe('create DERIVES the provider — the client cannot supply one (§5.1 — 2026-08-31)', () => {
  /**
   * `provider` used to be a required request field, accepted from the caller and stored verbatim while the next
   * lines read the account's AZURE identity to build the credential. A source could therefore claim `aws` and be
   * an Azure one — accepted without complaint and unusable forever.
   *
   * The first fix refused the impossible values. That stopped the harm and left the contract still saying the
   * client owned the field, which is incoherent with "derived"; the review said so and it left the request
   * entirely. The strongest half of this is not a test at all: `CreateEventSourceSpec` has no `provider`, so a
   * caller supplying one does not compile. What a test can add is that the value actually written is the derived
   * one, and that it reaches the audit trail rather than being invented at the storage layer.
   */
  it('derives from the ACCOUNT, so the deferred migration switches it over with no action from anyone', () => {
    /**
     * The first version assigned a constant and promised in a comment that it would become `account.provider`
     * when the deferred `AccountDoc` v2 fields land. A comment is not a mechanism: a constant survives quietly
     * past the day it stopped being true (review, 2026-08-31). Both branches are covered NOW, so the future one
     * is not hypothetical — it is tested code waiting for data.
     */
    // A well-formed tenant, because that is what proves it: a v1 doc is Azure by carrying a real Azure tenant.
    expect(deriveEventSourceProvider({ azureTenantId: '3f2c1b8a-9d41-4e7f-b6a2-5c8e0d13a947' } as never)).toBe('azure');
    expect(deriveEventSourceProvider({ provider: 'gcp' } as never)).toBe('gcp');      // v2: whatever it records
  });

  it('…and REFUSES to guess when the document proves neither', () => {
    /**
     * The reviewer's last finding, and the type could never have closed it: `provider` is optional, so a
     * partially-migrated AWS account that failed to record one is representable and would have read as Azure —
     * silently mis-attributing somebody else's cloud. Absence means Azure only while the document ALSO carries
     * an Azure tenant, which is evidence already in the record rather than a version discriminator invented for
     * a migration nobody has specified.
     */
    expect(() => deriveEventSourceProvider({} as never)).toThrow(/neither a provider nor a/);
    for (const tenant of ['', '   ', 'not-a-guid', '3f2c1b8a-9d41-4e7f-b6a2']) {
      // SHAPE, not truthiness: `'   '` is a truthy string and proves nothing about the account being Azure.
      expect(() => deriveEventSourceProvider({ azureTenantId: tenant } as never)).toThrow(/neither/);
    }
  });

  it('…as a DOMAIN error, leaving the status code to the layer that speaks HTTP', () => {
    /**
     * Two separate points, and my first version conflated them. The classification is right — the caller sent a
     * valid request and the server found its own persisted state inconsistent, so a 400 would tell a customer to
     * fix something they cannot see. But throwing an HTTP-framework exception out of a transport-independent
     * derivation is layer leakage: the same function is reachable from a worker or a CLI, neither of which has a
     * status code (review, 2026-08-31). The route maps this to a 500; the derivation does not know that.
     */
    expect(() => deriveEventSourceProvider({} as never)).toThrow(InconsistentAccountStateError);
    expect(() => deriveEventSourceProvider({} as never)).not.toThrow(HttpException);
  });

  it('stamps the derived provider on the stored source and on the audit row', async () => {
    const { svc, registry, audit } = harness();
    await svc.create(ctx, { accountId: 'a1', authMode: 'eventgrid-secret' } as never);
    expect(registry.insert).toHaveBeenCalledWith(expect.objectContaining({ provider: 'azure' }));
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ detail: 'azure/eventgrid-secret' }));
  });
});
