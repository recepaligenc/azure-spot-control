import { BadRequestException, Controller, Get, Injectable, Module, NotFoundException, Optional, Query, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { MtAccountsModule } from '../mt-accounts/mt-accounts.module';
import { MtAccountsService } from '../mt-accounts/mt-accounts.service';

/**
 * The SaaS "Permissions" screen contract (web api.ts MtPermissionRow) — for the customer's SECURITY REVIEWER:
 * exactly what the vendor's least-privilege role grants, and what it explicitly does NOT request.
 *
 * GROUNDED, not guessed (§4.0): the required-role matrix is the documented feature→Azure-role map from
 * design/MULTI-TENANT-DESIGN.md §6 (Contributor on the managed RG for lifecycle; Network/Disk/Cost-Management/
 * Monitoring readers for the rest), plus the "we never request your data / IAM" guarantee. It is the vendor's
 * REQUIREMENTS (Azure, the connected cloud) — the same for every org. The LIVE per-account "is this role actually
 * assigned?" probe needs Azure RBAC introspection (un-modelled here) and is a DISCLOSED future enhancement —
 * never a fabricated granted/denied (DOMAIN honesty). `status: denied` = we deliberately do NOT request it.
 */
export interface MtPermissionRow {
  capability: string;
  requiredRole: string;
  /** Widened truth-model (PERMISSIONS-AT-CONNECT §1/§2): `required` = the connect wizard requests it ·
   *  `optional-default-on` = in the default grant set, loud opt-out · `optional-contextual` = offered when the
   *  feature is used · `covered` = included in a broader requested role · `future` = no shipped feature uses it
   *  yet · `denied` = we deliberately do NOT request it. ADDITIVE fields keep old clients working. */
  status: 'required' | 'optional-default-on' | 'optional-contextual' | 'covered' | 'requested-ahead' | 'denied';
  scope?: 'rg' | 'subscription' | 'user-choice';
  requestedAt?: 'connect-step-6' | 'contextual' | null;
  /** Present ONLY on the per-account view (?accountId=): live verify evidence, never fabricated. */
  evidence?: { kind: 'live-probed' | 'disclosed-not-provable' | 'none'; state?: 'ok' | 'blocked' | 'unauthorized' | 'unknowable'; at?: string };
}

// CORRECTED truth (PERMISSIONS-AT-CONNECT §2 — the old table over-claimed: it named broad "Contributor"
// (the wizard requests Virtual Machine Contributor), marked 4 roles "we request this" when only VMC was
// requested, and listed Monitoring Reader no shipped feature uses. Every row now matches the wizard's REAL
// grant surface; scope is per-row truth (cost is SUBSCRIPTION-level — an RG grant is not enough).
const AZURE_LEAST_PRIV: MtPermissionRow[] = [
  { capability: 'VM / disk lifecycle (the managed boxes)', requiredRole: 'Virtual Machine Contributor — scoped to your chosen scope (RG recommended)', status: 'required', scope: 'user-choice', requestedAt: 'connect-step-6' },
  { capability: 'List & read managed VMs', requiredRole: '(included in Virtual Machine Contributor — no separate Reader needed)', status: 'covered', scope: 'user-choice', requestedAt: null },
  // COMPLETENESS FIX (2026-07-25): the earlier list HID two real, VM-Contributor-covered capabilities and one
  // install-time one — a security reviewer could not see that the app can start/stop the VM, WRITE tags, or run a
  // ROOT command inside it. Named explicitly now (a parity test pins them to the canonical bundle model).
  { capability: 'Start / deallocate + write override & schedule tags (the scale-to-zero core)', requiredRole: '(included in Virtual Machine Contributor — start/deallocate/action + Microsoft.Resources/tags/write on the managed scope)', status: 'covered', scope: 'user-choice', requestedAt: null },
  { capability: 'Run command inside a box — ROOT guest execution (org-admin only)', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Compute/virtualMachines/runCommand/action; the route is org-admin-gated)', status: 'covered', scope: 'user-choice', requestedAt: null },
  { capability: 'Billed cost read (spend tracking)', requiredRole: 'Cost Management Reader — SUBSCRIPTION scope (an RG grant is not enough)', status: 'optional-default-on', scope: 'subscription', requestedAt: 'connect-step-6' },
  { capability: 'Networking manage (NSG restrict · public-IP attach/detach)', requiredRole: 'Network Contributor — scope follows your VM Contributor choice (RG; subscription-wide fallback)', status: 'optional-default-on', scope: 'rg', requestedAt: 'connect-step-6' },
  { capability: 'Adopt an existing VM — stamp org-ownership tags on the VM and its disks (governance)', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Resources/tags/write for the VM plus Microsoft.Compute/disks/write for the disk stamps). The PUBLIC-IP stamp is NOT covered by VM Contributor (it grants public-IP read/join only) — that leg needs the Networking capability below.', status: 'optional-default-on', scope: 'rg', requestedAt: null },
  // CORRECTED (GRANT-1, 2026-10-08): usages are read at SUBSCRIPTION scope, so VM Contributor covers them only when it
  // is assigned at the subscription; an RG-scoped grant does not reach them. The earlier text said "rides VM
  // Contributor" unconditionally.
  { capability: 'Quota read', requiredRole: 'Microsoft.Compute/locations/usages/read — read at SUBSCRIPTION scope: covered by VM Contributor only when it is assigned at the subscription (an RG-scoped grant does not reach it); also part of the catalog row below', status: 'optional-contextual', scope: 'subscription', requestedAt: null },
  // GRANT-1 (2026-10-08): operations the app already performed that no row named. Coverage checked against the
  // built-in definitions that day (VM Contributor holds virtualMachines/* and Authorization/*/read, NOT snapshots).
  { capability: 'Maintain a box — redeploy, reimage, resize, max price', requiredRole: '(included in Virtual Machine Contributor — virtualMachines/redeploy/action, reimage/action, write)', status: 'covered', scope: 'user-choice', requestedAt: null },
  { capability: 'Disk snapshots — take, list, restore, delete', requiredRole: 'Disk Snapshot Contributor (or a custom role with Microsoft.Compute/snapshots/read, write, delete) — NOT included in Virtual Machine Contributor', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
  { capability: 'Azure Bastion for a private box (billed hourly; money-gated)', requiredRole: 'Network Contributor — bastionHosts read/write plus the subnet and public-IP writes it needs', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
  { capability: 'Size, region and spot-capacity catalog — machine sizes, regions, quota usage, spot placement score', requiredRole: 'Reader — SUBSCRIPTION scope (Microsoft.Compute/skus/read, locations/usages/read, subscriptions/locations/read) plus Microsoft.Compute/locations/placementScores/generate/action for the placement score', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
  { capability: 'Safety reads before a delete — management locks, deny assignments', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Authorization/*/read covers locks/read and denyAssignments/read). Without the lock read a box delete stops before any Azure write.', status: 'covered', scope: 'user-choice', requestedAt: null },
  { capability: 'Provider registration status (read)', requiredRole: 'Reader — SUBSCRIPTION scope (Microsoft.Resources/subscriptions/providers/read)', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
  { capability: 'Recover accepted Azure operations after interruption', requiredRole: 'Separate regional read access: Microsoft.Compute/locations/operations/read; Microsoft.Network/locations/operations/read and operationResults/read. May require SUBSCRIPTION scope beyond a resource-group grant. Not granted automatically; unavailable reads keep the operation unresolved.', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
  { capability: 'Read a machine\'s boot log (boot diagnostics — READ only)', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Compute/virtualMachines/retrieveBootDiagnosticsData/action). Not part of the Microsoft sign-in connection; without it the boot log says Azure refused the read.', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
  { capability: 'Ask Azure for more quota (a subscription-wide WRITE)', requiredRole: 'Quota Request Operator — SUBSCRIPTION scope (Microsoft.Quota/quotas/write). Never part of the Microsoft sign-in connection, which keeps its subscription access read-only.', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
  // A5 (2026-07-19): now LIVE-PROBED by verify check 4 (a zero-VM-safe Activity-Log read) — no longer "requested ahead".
  { capability: 'Activity-Log read (monitoring health · event correlation)', requiredRole: 'Monitoring Reader — SUBSCRIPTION scope; live-verified by the activity-log probe (verify check 4)', status: 'optional-default-on', scope: 'subscription', requestedAt: 'connect-step-6' },
  { capability: 'Verify write grants (authorization checkAccess — READ only)', requiredRole: 'Reader — SUBSCRIPTION scope (Microsoft.Authorization/*/read): a READ that lets checkAccess self-verify start/stop/create/run-command against your real account WITHOUT a mutation. It NEVER grants write access; every Authorization write/escalation stays refused. A SEPARATE optional grant (not one of the connect tier roles).', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
  { capability: 'Spot eviction webhook install (Event Grid — one-time, install-only)', requiredRole: 'Event Grid systemTopics/eventSubscriptions write — the INSTALL identity only; the standing connection needs no Event Grid RBAC (webhook pushes authenticate at our edge)', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
  { capability: 'Assign Azure RBAC / grant ourselves more access', requiredRole: '— VM Contributor cannot assign roles', status: 'denied' },
  { capability: 'Subscription Owner / User Access Administrator', requiredRole: '— never requested', status: 'denied' },
];

@Injectable()
export class MtPermissionsService {
  constructor(@Optional() private readonly accounts?: MtAccountsService) {}

  /** The least-privilege REQUIREMENTS the vendor's role asks for (Azure), for the security reviewer. Same per org;
   *  with `accountId`, rows are JOINED with that account's LIVE verify evidence (existing markers — no new probes,
   *  never a fabricated granted/denied; PERMISSIONS-AT-CONNECT §1). Cross-org accountId → 404 (repo scoping). */
  async list(ctx: OrgContext, accountId?: string): Promise<MtPermissionRow[]> {
    if (!accountId) return AZURE_LEAST_PRIV;
    if (!this.accounts) throw new NotFoundException('account not found');
    const acct = (await this.accounts.list(ctx)).find((a) => a.id === accountId);
    if (!acct) throw new NotFoundException('account not found'); // cross-org / unknown — never leaks existence
    const capabilities = await this.accounts.capabilities(ctx, accountId);
    const proofAt = (action: string) => capabilities.flatMap((c) => c.verification?.evidence ?? [])
      .filter((p) => p.verdict === 'allowed' && p.actions.includes(action))
      .map((p) => p.checkedAt).sort().at(-1);
    const inventoryAt = proofAt('Microsoft.Compute/virtualMachines/read');
    const costAt = proofAt('Microsoft.CostManagement/query/read');
    const activityAt = proofAt('Microsoft.Insights/eventtypes/values/read');
    const roleEv = () =>
      acct.health.status === 'token-error' || acct.health.status === 'secret-expired'
        ? ({ kind: 'live-probed', state: 'unknowable' } as const) // parent check failing — dependents unknowable
        : acct.lastRoleError
          ? ({ kind: 'live-probed', state: 'blocked', at: acct.lastRoleOkAt?.toISOString() } as const)
          : inventoryAt
            ? ({ kind: 'live-probed', state: 'ok', at: inventoryAt } as const)
            : ({ kind: 'none' } as const);
    const costEv = () =>
      acct.health.status === 'token-error' || acct.health.status === 'secret-expired'
        ? ({ kind: 'live-probed', state: 'unknowable' } as const)
        : acct.lastCostErrorCategory === 'unauthorized'
          ? ({ kind: 'live-probed', state: 'unauthorized' } as const)
          : acct.lastCostError
            ? ({ kind: 'live-probed', state: 'blocked' } as const)
            : costAt
              ? ({ kind: 'live-probed', state: 'ok', at: costAt } as const)
              : ({ kind: 'none' } as const);
    const monitoringEv = () =>
      acct.health.status === 'token-error' || acct.health.status === 'secret-expired'
        ? ({ kind: 'live-probed', state: 'unknowable' } as const)
        : acct.lastMonitoringError
          ? ({ kind: 'live-probed', state: acct.lastMonitoringErrorCategory === 'unauthorized' ? 'unauthorized' : 'blocked' } as const)
          : activityAt
            ? ({ kind: 'live-probed', state: 'ok', at: activityAt } as const)
            // never probed: an operator DECLARATION renders disclosed-not-provable — visually distinct, never ok
            : acct.declaredGrants?.monitoringReader
              ? ({ kind: 'disclosed-not-provable' } as const)
              : ({ kind: 'none' } as const);
    return AZURE_LEAST_PRIV.map((row) => {
      if (row.status === 'denied') return { ...row, evidence: { kind: 'none' } };
      // A5: the Monitoring row carries the LIVE probe evidence (declared only as the pre-probe fallback)
      if (row.capability.startsWith('Activity-Log read')) return { ...row, evidence: monitoringEv() };
      if (row.capability.startsWith('Billed cost')) return { ...row, evidence: costEv() };
      if (row.capability.startsWith('Networking manage'))
        return { ...row, evidence: acct.declaredGrants?.networkContributor ? { kind: 'disclosed-not-provable' } : { kind: 'none' } };
      /**
       * ONE PROBE PROVES ONE THING (2026-09-25, finding `permissions-screen-reuses-one-probe-as-evidence-for-many`).
       *
       * The inventory probe LISTS virtual machines. Its evidence used to be handed to every unmatched row through a
       * catch-all, and the comment beside it claimed only "read/quota rows ride the inventory probe" — but the rows
       * reaching it included **root guest command execution**, start/deallocate + tag writes, adopt-an-existing-VM
       * and the checkAccess row. A customer whose LIST succeeded read "verified ok" beside running commands as root
       * inside their machines. The comment was wrong about its own code, which is the §1.6 rule-5 shape exactly.
       *
       * So: the read row that the probe actually performs carries it, and every other row carries `none` — rendered
       * as "not verified", which is the truth. A write right is proven by the write-access check or not at all.
       */
      if (row.capability.startsWith('List & read managed VMs')) return { ...row, evidence: roleEv() };
      return { ...row, evidence: { kind: 'none' } as const };
    });
  }
}

@Controller('mt/permissions')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtPermissionsController {
  constructor(private readonly permissions: MtPermissionsService) {}

  /** Oversight read (admin/auditor) — matches the SaaS nav + the sensitivity of the access posture.
   *  `?accountId=` joins the rows with that account's live verify evidence (400 on a non-string shape). */
  @Get()
  @OrgRoles('org-admin', 'auditor')
  list(@CurrentOrg() ctx: OrgContext, @Query('accountId') accountId?: string): Promise<MtPermissionRow[]> {
    if (accountId !== undefined && (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > 128))
      throw new BadRequestException('accountId must be a non-empty string');
    return this.permissions.list(ctx, accountId);
  }
}

@Module({
  imports: [OrgModule, MtAccountsModule],
  controllers: [MtPermissionsController],
  providers: [MtPermissionsService],
})
export class MtPermissionsModule {}
