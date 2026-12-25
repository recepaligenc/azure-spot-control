import { MtPermissionsService } from './mt-permissions.module';
import { CONNECT_GRANT_ROLES } from '@idlezero/contracts';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

describe('MtPermissionsService — least-privilege requirements matrix (grounded, §4.0)', () => {
  it('cost read is OPTIONAL-DEFAULT-ON at SUBSCRIPTION scope (PERMISSIONS-AT-CONNECT §2 — the old table over-claimed "required")', async () => {
    const rows = await new MtPermissionsService().list(ctx);
    const cost = rows.find((r) => /billed cost/i.test(r.capability));
    expect(cost).toMatchObject({ status: 'optional-default-on', scope: 'subscription', requestedAt: 'connect-step-6' });
    expect(cost!.requiredRole).toMatch(/Cost Management Reader/);
    expect(cost!.requiredRole).toMatch(/SUBSCRIPTION/i);
  });

  it('COMPLETENESS (cross-artifact parity): EVERY canonical Azure capability bundle is represented in the policy view', async () => {
    const { AZURE_REQUIRED_CAPABILITIES } = await import('../../../../contracts/src/azure-permission-model');
    const rows = await new MtPermissionsService().list(ctx);
    const text = rows.map((r) => `${r.capability} ${r.requiredRole}`.toLowerCase()).join(' | ');
    // Each canonical bundle must have a visible representation — a security reviewer must not be blind to a
    // capability the app actually holds (run-command / power were previously hidden under "VM Contributor").
    const keyword: Record<string, RegExp> = {
      observe: /list & read|lifecycle/,
      'cost-billed': /billed cost/,
      power: /start ?\/ ?deallocate|scale-to-zero/,
      events: /eviction webhook|event grid/,
      create: /vm ?\/ ?disk lifecycle/,
      monitoring: /activity-log/,
      'run-command': /run command/,
      network: /networking/,
      introspect: /checkaccess|verify write grants|authorization/i,
      governance: /adopt an existing vm|org-ownership tags/i,
      maintain: /redeploy, reimage/,
      snapshots: /disk snapshots/,
      bastion: /azure bastion/,
      catalog: /size, region and spot-capacity catalog/,
      'safety-reads': /management locks/,
      'provider-status': /provider registration status/,
      'quota-request': /more quota/,
      'operation-evidence': /recover accepted azure operations/,
      'boot-diagnostics': /boot log/,
    };
    for (const b of AZURE_REQUIRED_CAPABILITIES) {
      expect(keyword[b.key]).toBeDefined(); // a NEW bundle must be added to this map (forces the reviewer to place it)
      expect(text).toMatch(keyword[b.key]);
    }
  });

  it('lifecycle names the EXACT wizard role (Virtual Machine Contributor — never broad "Contributor")', async () => {
    const rows = await new MtPermissionsService().list(ctx);
    const life = rows.find((r) => /lifecycle/i.test(r.capability));
    expect(life).toMatchObject({ status: 'required', requestedAt: 'connect-step-6' });
    expect(life!.requiredRole).toMatch(/Virtual Machine Contributor/);
  });

  it('read is COVERED; quota read is NOT claimed covered; Monitoring Reader is LIVE-VERIFIED optional-default-on (A5); NetC is default-on', async () => {
    const rows = await new MtPermissionsService().list(ctx);
    expect(rows.find((r) => /list & read/i.test(r.capability))!.status).toBe('covered');
    // GRANT-1 (2026-10-08): usages are read at SUBSCRIPTION scope, which an RG-scoped VM Contributor (the wizard's
    // recommendation) does not reach. The row used to say "covered" unconditionally — the very over-claim the
    // PERMISSIONS-AT-CONNECT design rule ("every row matches the REAL grant surface") forbids.
    const quota = rows.find((r) => /quota read/i.test(r.capability))!;
    expect(quota.status).toBe('optional-contextual');
    expect(quota.scope).toBe('subscription');
    expect(quota.requiredRole).toMatch(/an RG-scoped grant does not reach it/);
    const mon = rows.find((r) => /activity-log/i.test(r.capability))!;
    expect(mon.status).toBe('optional-default-on');
    expect(mon.requiredRole).toMatch(/live-verified by the activity-log probe/i);
    expect(rows.find((r) => /networking manage/i.test(r.capability))!.status).toBe('optional-default-on');
    expect(rows.every((r) => (r.status as string) !== 'future')).toBe(true); // union retired the value — pin it stays out
  });

  it('declared grants surface honestly in the per-account evidence: declared → disclosed-not-provable, undeclared → none (never a ✓)', async () => {
    const base = { id: 'a1', health: { status: 'ok', detail: 'Healthy' }, lastRoleOkAt: new Date(), lastRoleError: null, lastCostOkAt: new Date(), lastCostError: null, lastCostErrorCategory: null };
    const accounts = { capabilities: jest.fn().mockResolvedValue([{ verification: { evidence: [{ verdict: 'allowed', actions: ['Microsoft.Compute/virtualMachines/read'], checkedAt: new Date().toISOString() }] } }]), list: jest.fn().mockResolvedValue([{ ...base, declaredGrants: { networkContributor: new Date(), monitoringReader: null } }]) };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MtPermissionsService(accounts as any);
    const rows = await svc.list(ctx, 'a1');
    expect(rows.find((r) => /networking manage/i.test(r.capability))!.evidence).toMatchObject({ kind: 'disclosed-not-provable' });
    expect(rows.find((r) => /activity-log/i.test(r.capability))!.evidence).toMatchObject({ kind: 'none' });
    // no fabricated verified state on the requested-ahead row (checked on the ROW itself — a JSON-string
    // regex would span other rows' legitimate ok states)
    expect(rows.find((r) => /activity-log/i.test(r.capability))!.evidence!.state).toBeUndefined();
  });

  /**
   * ONE PROBE PROVES ONE THING (finding `permissions-screen-reuses-one-probe-as-evidence-for-many`, 2026-09-25).
   *
   * The inventory probe LISTS machines. Its evidence used to reach every unmatched row through a catch-all, so a
   * successful list rendered as live evidence beside ROOT guest command execution. Nothing pinned that, which is
   * why it survived: this is the test that would have caught it.
   */
  it('a successful INVENTORY probe proves the read row ONLY — never writes, root command, adoption or checkAccess', async () => {
    const base = { id: 'a1', health: { status: 'ok', detail: 'Healthy' }, lastRoleOkAt: new Date(), lastRoleError: null, lastCostOkAt: null, lastCostError: null, lastCostErrorCategory: null };
    const accounts = { capabilities: jest.fn().mockResolvedValue([{ verification: { evidence: [{ verdict: 'allowed', actions: ['Microsoft.Compute/virtualMachines/read'], checkedAt: new Date().toISOString() }] } }]), list: jest.fn().mockResolvedValue([{ ...base, declaredGrants: {} }]) };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = await new MtPermissionsService(accounts as any).list(ctx, 'a1');
    const row = (re: RegExp) => rows.find((r) => re.test(r.capability))!;

    expect(row(/List & read managed VMs/i).evidence).toMatchObject({ kind: 'live-probed', state: 'ok' }); // the one it really performed

    for (const re of [/VM \/ disk lifecycle/i, /Start \/ deallocate/i, /Run command inside a box/i,
                      /Adopt an existing VM/i, /Quota read/i, /Verify write grants/i, /Event Grid|eviction webhook/i]) {
      expect(row(re).evidence).toMatchObject({ kind: 'none' });
      expect(row(re).evidence!.state).toBeUndefined(); // and no fabricated "ok" anywhere on those rows
    }
  });

  it('?accountId joins LIVE evidence: unauthorized cost state + ok role probe; cross-org id → 404', async () => {
    const acct = {
      id: 'a1', health: { status: 'cost-blocked', detail: 'x' },
      lastRoleOkAt: new Date('2026-07-04T09:00:00Z'), lastRoleError: null,
      lastCostOkAt: null, lastCostError: 'billed-cost access rejected by Azure Cost Management — not a role issue', lastCostErrorCategory: 'unauthorized',
    };
    const accounts = { capabilities: jest.fn().mockResolvedValue([{ verification: { evidence: [{ verdict: 'allowed', actions: ['Microsoft.Compute/virtualMachines/read'], checkedAt: new Date().toISOString() }] } }]), list: jest.fn().mockResolvedValue([acct]) };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MtPermissionsService(accounts as any);
    const rows = await svc.list(ctx, 'a1');
    expect(rows.find((r) => /billed cost/i.test(r.capability))!.evidence).toMatchObject({ kind: 'live-probed', state: 'unauthorized' });
    expect(rows.find((r) => /list & read/i.test(r.capability))!.evidence).toMatchObject({ kind: 'live-probed', state: 'ok' });
    await expect(svc.list(ctx, 'other-org-id')).rejects.toMatchObject({ status: 404 });
  });

  it('every requested capability cites a concrete required role (no blank requirement)', async () => {
    const rows = await new MtPermissionsService().list(ctx);
    for (const r of rows.filter((x) => x.status === 'required' || x.status === 'optional-default-on')) {
      expect(r.requiredRole.trim().length).toBeGreaterThan(0);
      expect(r.requiredRole).not.toMatch(/never requested/i);
    }
  });

  it('marks as DENIED only what is ACCURATELY denied: RBAC-assignment (Contributor cannot) + unrequested Owner/UAA', async () => {
    const rows = await new MtPermissionsService().list(ctx);
    const denied = rows.filter((r) => r.status === 'denied');
    expect(denied.length).toBeGreaterThanOrEqual(2);
    expect(denied.some((r) => /RBAC|grant ourselves/i.test(r.capability))).toBe(true);
    expect(denied.some((r) => /Owner|User Access Administrator/i.test(r.capability))).toBe(true);
    // a denied row cites no requested role (starts with the em-dash) — never a fabricated grant
    for (const r of denied) expect(r.requiredRole.trim().startsWith('—')).toBe(true);
  });
});

// CROSS-ARTIFACT CAPABILITY PARITY (global §4.0 rule): the screen's connect-time CLAIMS must map 1:1
// to the canon the grant machine fulfills — drift fails HERE, never at a user's screenshot.
describe('parity: permissions claims ↔ CONNECT_GRANT_ROLES canon', () => {
  it('every requestedAt=connect-step-6 row names exactly one canon role, and every canon role has exactly one claiming row', async () => {
    const rows = await new MtPermissionsService().list(ctx);
    const claiming = rows.filter((r) => r.requestedAt === 'connect-step-6');
    expect(claiming).toHaveLength(CONNECT_GRANT_ROLES.length);
    for (const role of CONNECT_GRANT_ROLES) {
      const matches = claiming.filter((r) => r.requiredRole.includes(role.azureRole));
      expect(matches).toHaveLength(1);
    }
  });
});
