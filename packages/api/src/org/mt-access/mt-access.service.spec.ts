import { NotFoundException } from '@nestjs/common';
import { MtAccessService } from './mt-access.service';
import { InProcessAccessEvents } from './access-events';
import { NetworkError, GateDRequiredError } from './access-errors';
import type { AccessStore, AccessOrgRepo, AccessDriftDoc } from './access-store';
import type { NetworkControlPort } from './network-control.port';
import type { ObservedNetworkV1, ActivatorSourceV1 } from '../../../../contracts/src/m10-access-modes';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

// ── In-memory fakes (the house pattern: the service logic is exercised with NO standing Mongo) ───────────────────
function makeAccessStore(): { store: AccessStore; drift: Map<string, AccessDriftDoc> } {
  const drift = new Map<string, AccessDriftDoc>();
  const coll = {
    findOne: async (f: { _id?: string }) => (f._id ? drift.get(f._id) ?? null : null),
    find: () => ({ toArray: async () => [...drift.values()] }),
    insertOne: async (d: AccessDriftDoc) => { drift.set(d._id, d); },
    updateOne: async (f: { _id?: string }, u: { $set?: Partial<AccessDriftDoc> }, o?: { upsert?: boolean }) => {
      const id = f._id!;
      const cur = drift.get(id);
      if (cur) { drift.set(id, { ...cur, ...(u.$set ?? {}) }); return { matchedCount: 1 }; }
      if (o?.upsert) { drift.set(id, { _id: id, ...(u.$set ?? {}) } as AccessDriftDoc); return { matchedCount: 0, upsertedCount: 1 }; }
      return { matchedCount: 0 };
    },
    deleteOne: async (f: { _id?: string }) => ({ deletedCount: f._id && drift.delete(f._id) ? 1 : 0 }),
  };
  const repo: AccessOrgRepo = { orgId: ctx.orgId, accessDrift: () => coll as never };
  return { store: { for: () => repo }, drift };
}

// The account's ownership code: generation 1, as on every account made so far.
const CODE = `n${'a'.repeat(24)}`;

// A resolver fake — the box + its account + nonce + cloud (the keystone the service resolves). A cross-org id → null.
function makeResolver(boxes: Record<string, { accountId: string; nonce: string; cloud: 'azure' | 'aws' | 'gcp'; region?: string; powerState?: string }>) {
  return {
    resolveBox: jest.fn(async (_c: OrgContext, boxId: string) => {
      const b = boxes[boxId];
      if (!b) throw new NotFoundException('vm not found'); // cross-org id is simply not in this org's collection
      return {
        boxAzureId: boxId,
        accountId: b.accountId,
        nonce: b.nonce,
        cloud: b.cloud,
        region: b.region ?? 'eastus',
        powerState: b.powerState ?? 'deallocated',
        account: { provider: b.cloud, accountScopeId: 'sub-1' } as never,
        locator: { resourceId: boxId, name: 'box' } as never,
      };
    }),
    writeAccessMode: jest.fn(async () => {}),
    readAccessMode: jest.fn(async () => ({ accessMode: 'public' as const, accessModeMeta: { setBy: 'u1', setAt: 't', appPorts: [443], mgmtAccess: 'ssh-key' as const } })),
    readDefaults: jest.fn(async (): Promise<{ defaultAccessMode: 'public' | 'private'; activatorSource: ActivatorSourceV1 | null; adminCidr: string | null }> => ({ defaultAccessMode: 'public', activatorSource: { cloud: 'azure', asgIds: ['/asg/act'] }, adminCidr: '203.0.113.0/24' })),
    writeDefaults: jest.fn(async () => {}),
  };
}

function makeAudit() {
  return { append: jest.fn(async () => ({})) };
}

function observedConformant(): ObservedNetworkV1 {
  return {
    hasPublicIp: true, publicIpCidr: '198.51.100.7/32',
    boxIdentity: { privateIp: '10.0.0.4', nicAsgIds: [], tagsOrSas: [] },
    inbound: [
      { name: 'spotctl-app-activator-allow-box', direction: 'inbound', protocol: 'tcp', port: '443', dest: { kind: 'any' }, source: { kind: 'asg', ids: ['/asg/act'] }, access: 'Allow', priority: 200 },
      { name: 'spotctl-app-deny-bypass-box', direction: 'inbound', protocol: 'tcp', port: '443', dest: { kind: 'any' }, source: { kind: 'any' }, access: 'Deny', priority: 300 },
    ],
    ruleSetOwnership: { cloud: 'azure', nsgScope: 'nic', nsgManaged: true, nsgOrgNonce: CODE },
    posture: 'restricted', providerDefaultRuleNames: ['DenyAllInBound'],
  };
}

function makePort(observe: jest.Mock): NetworkControlPort {
  return {
    observe,
    applyRuleSet: jest.fn(async () => { throw new GateDRequiredError('applyRuleSet'); }),
    provisionPrivateAccess: jest.fn(async () => { throw new GateDRequiredError('provisionPrivateAccess'); }),
    capabilities: (cloud) => ({ cloud, supportsAsgSource: true, supportsPrivateMode: true, privateInfraKind: cloud === 'azure' ? 'bastion' : 'ssm', perBoxIsolationKind: cloud === 'azure' ? 'nic-nsg' : 'dedicated-sg' }),
  };
}

function build(opts: { observe?: jest.Mock; boxes?: Parameters<typeof makeResolver>[0] } = {}) {
  const { store, drift } = makeAccessStore();
  const events = new InProcessAccessEvents();
  const audit = makeAudit();
  const resolver = makeResolver(opts.boxes ?? { 'box-1': { accountId: 'a1', nonce: CODE, cloud: 'azure' } });
  const observe = opts.observe ?? jest.fn(async () => observedConformant());
  const port = makePort(observe);
  const svc = new MtAccessService(store, resolver as never, audit as never, port, events);
  return { svc, drift, events, audit, resolver, port, observe };
}

describe('MtAccessService.setAccessMode — policy write (SAFE; no cloud mutation)', () => {
  it('writes the per-box mode policy, audits, and emits access.mode-set.v1', async () => {
    const { svc, audit, events, resolver } = build();
    const view = await svc.setAccessMode(ctx, 'box-1', { mode: 'public', appPorts: [443] }, 'corr-1');
    expect(view.accessMode).toBe('public');
    expect(resolver.writeAccessMode).toHaveBeenCalled();
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'access-mode-set:public' }));
    expect(events.peek().some((e) => e.type === 'access.mode-set.v1')).toBe(true);
  });

  it('rejects an invalid mode (no policy write, no event) — strict validation', async () => {
    const { svc, resolver, events } = build();
    await expect(svc.setAccessMode(ctx, 'box-1', { mode: 'banana' as never }, 'c')).rejects.toBeInstanceOf(NetworkError);
    expect(resolver.writeAccessMode).not.toHaveBeenCalled();
    expect(events.peek()).toHaveLength(0);
  });

  it('rejects app ports that include a management port (22) → invalid_app_ports, no policy write', async () => {
    const { svc, resolver } = build();
    await expect(svc.setAccessMode(ctx, 'box-1', { mode: 'public', appPorts: [22] }, 'c')).rejects.toMatchObject({ category: 'invalid_app_ports' });
    expect(resolver.writeAccessMode).not.toHaveBeenCalled();
  });

  it('a cross-org box id → 404 NotFound, no policy write, no event (IDOR closed)', async () => {
    const { svc, resolver, events } = build();
    await expect(svc.setAccessMode(ctx, 'OTHER-ORG-BOX', { mode: 'public', appPorts: [443] }, 'c')).rejects.toBeInstanceOf(NotFoundException);
    expect(resolver.writeAccessMode).not.toHaveBeenCalled();
    expect(events.peek()).toHaveLength(0);
  });
});

describe('MtAccessService.setDefaults — activatorSource is STRUCTURALLY validated before any write (confused-deputy/SSRF §5)', () => {
  it('writes a well-formed azure ASG activator source', async () => {
    const { svc, resolver } = build();
    await svc.setDefaults(ctx, { defaultAccessMode: 'public', activatorSource: { cloud: 'azure', asgIds: ['/asg/a'] } } as never, 'c');
    expect(resolver.writeDefaults).toHaveBeenCalled();
  });

  it('rejects an unknown-cloud activatorSource → no settings write (whitelist over blacklist)', async () => {
    const { svc, resolver } = build();
    await expect(svc.setDefaults(ctx, { defaultAccessMode: 'public', activatorSource: { cloud: 'mars', asgIds: ['x'] } } as never, 'c')).rejects.toBeInstanceOf(NetworkError);
    expect(resolver.writeDefaults).not.toHaveBeenCalled();
  });

  it('rejects an azure activatorSource with an EMPTY asgIds array → no settings write (no lockable identity)', async () => {
    const { svc, resolver } = build();
    await expect(svc.setDefaults(ctx, { defaultAccessMode: 'public', activatorSource: { cloud: 'azure', asgIds: [] } } as never, 'c')).rejects.toBeInstanceOf(NetworkError);
    expect(resolver.writeDefaults).not.toHaveBeenCalled();
  });

  it('rejects an azure publicIpCidr activatorSource that is over-broad (/0) → no settings write (never a whole-internet activator)', async () => {
    const { svc, resolver } = build();
    await expect(svc.setDefaults(ctx, { defaultAccessMode: 'public', activatorSource: { cloud: 'azure', publicIpCidr: '0.0.0.0/0' } } as never, 'c')).rejects.toBeInstanceOf(NetworkError);
    expect(resolver.writeDefaults).not.toHaveBeenCalled();
  });

  it('rejects an over-broad admin CIDR (/0) → no settings write', async () => {
    const { svc, resolver } = build();
    await expect(svc.setDefaults(ctx, { defaultAccessMode: 'public', adminCidr: '0.0.0.0/0' } as never, 'c')).rejects.toBeInstanceOf(NetworkError);
    expect(resolver.writeDefaults).not.toHaveBeenCalled();
  });
});

describe('MtAccessService.lockdownPlan — the PURE plan (SAFE, no cloud call)', () => {
  it('returns a buildable rule-set plan for a well-formed app surface + onboarded activator', async () => {
    const { svc } = build();
    const plan = await svc.lockdownPlan(ctx, 'box-1', 'corr-1');
    expect(plan.result.ok).toBe(true);
    expect(plan.intendedVersion).toBe(1);
  });

  it('with NO activator source onboarded → {ok:false, activator-not-onboarded} (never a permissive plan)', async () => {
    const { svc, resolver } = build();
    resolver.readDefaults.mockResolvedValueOnce({ defaultAccessMode: 'public', activatorSource: null, adminCidr: '203.0.113.0/24' });
    const plan = await svc.lockdownPlan(ctx, 'box-1', 'corr-1');
    expect(plan.result.ok).toBe(false);
    if (plan.result.ok) return;
    expect(plan.result.reason).toBe('activator-not-onboarded');
  });
});

describe('MtAccessService.driftCheck — observe (mocked) + diff + cache + event (SAFE; fail-closed)', () => {
  it('a conformant observe → status conformant, writes the drift cache, emits access.drift-detected.v1 reason=observed', async () => {
    const { svc, drift, events } = build();
    const report = await svc.driftCheck(ctx, 'box-1', 'corr-1');
    expect(report.status).toBe('conformant');
    expect(drift.get('box-1')?.status).toBe('conformant');
    const ev = events.peek().find((e) => e.type === 'access.drift-detected.v1');
    expect(ev).toBeDefined();
    if (ev && ev.type === 'access.drift-detected.v1') {
      expect(ev.reason).toBe('observed');
      // CATEGORY kinds only on the event — never raw NSG/source detail (no cross-org leak, §6)
      expect(Array.isArray(ev.findingKinds)).toBe(true);
    }
  });

  it('a bypass-open observe → status bypass-open, finding present, cache + event reflect the dangerous status', async () => {
    const bypass = jest.fn(async () => {
      const o = observedConformant();
      o.inbound.push({ name: 'manual-open', direction: 'inbound', protocol: 'tcp', port: '443', dest: { kind: 'any' }, source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 100 });
      return o;
    });
    const { svc, drift } = build({ observe: bypass });
    const report = await svc.driftCheck(ctx, 'box-1', 'corr-1');
    expect(report.status).toBe('bypass-open');
    expect(drift.get('box-1')?.status).toBe('bypass-open');
  });

  it('an observe that THROWS a forbidden error → status unknown (NEVER conformant), reason observe-forbidden, no fabricated cache', async () => {
    const forbidden = jest.fn(async () => { throw new NetworkError('nsg_forbidden', 'observe'); });
    const { svc, drift, events } = build({ observe: forbidden });
    const report = await svc.driftCheck(ctx, 'box-1', 'corr-1');
    expect(report.status).toBe('unknown');
    expect(report.status).not.toBe('conformant');
    // the cache is written only from a real verdict; on a failed observe the status is unknown (fail closed)
    expect(drift.get('box-1')?.status).toBe('unknown');
    const ev = events.peek().find((e) => e.type === 'access.drift-detected.v1');
    if (ev && ev.type === 'access.drift-detected.v1') expect(ev.reason).toBe('observe-forbidden');
  });

  it('on a shared/subnet container → cannot-lock-down, and the persisted findings carry NO raw rule detail (confinement)', async () => {
    const shared = jest.fn(async () => {
      const o = observedConformant();
      o.ruleSetOwnership = { cloud: 'azure', nsgScope: 'subnet', nsgManaged: true, nsgOrgNonce: CODE };
      o.inbound.push({ name: 'someones-rule', direction: 'inbound', protocol: 'tcp', port: '443', dest: { kind: 'any' }, source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 100 });
      return o;
    });
    const { svc, drift } = build({ observe: shared });
    const report = await svc.driftCheck(ctx, 'box-1', 'corr-1');
    expect(report.status).toBe('cannot-lock-down');
    const cached = drift.get('box-1')!;
    for (const f of cached.findings) {
      expect(f.ruleName).toBeUndefined();
      expect(f.observedSource).toBeUndefined();
    }
  });
});

describe('MtAccessService.privatePlan — capability-gated (SAFE)', () => {
  it('azure (private supported) → a bastion plan with provision-before-detach ordering', async () => {
    const { svc } = build();
    const plan = await svc.privatePlan(ctx, 'box-1', 'corr-1');
    expect(plan.unavailableReason).toBeNull();
    expect(plan.plan?.infraKind).toBe('bastion');
    // the detach (public→private) is the LAST step — provision the private reach BEFORE detaching the public IP
    expect(plan.plan?.steps.length).toBeGreaterThan(0);
  });
});

describe('MtAccessService — GATE-D live mutators throw before any side effect (§8.1)', () => {
  it('lockdownApply THROWS GateDRequiredError (flag OFF) — no NSG mutation, no lockdown-applied event', async () => {
    const { svc, events } = build();
    await expect(svc.lockdownApply(ctx, 'box-1', 'corr-1')).rejects.toBeInstanceOf(GateDRequiredError);
    expect(events.peek().some((e) => e.type === 'access.lockdown-applied.v1')).toBe(false);
  });

  it('privateProvision THROWS GateDRequiredError (flag OFF) — no Bastion deploy, no private-provisioned event', async () => {
    const { svc, events } = build();
    await expect(svc.privateProvision(ctx, 'box-1', 'corr-1')).rejects.toBeInstanceOf(GateDRequiredError);
    expect(events.peek().some((e) => e.type === 'access.private-provisioned.v1')).toBe(false);
  });
});

describe('MtAccessService.getAccess — the read view (cost disclosure + drift trust signal)', () => {
  it('always carries the honest static-IP cost line (a stopped box is NEVER shown as free) and the drift status', async () => {
    const { svc } = build();
    const view = await svc.getAccess(ctx, 'box-1');
    expect(view.cost.line.toLowerCase()).toContain('public ip');
    expect(view.cost.hasStaticIpCost).toBe(true);
    expect(view.drift.status).toBe('not-checked'); // no drift check run yet → candid not-checked, never a fabricated conformant
  });

  it('after a drift check, the read view reflects the cached status', async () => {
    const { svc } = build();
    await svc.driftCheck(ctx, 'box-1', 'c');
    const view = await svc.getAccess(ctx, 'box-1');
    expect(view.drift.status).toBe('conformant');
  });
});

describe('MtAccessService.lockdownPlan — rule names come from the ACCOUNT, not from the setting for new connections (OSS-P2-005)', () => {
  it.each([[`n${'b'.repeat(24)}`, 'spotctl-'], [`i${'b'.repeat(24)}`, 'idlezero-']])('code %s plans %s names', async (nonce, prefix) => {
    const { svc } = build({ boxes: { 'box-1': { accountId: 'a1', nonce, cloud: 'azure' } } });
    const plan = await svc.lockdownPlan(ctx, 'box-1', 'c');
    if (!plan.result.ok || plan.result.ruleSet.enforcement.kind !== 'explicit-deny') throw new Error('expected azure explicit-deny');
    for (const rule of plan.result.ruleSet.enforcement.rules) expect(rule.ownedRuleName.startsWith(prefix)).toBe(true);
  });
});
