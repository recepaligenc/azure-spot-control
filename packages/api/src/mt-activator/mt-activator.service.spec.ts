import { BoxActivityRegistry } from '../org/mt-vms/box-activity-registry';
import { MtActivatorService, type ActivatorIdentityProvider, type WakeIngressRequest } from './mt-activator.service';
import { InProcessWakeEvents } from './wake-events';
import { WakeBudget } from './wake-budget';
import { WakeError } from './wake-error';
import { signActivatorToken, type ActivatorKeyRecord, type ActivatorTokenClaims } from './activator-token';
import { TAG } from '../azure/vm-tags';
import type { OrgContext } from '../org/org.service';
import type { ManagedBoxV1, PowerControlV1, ProviderSeamFactory } from '../providers/provider-seam';
import { armIdToLocator } from '../providers/azure/azure-locator';
import { AzurePowerError } from '../providers/azure/azure-power-control';
import { classifyAzureError, safeAzureMessage } from '../azure/azure-error';

const NONCE = 'n' + 'a'.repeat(24);
const NOW = 1_700_000_000_000; // ms
// The key ROW's {orgId, accountId} are the authority the verifier rebinds the token's tenant claims to — they MUST
// match the claims `oeng`/`a1` below, else every wakeIngress test would now (correctly) hit scope_mismatch.
const KEY: ActivatorKeyRecord = { kid: 'k1', orgId: 'oeng', accountId: 'a1', secret: 'connector-secret-aaaaaaaaaaaaaaaa', enabled: true, revocationEpoch: 1 };
const HOST = 'box-foo.acme.dev';
// A well-formed ARM VM id whose subscription EQUALS the account scope (`s1`) and whose rg/name are `spot-rg`/`box-foo`
// (matching VM.resourceGroup/VM.name) — so the Step-4 seam fake parses {rg,name} from it with the SAME grammar
// (`armIdToLocator`) the real Azure adapter uses, and the underlying `compute.*('spot-rg','box-foo')` assertions hold.
const BOX_ID = '/subscriptions/s1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box-foo';

const claims = (over: Partial<ActivatorTokenClaims> = {}): ActivatorTokenClaims => ({
  orgId: 'oeng', accountId: 'a1', kid: 'k1', jti: 'jti-' + Math.random().toString(36).slice(2), iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 120, revocationEpoch: 1, ...over,
});
const tokenFor = (over: Partial<ActivatorTokenClaims> = {}, secret = KEY.secret) => signActivatorToken(claims(over), secret);

const VM = {
  _id: 'vm-1', orgId: 'oeng', accountId: 'a1', azureId: BOX_ID, name: 'box-foo', resourceGroup: 'spot-rg', region: 'eastus',
  size: 'Standard_F4s_v2', priority: 'spot', maxPrice: -1, powerState: 'deallocated', desiredState: null, project: null,
  tagsJson: {}, lastSeenAt: new Date(NOW), maxPriceNull: null,
};
const ACCOUNT = { _id: 'a1', orgId: 'oeng', name: 'prod', subscriptionId: 's1', azureTenantId: 't1', source: 'sp-secret', isDefault: true, spOrgNonce: NONCE, createdAt: new Date(), wifConfig: { vnetCidrs: ['10.4.0.0/16'] } };
const BINDING = { _id: HOST, orgId: 'oeng', boxAzureId: BOX_ID, accountId: 'a1', upstream: { scheme: 'https' as const, addr: '10.4.2.7', port: 8443 }, registryVersion: 3, signatureKid: 'k1', sourceDomainId: 'd1', enabled: true };
// The SECRETLESS seam ref the POWER slice mints (`accountRefFromAccountDoc(ctx, ACCOUNT)`) — what the seam forwards to
// the unchanged `compute.casOverrideTag`/`start` (the credential is minted+attached INSIDE the real adapter; here the
// fake forwards the secretless ref so the characterization pins it). Non-secret identity ONLY — NEVER the secret (§5.3).
const SEAM_REF = { provider: 'azure', accountScopeId: 's1', orgScopeId: 'oeng', accountRecordId: 'a1', azureTenantId: 't1', azureSpClientId: undefined, azureScopeRg: null, secretExpiresAt: null };

/**
 * The fake provider seam (Step-4 rewire): `forContext(ctx)` returns the same ctx-bound `power` slice the real
 * AzureSeamFactory does, but each POWER method DELEGATES to the test's `compute` spies — so the existing assertions
 * (the live re-gate value + the override-tag/start call args) pin the SAME underlying Azure calls through the seam
 * path (the call-equivalence characterization). It replicates the real Azure adapter FAITHFULLY: `getManagedBox`
 * parses {rg,name} from the canonical ARM `loc.resourceId`, delegates to `compute.getManagedVm`, and returns
 * `resourceId = vm.azureId` (the LIVE id per BLOCKER #1, NOT the echoed request id); `start`/`casOverrideTag` forward
 * to the unchanged `compute.start`/`compute.casOverrideTag` with the ARM-parsed {rg,name}; and — CRITICALLY for the
 * §3 error-category preservation — `start` wraps a raw thrown error in `AzurePowerError(classifyAzureError(err), …)`
 * with the message SANITIZED, exactly as the real adapter does, so the typed `err.category` is what reaches
 * `classifyWakeBlock` (proving the distinct spot block class survives the seam, never re-parsed from the safe message).
 */
function makeSeams(compute: {
  getManagedVm: jest.Mock; casOverrideTag: jest.Mock; start: jest.Mock; deallocate: jest.Mock;
}): ProviderSeamFactory<OrgContext> {
  const power: PowerControlV1 = {
    async getManagedBox(ref, loc): Promise<ManagedBoxV1 | null> {
      const parsed = armIdToLocator(loc.resourceId);
      if (!parsed) throw new AzurePowerError('malformed_id', 'getManagedBox', 'Box id is not a well-formed Azure VM resource id');
      if (loc.name && loc.name !== parsed.name) throw new AzurePowerError('malformed_id', 'getManagedBox', 'Locator name contradicts the canonical ARM id');
      const vm = await compute.getManagedVm(ref, parsed.resourceGroup, parsed.name);
      if (!vm) return null;
      return {
        resourceId: vm.azureId, // the LIVE box's own id (BLOCKER #1) — NOT the echoed loc.resourceId
        powerState: vm.powerState ?? 'unknown',
        priority: vm.priority === 'spot' ? 'spot' : 'regular',
        rootDeviceType: 'managed-disk',
        tags: vm.tags,
      };
    },
    async start(ref, loc): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!;
      try {
        await compute.start(ref, parsed.resourceGroup, parsed.name);
      } catch (err) {
        // the adapter maps the raw SDK error → a typed AzurePowerError with a SANITIZED message (§3) — the typed
        // `category` is the authoritative classification `classifyWakeBlock`/`classifyProviderError` must read.
        throw new AzurePowerError(classifyAzureError(err), 'start', safeAzureMessage(err));
      }
    },
    async stop(ref, loc): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!;
      await compute.deallocate(ref, parsed.resourceGroup, parsed.name);
    },
    async casOverrideTag(ref, loc, expectActionId, next): Promise<{ written: boolean }> {
      const parsed = armIdToLocator(loc.resourceId)!;
      return compute.casOverrideTag(ref, parsed.resourceGroup, parsed.name, expectActionId, next);
    },
    // the activator never sets a schedule through the seam (it wakes boxes) — a loud stub documents that.
    async setScheduleTag(): Promise<void> { throw new Error('mt-activator never sets a schedule through the seam'); },
    // W4 OBO delegated per-user methods — the activator is a background wake path, never a user-delegated op (T7).
    async startAsUser(): Promise<void> { throw new Error('mt-activator never performs a delegated user op'); },
    async stopAsUser(): Promise<void> { throw new Error('mt-activator never performs a delegated user op'); },
    async casOverrideTagAsUser(): Promise<{ written: boolean }> { throw new Error('mt-activator never performs a delegated user tag write'); },
  };
  return {
    forContext: () => ({
      power,
      cost: { managedSliceMtd: jest.fn(), accountTotalMtd: jest.fn(), accountTotalForOrgMtd: jest.fn() },
      identity: { credentialFor: jest.fn(), checkSession: jest.fn() },
      inventory: { listManagedBoxes: jest.fn() },
    }),
  };
}

function harness(over: {
  vm?: Record<string, unknown> | null; account?: Record<string, unknown> | null; binding?: Record<string, unknown> | null;
  latestVersion?: number; orgActive?: boolean; key?: ActivatorKeyRecord | null; managed?: Record<string, unknown> | null;
  startThrows?: unknown; openIntent?: Record<string, unknown> | null; budget?: WakeBudget;
  settingsRepo?: { load: jest.Mock };
} = {}) {
  const vmDoc = 'vm' in over ? over.vm : VM;
  const vms = {
    get: jest.fn().mockResolvedValue(vmDoc),
    getByAzureId: jest.fn().mockResolvedValue(vmDoc),
  };
  const accounts = { get: jest.fn().mockResolvedValue('account' in over ? over.account : ACCOUNT) };
  const auditRows: Array<{ action: string; vmAzureId?: string }> = [];
  const audit = { append: jest.fn(async (_ctx, e) => { auditRows.push(e); return e; }) };
  // The underlying unchanged AzureComputeService spies the Step-4 seam fake delegates to (so the SAME calls + args are
  // pinned through the seam path — the call-equivalence characterization). `getManagedVm` returns the live VM the
  // re-gate reads; `casOverrideTag`/`start` are what the wake override + ARM start ultimately reach.
  const compute = {
    getManagedVm: jest.fn().mockResolvedValue('managed' in over ? over.managed : { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: BOX_ID, priority: 'spot' }),
    casOverrideTag: jest.fn().mockResolvedValue({ written: true }),
    deallocate: jest.fn(),
    start: jest.fn(async () => { if ('startThrows' in over) throw over.startThrows; }),
  };
  const seams = makeSeams(compute);
  const intents = {
    findOpenByDedupeKey: jest.fn().mockResolvedValue('openIntent' in over ? over.openIntent : null),
    insertRequested: jest.fn(async (_ctx, d) => ({ _id: 'i1', state: 'requested', blockClass: null, requestedAt: new Date(NOW), lastTransitionAt: new Date(NOW), joinedRequestCount: 0, ...d })),
    transition: jest.fn(),
    incrementJoin: jest.fn(),
    findByWakeRequestId: jest.fn().mockResolvedValue(null),
    listExpired: jest.fn().mockResolvedValue([]),
  };
  const registry = {
    getByHost: jest.fn().mockResolvedValue('binding' in over ? over.binding : BINDING),
    latestRegistryVersion: jest.fn().mockResolvedValue(over.latestVersion ?? 3),
  };
  const budget = over.budget ?? new WakeBudget({ perAccountPerMin: 100, perHostPerMin: 100, perBoxPerHour: 100 });
  const events = new InProcessWakeEvents();
  const identity: ActivatorIdentityProvider = {
    keyForKid: jest.fn(async (kid: string) => ('key' in over ? over.key ?? null : kid === 'k1' ? KEY : null)),
    seenJti: jest.fn().mockReturnValue(false),
    orgActive: jest.fn(async () => over.orgActive ?? true),
  };
  const boxActivity = new BoxActivityRegistry(); // LIFE-1: the shared in-process box registry
  const svc = new MtActivatorService(
    vms as never, accounts as never, audit as never,
    intents as never, registry as never, budget, events, identity, seams, boxActivity, undefined, over.settingsRepo as never,
  );
  return { svc, vms, accounts, audit, auditRows, compute, seams, intents, registry, budget, events, identity, accountRef: SEAM_REF, boxActivity };
}

const ingress = (token: string, over: Partial<WakeIngressRequest> = {}): WakeIngressRequest => ({
  token, host: HOST, registryVersion: 3, probe: { backendUp: false, lastProbeMs: 50 }, correlationId: 'cid-1', nowMs: NOW, ...over,
});

const ctx: OrgContext = { userId: 'u-op', orgId: 'oeng', role: 'operator', subtreeIds: ['oeng'] };

// ================================================================================================================
// HAPPY PATH — the ONE authenticated hot path wakes a sleeping box exactly once.
// ================================================================================================================
describe('MtActivatorService.wakeIngress — happy path (§3.1/§4)', () => {
  it('a valid token + registered host + sleeping box → starting, ONE override write + ONE start, audited + events emitted', async () => {
    const h = harness();
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('starting');
    expect(r.box.azureId).toBe(BOX_ID);
    expect(r.correlationId).toBe('cid-1');
    expect(h.compute.casOverrideTag).toHaveBeenCalledTimes(1);
    expect(h.compute.casOverrideTag).toHaveBeenCalledWith(h.accountRef, 'spot-rg', 'box-foo', null, expect.objectContaining({ [TAG.manualOverride]: 'run' }));
    expect(h.compute.start).toHaveBeenCalledTimes(1);
    expect(h.auditRows.map((a) => a.action)).toEqual(expect.arrayContaining(['wake-requested', 'wake-started']));
    const types = h.events.drain().map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['wake.requested.v1', 'wake.started.v1']));
  });

  it('the override meta tag carries the §2.1 actionId + provenance (so expiry can CAS-undo only its own wake)', async () => {
    const h = harness();
    await h.svc.wakeIngress(ingress(tokenFor()));
    const metaArg = (h.compute.casOverrideTag.mock.calls[0][4] as Record<string, string>)[TAG.manualOverrideMeta];
    const meta = JSON.parse(metaArg);
    expect(meta).toMatchObject({ source: 'activator' });
    expect(typeof meta.actionId).toBe('string');
  });

  it('a wake whose override LOST to a concurrently-written fresher action → failed, NO start (codex 2026-07-23 F1: never act against the newest intent)', async () => {
    const h = harness();
    h.compute.casOverrideTag.mockResolvedValueOnce({ written: false });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(r.reason).toMatch(/superseded|newer power action/i);
    expect(h.compute.start).not.toHaveBeenCalled(); // the fresher action drives the VM, not this wake
  });

  // OVERRIDE=NONE (2026-10-27): the provisioner writes a BOUNDED `until` with `manualOverride=run`. The worker ignores
  // the tag once `until` has passed, so the wake must too — otherwise it sees 'run', skips the write, and starts a box
  // the worker then stops again on its next tick.
  it('a box tagged run whose bounded until has PASSED and is deallocated → the wake WRITES the override again, then starts', async () => {
    const past = new Date(NOW - 15 * 60_000).toISOString();
    const h = harness({ vm: { ...VM, tagsJson: { [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: past } } });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('starting');
    expect(h.compute.casOverrideTag).toHaveBeenCalledTimes(1);
    expect(h.compute.casOverrideTag).toHaveBeenCalledWith(h.accountRef, 'spot-rg', 'box-foo', null, expect.objectContaining({ [TAG.manualOverride]: 'run' }));
    expect(h.compute.start).toHaveBeenCalledTimes(1);
  });

  // OVERRIDE=NONE (P-13/P-17): the wake override on a SCHEDULED box is bounded to the next scheduled close, so a wake
  // never turns a scheduled box into a sticky one; without a schedule it stays sticky ('').
  // NOW = Tue 2023-11-14T22:13:20Z; London is on GMT, window 08:00-20:00 daily → next close = Wed 2023-11-15T20:00:00Z.
  const SCHEDULE_TAGS = { [TAG.scheduleEnabled]: 'true', [TAG.openUk]: '08:00', [TAG.closeUk]: '20:00', [TAG.days]: '1,2,3,4,5,6,7', [TAG.scheduleTz]: 'Europe/London' };

  it('a wake on a SCHEDULED box writes manualOverrideUntil = the next scheduled close (not sticky)', async () => {
    const past = new Date(NOW - 15 * 60_000).toISOString();
    const h = harness({ vm: { ...VM, tagsJson: { ...SCHEDULE_TAGS, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: past } } });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('starting');
    expect(h.compute.casOverrideTag).toHaveBeenCalledTimes(1);
    const written = h.compute.casOverrideTag.mock.calls[0][4] as Record<string, string>;
    expect(written[TAG.manualOverrideUntil]).not.toBe('');
    expect(Date.parse(written[TAG.manualOverrideUntil])).toBe(Date.parse('2023-11-15T20:00:00Z'));
  });

  // OVERRIDE=NONE zone chain (activator-org-tz): box tag → ORG default → deployment default, as the worker resolves it.
  // NOW = Wed 2023-11-15T01:13:20 Istanbul (UTC+3); window 08:00-20:00 → next close = 2023-11-15T20:00+03:00 = 17:00Z.
  const { [TAG.scheduleTz]: _ownTz, ...NO_TZ_TAGS } = SCHEDULE_TAGS;
  const past = () => new Date(NOW - 15 * 60_000).toISOString();
  const untilFor = (h: ReturnType<typeof harness>) => (h.compute.casOverrideTag.mock.calls[0][4] as Record<string, string>)[TAG.manualOverrideUntil];

  // FIRSTRUN=MIN-30-MIN (owner, 2026-10-27): a wake 15 minutes before the close runs to the NEXT day's close.
  it('a wake at 17:45 (close 18:00) writes the NEXT day\'s close, not the one 15 minutes away', async () => {
    const wakeAt = Date.parse('2023-11-14T17:45:00Z'); // Tue 17:45 London (GMT)
    const tags = { ...SCHEDULE_TAGS, [TAG.closeUk]: '18:00', [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: new Date(wakeAt - 15 * 60_000).toISOString() };
    const h = harness({ vm: { ...VM, tagsJson: tags } });
    const r = await h.svc.wakeIngress(ingress(tokenFor({ iat: Math.floor(wakeAt / 1000), exp: Math.floor(wakeAt / 1000) + 120 }), { nowMs: wakeAt }));
    expect(r.state).toBe('starting');
    expect(Date.parse(untilFor(h))).toBe(Date.parse('2023-11-15T18:00:00Z'));
  });

  describe('wake override zone chain', () => {
    const prevTz = process.env.SCHEDULE_TZ;
    beforeEach(() => { process.env.SCHEDULE_TZ = 'Europe/London'; });
    afterEach(() => { if (prevTz === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = prevTz; });

    it('a box WITHOUT a tz tag is bounded at the ORG default zone close (Istanbul), not the deployment zone (London)', async () => {
      const settingsRepo = { load: jest.fn().mockResolvedValue({ scheduleTzDefault: 'Europe/Istanbul' }) };
      const h = harness({ vm: { ...VM, tagsJson: { ...NO_TZ_TAGS, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: past() } }, settingsRepo });
      await h.svc.wakeIngress(ingress(tokenFor()));
      expect(settingsRepo.load).toHaveBeenCalledTimes(1); // resolved ONCE per wake
      expect(Date.parse(untilFor(h))).toBe(Date.parse('2023-11-15T17:00:00Z'));
    });

    it('a settings load FAILURE falls back to the deployment zone (London close) and the wake still starts', async () => {
      const settingsRepo = { load: jest.fn().mockRejectedValue(new Error('mongo blip')) };
      const h = harness({ vm: { ...VM, tagsJson: { ...NO_TZ_TAGS, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: past() } }, settingsRepo });
      const r = await h.svc.wakeIngress(ingress(tokenFor()));
      expect(r.state).toBe('starting');
      expect(Date.parse(untilFor(h))).toBe(Date.parse('2023-11-15T20:00:00Z'));
    });

    it('a box WITH its own tz tag ignores the org default (London tag wins over Istanbul org default)', async () => {
      const settingsRepo = { load: jest.fn().mockResolvedValue({ scheduleTzDefault: 'Europe/Istanbul' }) };
      const h = harness({ vm: { ...VM, tagsJson: { ...SCHEDULE_TAGS, [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: past() } }, settingsRepo });
      await h.svc.wakeIngress(ingress(tokenFor()));
      expect(Date.parse(untilFor(h))).toBe(Date.parse('2023-11-15T20:00:00Z'));
    });
  });

  it('a wake on a box with NO schedule writes a sticky (empty) manualOverrideUntil', async () => {
    const past = new Date(NOW - 15 * 60_000).toISOString();
    const h = harness({ vm: { ...VM, tagsJson: { [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: past } } });
    await h.svc.wakeIngress(ingress(tokenFor()));
    expect((h.compute.casOverrideTag.mock.calls[0][4] as Record<string, string>)[TAG.manualOverrideUntil]).toBe('');
  });

  it('a box tagged run whose bounded until is still in the FUTURE keeps the override: NO second write, start only', async () => {
    const future = new Date(NOW + 15 * 60_000).toISOString();
    const h = harness({ vm: { ...VM, tagsJson: { [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: future } } });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('starting');
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).toHaveBeenCalledTimes(1);
  });

  it('an already-running + healthy box → ready, NO override write, NO start (idempotent §4)', async () => {
    const h = harness({ vm: { ...VM, powerState: 'running' } });
    const r = await h.svc.wakeIngress(ingress(tokenFor(), { probe: { backendUp: true, lastProbeMs: 10 } }));
    expect(r.state).toBe('ready');
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
  });
});

// ================================================================================================================
// §2.2 — spot block classes are DISTINCT, never collapsed. One audit row + operator action per class.
// ================================================================================================================
describe('MtActivatorService.wakeIngress — spot block classification (§2.2, never collapsed)', () => {
  const cases: Array<[unknown, string, string]> = [
    [new Error('Allocation failed: no capacity'), 'capacity', 'wake-blocked:capacity'],
    [Object.assign(new Error('QuotaExceeded'), { code: 'QuotaExceeded' }), 'quota', 'wake-blocked:quota'],
    [new Error('OverbudgetException: exceeds the max price you set'), 'spot_price_too_low', 'wake-blocked:spot_price_too_low'],
    [new Error('SkuNotAvailable: not available in location'), 'sku_region_unavailable', 'wake-blocked:sku_region_unavailable'],
  ];
  it.each(cases)('a %p start error → blocked with the DISTINCT class %p and its own audit row %p', async (thrown, cls, auditAction) => {
    const h = harness({ startThrows: thrown });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('blocked');
    expect(r.blockClass).toBe(cls);
    expect(r.operatorAction).toBeTruthy();
    expect(h.auditRows.map((a) => a.action)).toContain(auditAction); // per-class row, NOT a single wake-capacity-blocked
    expect(h.events.drain().some((e) => e.type === 'wake.blocked.v1' && (e.payload as { class: string }).class === cls)).toBe(true);
  });

  it('an UNCLASSIFIED ARM error → failed (never a fake spot class)', async () => {
    const h = harness({ startThrows: Object.assign(new Error('forbidden'), { statusCode: 403 }) });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(r.blockClass).toBeUndefined();
  });
});

// ================================================================================================================
// §4.1 — dedupe: concurrent cold hits collapse to ONE start; joiners reconcile, never a second start.
// ================================================================================================================
describe('MtActivatorService.wakeIngress — dedupe (§4.1 one open wake per box)', () => {
  it('a second hit while a wake is OPEN joins it → NO new override write, NO new start, wake-deduped audited', async () => {
    const open = { _id: 'i1', dedupeKey: 'oeng:' + BOX_ID, state: 'starting', blockClass: null, joinedRequestCount: 0, correlationId: 'cid-0', host: HOST, requestedBy: 'system' };
    const h = harness({ openIntent: open });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('starting');
    expect(r.joinedRequestCount).toBe(1);
    expect(h.intents.incrementJoin).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), 'i1');
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
    expect(h.auditRows.map((a) => a.action)).toContain('wake-deduped');
  });

  it('a joiner that finds the box already running returns ready (no new start)', async () => {
    const open = { _id: 'i1', dedupeKey: 'oeng:' + BOX_ID, state: 'starting', blockClass: null, joinedRequestCount: 2, correlationId: 'c', host: HOST, requestedBy: 'system' };
    const h = harness({ openIntent: open, vm: { ...VM, powerState: 'running' } });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('ready');
    expect(h.compute.start).not.toHaveBeenCalled();
  });

  it('a lost unique-index insert race (E11000) joins the now-existing open wake (idempotent)', async () => {
    const h = harness();
    h.intents.findOpenByDedupeKey
      .mockResolvedValueOnce(null) // first check: none
      .mockResolvedValueOnce({ _id: 'i9', dedupeKey: 'oeng:' + BOX_ID, state: 'starting', blockClass: null, joinedRequestCount: 0, correlationId: 'c', host: HOST, requestedBy: 'system' });
    h.intents.insertRequested.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('starting');
    expect(h.compute.start).not.toHaveBeenCalled();
    expect(h.intents.incrementJoin).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), 'i9');
  });
});

// ================================================================================================================
// §5.5 NEGATIVE-SECURITY MATRIX — each asserts the failure category AND no side effect (no start/override/audit-of-success).
// ================================================================================================================
describe('MtActivatorService.wakeIngress — negative security (§5.5; every case: NO side effect)', () => {
  const assertNoSideEffect = (h: ReturnType<typeof harness>) => {
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
    expect(h.auditRows.find((a) => a.action === 'wake-started')).toBeUndefined();
  };

  it('forged token (wrong signature) → activator_unauthorized (401), no side effect', async () => {
    const h = harness();
    await expect(h.svc.wakeIngress(ingress(tokenFor({}, 'attacker-secret-zzzzzzzzzzzzzzzz')))).rejects.toMatchObject({ category: 'activator_unauthorized' });
    assertNoSideEffect(h);
  });

  it('expired token → activator_unauthorized (401), no side effect', async () => {
    const h = harness();
    await expect(h.svc.wakeIngress(ingress(tokenFor({ exp: Math.floor(NOW / 1000) - 1 })))).rejects.toMatchObject({ category: 'activator_unauthorized' });
    assertNoSideEffect(h);
  });

  it('unknown/disabled kid → token_revoked (401), no orgStore entry, no side effect', async () => {
    const h = harness({ key: { ...KEY, enabled: false } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'token_revoked' });
    assertNoSideEffect(h);
  });

  it('replayed jti inside the window → token_replayed (401), no side effect', async () => {
    const h = harness();
    (h.identity.seenJti as jest.Mock).mockReturnValue(true);
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'token_replayed' });
    assertNoSideEffect(h);
  });

  it('revocationEpoch behind the key epoch → token_revoked (401), no side effect', async () => {
    const h = harness({ key: { ...KEY, revocationEpoch: 5 } });
    await expect(h.svc.wakeIngress(ingress(tokenFor({ revocationEpoch: 1 })))).rejects.toMatchObject({ category: 'token_revoked' });
    assertNoSideEffect(h);
  });

  it('SUSPENDED org → org_suspended (403), never enters the org collections, no side effect', async () => {
    const h = harness({ orgActive: false });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'org_suspended' });
    expect(h.accounts.get).not.toHaveBeenCalled(); // never entered orgStore.for()
    assertNoSideEffect(h);
  });

  it('account not in the org / disabled → account_disabled (403), no side effect', async () => {
    const h = harness({ account: null });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'account_disabled' });
    assertNoSideEffect(h);
  });

  it('UNREGISTERED host → host_unregistered (403), resolved server-side, no cloud action', async () => {
    const h = harness({ binding: null });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'host_unregistered' });
    assertNoSideEffect(h);
  });

  it('CONFUSED DEPUTY — host binding for a DIFFERENT account than the token → binding_mismatch (409), no start', async () => {
    const h = harness({ binding: { ...BINDING, accountId: 'a2' } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'binding_mismatch' });
    assertNoSideEffect(h);
  });

  it('CROSS-ORG WIDENED TOKEN — a stolen connector secret signing a DIFFERENT orgId → 401, NEVER enters another org', async () => {
    // The BLOCKER: the MVP HMAC primitive is symmetric, so holding org A's connector secret an attacker can sign a
    // token claiming orgId='victim-org'. The activator_keys ROW binds kid 'k1' to org 'oeng'/account 'a1', so the
    // verifier REBINDS the token's tenant claims to the row → scope_mismatch → the generic activator_unauthorized
    // (401, no existence/binding oracle). The org is NEVER entered: accounts.get is never called, nothing written.
    const h = harness();
    const widened = tokenFor({ orgId: 'victim-org' }); // signed with the LEGIT secret, but a foreign org claim
    await expect(h.svc.wakeIngress(ingress(widened))).rejects.toMatchObject({ category: 'activator_unauthorized' });
    expect(h.accounts.get).not.toHaveBeenCalled(); // never reached orgStore.for(victim-org) — auth fails first (step B)
    assertNoSideEffect(h);
  });

  it('CROSS-ACCOUNT WIDENED TOKEN — same org but a foreign accountId than the key row → 401, no side effect', async () => {
    const h = harness();
    const widened = tokenFor({ accountId: 'victim-account' });
    await expect(h.svc.wakeIngress(ingress(widened))).rejects.toMatchObject({ category: 'activator_unauthorized' });
    expect(h.accounts.get).not.toHaveBeenCalled();
    assertNoSideEffect(h);
  });

  it('FUTURE-EPOCH SURVIVOR — a self-signed token claiming a FUTURE revocationEpoch is revoked (exact-match, not `<`)', async () => {
    // The old `claims.epoch < key.epoch` check let a compromised-secret token claim epoch 999 and survive bumps.
    const h = harness({ key: { ...KEY, revocationEpoch: 5 } });
    await expect(h.svc.wakeIngress(ingress(tokenFor({ revocationEpoch: 999 })))).rejects.toMatchObject({ category: 'token_revoked' });
    assertNoSideEffect(h);
  });

  it('CROSS-ORG host — a host bound to org B never resolves under org A token (binding lookup is org-scoped → 403)', async () => {
    // org A token, but the org-scoped registry has no such host (it lives in org B's collection) → host_unregistered.
    const h = harness({ binding: null });
    await expect(h.svc.wakeIngress(ingress(tokenFor({ orgId: 'oeng', accountId: 'a1' })))).rejects.toMatchObject({ category: 'host_unregistered' });
    assertNoSideEffect(h);
  });

  it('STALE registry version → registry_stale (403 re-pull), no cloud action', async () => {
    const h = harness({ latestVersion: 9 });
    await expect(h.svc.wakeIngress(ingress(tokenFor(), { registryVersion: 3 }))).rejects.toMatchObject({ category: 'registry_stale' });
    assertNoSideEffect(h);
  });

  it('SSRF — a binding whose upstream is the metadata endpoint 169.254.169.254 → upstream_blocked, no egress/start', async () => {
    const h = harness({ binding: { ...BINDING, upstream: { scheme: 'https', addr: '169.254.169.254', port: 8443 } } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'upstream_blocked' });
    assertNoSideEffect(h);
  });

  it('SSRF — a binding upstream in ANOTHER tenant range → upstream_blocked (cross-tenant), no start', async () => {
    const h = harness({ binding: { ...BINDING, upstream: { scheme: 'https', addr: '10.99.0.5', port: 8443 } } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'upstream_blocked' });
    assertNoSideEffect(h);
  });

  it('HOSTILE Host — duplicate Host header → rejected before any registry lookup, no side effect', async () => {
    const h = harness();
    await expect(h.svc.wakeIngress(ingress(tokenFor(), { host: [HOST, 'evil.example'] }))).rejects.toMatchObject({ category: 'sni_host_mismatch' });
    expect(h.identity.keyForKid).not.toHaveBeenCalled(); // canonicalization is the FIRST gate
    assertNoSideEffect(h);
  });

  it('HOSTILE Host — X-Forwarded-Host present → rejected (the activator is the edge), no side effect', async () => {
    const h = harness();
    await expect(h.svc.wakeIngress(ingress(tokenFor(), { forwardedHost: 'evil.example' }))).rejects.toMatchObject({ category: 'sni_host_mismatch' });
    assertNoSideEffect(h);
  });

  it('HOSTILE Host — SNI ≠ Host → rejected, no side effect', async () => {
    const h = harness();
    await expect(h.svc.wakeIngress(ingress(tokenFor(), { sni: 'evil.example' }))).rejects.toMatchObject({ category: 'sni_host_mismatch' });
    assertNoSideEffect(h);
  });

  it('INJECTION — a __proto__/control-char host → rejected at canonicalization, no collection created, no start', async () => {
    const h = harness();
    await expect(h.svc.wakeIngress(ingress(tokenFor(), { host: '__proto__.evil' }))).rejects.toMatchObject({ category: 'sni_host_mismatch' });
    await expect(h.svc.wakeIngress(ingress(tokenFor(), { host: 'bad\u0000host.example' }))).rejects.toMatchObject({ category: 'sni_host_mismatch' });
    assertNoSideEffect(h);
  });

  it('DoS / wake-storm — over the per-box budget → wake_budget_exceeded (429), no extra start', async () => {
    const budget = new WakeBudget({ perAccountPerMin: 100, perHostPerMin: 100, perBoxPerHour: 0 });
    const h = harness({ budget });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'wake_budget_exceeded' });
    assertNoSideEffect(h);
  });

  it('METADATA LEAK — an Azure auth error during start surfaces a SAFE reason, never raw SDK/credential text', async () => {
    const h = harness({ startThrows: Object.assign(new Error('AADSTS700016: secret abcd1234 invalid for client'), { statusCode: 401 }) });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(r.reason).not.toMatch(/abcd1234|AADSTS|secret/i); // sanitized via safeAzureMessage
  });

  it('IDENTITY GATE — a box whose live spotOrg tag is ANOTHER org → binding_mismatch (org gate), no side effect', async () => {
    const h = harness({ managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'b'.repeat(24) }, azureId: BOX_ID, priority: 'spot' } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'binding_mismatch' });
    assertNoSideEffect(h); // §5.5: no override write, no start, no audit-of-success (the gate fires before the tag write)
  });

  it('DRIFT — a live on-demand VM whose record says spot → binding_mismatch (refused), no side effect', async () => {
    const h = harness({ managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: BOX_ID, priority: 'ondemand' } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'binding_mismatch' });
    assertNoSideEffect(h);
  });

  /**
   * D10 = `ISLET` (2026-09-09). The test above kept passing through the change — it sets only the LIVE priority and
   * leaves the record's absent, so it now pins a DRIFT refusal rather than a spot-only rule. It therefore proves
   * nothing about the capability, which is why these exist.
   */
  it('ISLET — an on-demand VM whose record AGREES is woken (both spellings the record can hold)', async () => {
    for (const recorded of ['on-demand', 'ondemand']) {
      const h = harness({
        vm: { ...VM, priority: recorded },
        managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: BOX_ID, priority: 'regular' },
      });
      await expect(h.svc.wakeIngress(ingress(tokenFor()))).resolves.toBeDefined();
    }
  });

  it('ISLET — the REVERSE drift (record on-demand, live spot) is still refused, no side effect', async () => {
    const h = harness({
      vm: { ...VM, priority: 'on-demand' },
      managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: BOX_ID, priority: 'spot' },
    });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'binding_mismatch' });
    assertNoSideEffect(h);
  });

  it('ACCOUNT CREDENTIAL EXPIRED — an account whose runtime secret has expired → account_disabled (403), no side effect', async () => {
    // §3.1.1 step 5 (codex MAJOR): existence alone is not enough — an expired runtime credential must not keep waking.
    const h = harness({ account: { ...ACCOUNT, secretExpiresAt: new Date(NOW - 1) } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'account_disabled' });
    assertNoSideEffect(h);
  });

  it('SSRF — a binding upstream with NO account VNet ranges configured → upstream_blocked (fail-closed cross-tenant)', async () => {
    // §5.2 fail-closed (codex MAJOR): with no authoritative account VNet ranges, NO private addr is provably ours →
    // every upstream is cross-tenant, never the old fail-OPEN all-RFC1918 default.
    const h = harness({ account: { ...ACCOUNT, wifConfig: {} }, binding: { ...BINDING, upstream: { scheme: 'https', addr: '10.4.2.7', port: 8443 } } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'upstream_blocked' });
    assertNoSideEffect(h);
  });
});

// ================================================================================================================
// SEAM-REWIRE CHARACTERIZATION (seam-rewire-DESIGN Step 4 §2 + §5.5) — the auth/security gates fire BEFORE any seam
// call: a forged / cross-org / unregistered-host / SSRF / over-budget / hostile-host wake is refused and the provider
// seam is NEVER even ENTERED (no `forContext`, hence no getManagedBox / casOverrideTag / start), so there is provably
// NO override write and NO start. This is stronger than the existing per-spy `not.toHaveBeenCalled()` (which only
// proves the SPECIFIC cloud op did not run): it proves the gate short-circuits ahead of the seam boundary entirely.
//
// NOTE on ordering (behavior-PRESERVING): the §4.1 dedupe / §4.2 offline-replay folds run AFTER the live spotOrg/
// identity re-gate (`assertManagedSpot` → getManagedBox) — this was already true on the DIRECT path (resolveLiveVm-
// ByAzureId precedes findOpenByDedupeKey/findByWakeRequestId in runWake) and the rewire does NOT reorder it. The live
// re-gate is a READ-ONLY getManagedBox (no mutation), and a joiner reconciles against live truth by design — so a
// dedupe join legitimately performs the live read but NEVER a casOverrideTag/start (asserted in the dedupe suite). The
// "no seam call" guarantee here is therefore scoped to the gates that genuinely precede the seam (auth/host/SSRF/
// budget), not dedupe; conflating the two would be a false claim.
// ================================================================================================================
describe('MtActivatorService.wakeIngress — gates fire BEFORE any seam call (Step-4 characterization)', () => {
  /** Wrap `seams.forContext` so we can assert the seam boundary is never crossed when a gate refuses the wake. */
  function withSeamSpy(h: ReturnType<typeof harness>) {
    return jest.spyOn(h.seams, 'forContext');
  }

  const gateCases: Array<[string, () => ReturnType<typeof harness>, WakeIngressRequest, string]> = [
    ['forged token (wrong signature)', () => harness(), ingress(tokenFor({}, 'attacker-secret-zzzzzzzzzzzzzzzz')), 'activator_unauthorized'],
    ['cross-org widened token', () => harness(), ingress(tokenFor({ orgId: 'victim-org' })), 'activator_unauthorized'],
    ['suspended org', () => harness({ orgActive: false }), ingress(tokenFor()), 'org_suspended'],
    ['unregistered host', () => harness({ binding: null }), ingress(tokenFor()), 'host_unregistered'],
    ['confused-deputy binding (other account)', () => harness({ binding: { ...BINDING, accountId: 'a2' } }), ingress(tokenFor()), 'binding_mismatch'],
    ['stale registry version', () => harness({ latestVersion: 9 }), ingress(tokenFor(), { registryVersion: 3 }), 'registry_stale'],
    ['SSRF metadata upstream', () => harness({ binding: { ...BINDING, upstream: { scheme: 'https', addr: '169.254.169.254', port: 8443 } } }), ingress(tokenFor()), 'upstream_blocked'],
    ['hostile duplicate Host header', () => harness(), ingress(tokenFor(), { host: [HOST, 'evil.example'] }), 'sni_host_mismatch'],
  ];

  it.each(gateCases)('%s → refused with NO seam call (forContext never invoked, no override write, no start)', async (_label, build, req, category) => {
    const h = build();
    const seamSpy = withSeamSpy(h);
    await expect(h.svc.wakeIngress(req)).rejects.toMatchObject({ category });
    expect(seamSpy).not.toHaveBeenCalled(); // the auth/host/SSRF gate short-circuited BEFORE the provider seam
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
    expect(h.auditRows.find((a) => a.action === 'wake-started')).toBeUndefined();
  });

  it('the live spotOrg/identity re-gate (the FIRST seam call) refuses a cross-org live tag with NO override write / start', async () => {
    // assertManagedSpot is the first seam touch (getManagedBox); a foreign live spotOrg tag must refuse BEFORE the
    // override write + start — the seam is entered for the READ, but no power MUTATION happens.
    const h = harness({ managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'b'.repeat(24) }, azureId: BOX_ID, priority: 'spot' } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'binding_mismatch' });
    expect(h.compute.getManagedVm).toHaveBeenCalledTimes(1); // the live re-gate READ ran (through the seam)…
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled(); // …but the override write never did
    expect(h.compute.start).not.toHaveBeenCalled();
  });

  it('a NAME-REUSE live id (≠ the mirror) is caught via the LIVE resourceId through the seam → binding_mismatch, no write/start', async () => {
    // BLOCKER #1: the seam returns the LIVE box id (`managed.resourceId` = vm.azureId), so a delete+recreate at the
    // same rg/name (a DIFFERENT live id) is still detected — the name-reuse defense survives the rewire.
    const h = harness({ managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: '/subscriptions/s1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/REUSED', priority: 'spot' } });
    await expect(h.svc.wakeIngress(ingress(tokenFor()))).rejects.toMatchObject({ category: 'binding_mismatch' });
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
  });

  it('ERROR-CATEGORY PRESERVATION (§3) — a seam `start` failure keeps its DISTINCT block class via the typed err.category, never the sanitized message', async () => {
    // After the rewire `start` throws a typed AzurePowerError whose MESSAGE is sanitized to "Azure operation failed".
    // If classifyWakeBlock re-parsed that message it would collapse to `failed`; reading the typed `category` keeps
    // the distinct `capacity` block class — the proof the seam boundary did not silently degrade the wake feed.
    const h = harness({ startThrows: new Error('Allocation failed: secret-host-detail-xyz in eastus2') });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('blocked');
    expect(r.blockClass).toBe('capacity'); // survived the seam via the typed category, NOT the safe message
    expect(r.reason).not.toMatch(/Allocation failed|secret-host-detail-xyz|eastus2/i); // raw SDK text never leaks (safeAzureMessage)
  });
});

// ================================================================================================================
// §4.2 — offline-replay idempotency: a replayed wakeRequestId never double-starts.
// ================================================================================================================
describe('MtActivatorService.wakeIngress — offline-replay idempotency (§4.2)', () => {
  it('a replayed offline record (same wakeRequestId, box already woken) → NO second start', async () => {
    const h = harness();
    h.intents.findByWakeRequestId.mockResolvedValueOnce({ _id: 'i1', state: 'starting', blockClass: null, joinedRequestCount: 0, correlationId: 'c' });
    const r = await h.svc.wakeIngress(ingress(tokenFor(), { source: 'activator-local', wakeRequestId: 'w-known' }));
    expect(r.state).toBe('starting');
    expect(h.compute.start).not.toHaveBeenCalled();
    expect(h.intents.insertRequested).not.toHaveBeenCalled();
  });
});

// ================================================================================================================
// §3.2 — the UI / org-scoped wake path (the human path) reuses the override seam, records source:'ui'.
// ================================================================================================================
describe('MtActivatorService.wakeByUi — the human path (§3.2)', () => {
  it('an operator wake → starting, override written (source ui), cross-org resolution is org-scoped', async () => {
    const h = harness();
    const r = await h.svc.wakeByUi(ctx, 'vm-1');
    expect(r.state).toBe('starting');
    expect(h.vms.get).toHaveBeenCalledWith(ctx, 'vm-1');
    const meta = JSON.parse((h.compute.casOverrideTag.mock.calls[0][4] as Record<string, string>)[TAG.manualOverrideMeta]);
    expect(meta.source).toBe('ui');
  });

  it('a cross-org / unknown box id → not found in this org (binding_mismatch), no side effect', async () => {
    const h = harness({ vm: null });
    await expect(h.svc.wakeByUi(ctx, 'vm-other')).rejects.toBeInstanceOf(WakeError);
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
  });
});

// ================================================================================================================
// §3.2 — wake status poll (the interstitial / UI).
// ================================================================================================================
describe('MtActivatorService.getWakeStatus (§3.2 poll)', () => {
  it('no open wake → cleared with the live power state', async () => {
    const h = harness();
    const r = await h.svc.getWakeStatus(ctx, 'vm-1');
    expect(r.state).toBe('cleared');
  });
  it('an open blocked wake → blocked with its distinct class', async () => {
    const h = harness({ openIntent: { _id: 'i1', state: 'blocked', blockClass: 'capacity', joinedRequestCount: 3, correlationId: 'c' } });
    const r = await h.svc.getWakeStatus(ctx, 'vm-1');
    expect(r.state).toBe('blocked');
    expect(r.blockClass).toBe('capacity');
  });
});

describe('MtActivatorService — LIFE-1: a box being deleted is never woken (plan Part 2 A2/A4)', () => {
  it('a FENCED box: failed with the reason, no intent opened, no override write, no start', async () => {
    const h = harness({ vm: { ...VM, deleting: 'op_1' } });
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(r.reason).toMatch(/being deleted/);
    expect(h.intents.insertRequested).not.toHaveBeenCalled();
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
  });

  it('a delete RUNNING in this process: the wake fails before the tag write and the start; the registry is left clean', async () => {
    const h = harness();
    h.boxActivity.tryBeginDelete(VM._id);
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
    h.boxActivity.endDelete(VM._id);
    expect(h.boxActivity.tryBeginDelete(VM._id)).toBe(true);
  });

  it('the fence is read FRESH after registering: a delete accepted after the decision still stops the wake', async () => {
    const h = harness();
    (h.vms.get as jest.Mock).mockResolvedValue({ ...VM, deleting: 'op_late' }); // the decision used the earlier read
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
    expect(h.boxActivity.tryBeginDelete(VM._id)).toBe(true); // released on the early exit
  });
});

describe('W4B review round 1 — wake', () => {
  it('a row GONE between the decision and the tag write is never woken', async () => {
    const h = harness();
    (h.vms.get as jest.Mock).mockResolvedValue(null);
    const r = await h.svc.wakeIngress(ingress(tokenFor()));
    expect(r.state).toBe('failed');
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.compute.start).not.toHaveBeenCalled();
  });
});
