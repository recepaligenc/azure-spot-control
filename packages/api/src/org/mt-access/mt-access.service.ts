/**
 * The Access bounded context application service (M10) — orchestration only; the DECISIONS are the PURE domain
 * (lockdown-model + drift-check), the SDK is the GATE-D `NetworkControlPort` at the edge (§3.6).
 *
 * Every read/mutation resolves the box via the org-scoped `BoxAccessResolver` (a cross-org id never resolves → 404,
 * IDOR closed — §5). Mutations re-check role at the controller (`OrgRolesGuard`) AND audit. A `correlationId` threads
 * set→observe→diff→event→audit (§3.7). Access mode is reachability POLICY in OUR DB — it never touches a power-intent
 * tag (the reconciler stays read-only on intent — DOMAIN §2).
 *
 * SAFE slice (design §8): set-mode (policy) · lockdown-PLAN (pure) · drift-CHECK (observe via the port + diff + cache
 * + event) · private-PLAN (pure, capability-gated). GATE-D (owner-run, live): lockdown-APPLY · private-PROVISION —
 * these call the port's live mutators, which THROW `GateDRequiredError` before any SDK call unless the owner flag is
 * set (§8.1), so no live customer-network mutation can fire here.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { requireGeneration } from '../../azure/ownership-names';
import { computeIntendedRuleSet, validateAppPorts, validateActivatorSource, ACCESS_MODEL_VERSION } from './lockdown-model';
import { validateCidr } from '../../azure/network-posture';
import { diffRuleSet } from './drift-check';
import { NetworkError } from './access-errors';
import { ACCESS_STORE, type AccessStore, type AccessDriftDoc } from './access-store';
import { ACCESS_EVENTS, type AccessEvents } from './access-events';
import { NETWORK_CONTROL, type NetworkControlPort } from './network-control.port';
import { BOX_ACCESS_RESOLVER, type BoxAccessResolver, type ResolvedBox } from './box-access-resolver';
import type {
  AccessEventReason,
  AccessMode,
  ActivatorSourceV1,
  AccessViewV1,
  AccessDriftReportV1,
  IntendedRuleSetResultV1,
  LockdownPlanV1,
  MgmtAccessKind,
  MgmtPolicyV1,
  PrivatePlanV1,
  SetAccessDefaultsInputV1,
  SetAccessModeInputV1,
} from '../../../../contracts/src/m10-access-modes';

const VALID_MODES: AccessMode[] = ['public', 'private'];
const DEFAULT_APP_PORTS = [443];

/** The honest IP cost line (DOMAIN §3) — a stopped box is NEVER shown as free. */
function costLine(mode: AccessMode): { line: string; hasStaticIpCost: boolean } {
  if (mode === 'private') {
    return { line: 'no public IP cost; private reach (Bastion/SSM/PrivateLink) bills ~$140/mo standing', hasStaticIpCost: false };
  }
  return {
    line: 'a kept static public IP bills 24/7 — even while the box is stopped — on top of disk; a stopped box is not free',
    hasStaticIpCost: true,
  };
}

@Injectable()
export class MtAccessService {
  private readonly log = new Logger(MtAccessService.name);

  constructor(
    @Inject(ACCESS_STORE) private readonly store: AccessStore,
    @Inject(BOX_ACCESS_RESOLVER) private readonly resolver: BoxAccessResolver,
    private readonly audit: MongoAuditRepo,
    @Inject(NETWORK_CONTROL) private readonly net: NetworkControlPort,
    @Inject(ACCESS_EVENTS) private readonly events: AccessEvents,
  ) {}

  // ── Set per-box access mode (SAFE policy write — no cloud mutation) ────────────────────────────────────────────
  async setAccessMode(ctx: OrgContext, boxId: string, input: SetAccessModeInputV1, correlationId: string): Promise<AccessViewV1> {
    // strict validation BEFORE any resolve/write (whitelist; reject unknown modes / bad ports / mgmt ports)
    if (!input || !VALID_MODES.includes(input.mode)) {
      throw new NetworkError('invalid_app_ports', 'setAccessMode', { orgId: ctx.orgId }, `invalid access mode: ${String(input?.mode)}`);
    }
    const appPorts = input.appPorts ?? DEFAULT_APP_PORTS;
    const ports = validateAppPorts(appPorts);
    if (!ports.ok && input.mode === 'public') {
      throw new NetworkError('invalid_app_ports', 'setAccessMode', { orgId: ctx.orgId, boxAzureId: boxId });
    }
    const box = await this.resolver.resolveBox(ctx, boxId); // cross-org id → NotFound (IDOR closed)
    const mgmtAccess: MgmtAccessKind = input.mgmtAccess ?? (input.mode === 'public' ? 'ssh-key' : 'bastion');
    const meta = { setBy: ctx.userId, setAt: this.iso(), appPorts: ports.ok ? ports.ports : DEFAULT_APP_PORTS, mgmtAccess };
    await this.resolver.writeAccessMode(ctx, boxId, { accessMode: input.mode, accessModeMeta: meta });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: `access-mode-set:${input.mode}`, detail: `ports ${meta.appPorts.join(',')}`, vmAzureId: boxId });
    this.events.emit({ type: 'access.mode-set.v1', orgId: ctx.orgId, accountId: box.accountId, boxAzureId: boxId, mode: input.mode, setBy: ctx.userId, correlationId, at: meta.setAt });
    this.log.log(`access-mode set org=${ctx.orgId} box=${boxId} mode=${input.mode} corr=${correlationId}`);
    return this.viewFor(ctx, box, { accessMode: input.mode, accessModeMeta: meta });
  }

  // ── Org access defaults (default mode + activator source + admin CIDR) ─────────────────────────────────────────
  async setDefaults(ctx: OrgContext, input: SetAccessDefaultsInputV1, correlationId: string): Promise<void> {
    if (!input || !VALID_MODES.includes(input.defaultAccessMode)) {
      throw new NetworkError('invalid_app_ports', 'setDefaults', { orgId: ctx.orgId }, 'invalid default access mode');
    }
    // STRUCTURAL validation of the request-supplied activator source (confused-deputy/SSRF §5): reject an unknown
    // cloud / wrong-shape / empty-id / over-broad `/0` source — request input never becomes an unverified rule source.
    let activatorSource: ActivatorSourceV1 | null = null;
    if (input.activatorSource != null) {
      const v = validateActivatorSource(input.activatorSource);
      if (!v.ok) {
        throw new NetworkError('cidr_too_broad', 'setDefaults', { orgId: ctx.orgId }, `activator source rejected — ${v.reason}`);
      }
      activatorSource = v.value;
    }
    // The admin CIDR (public-mode SSH source) is validated too — an over-broad `/0`/`*` is rejected, never written.
    if (input.adminCidr != null) {
      const c = validateCidr(input.adminCidr);
      if (!c.ok) {
        throw new NetworkError('cidr_too_broad', 'setDefaults', { orgId: ctx.orgId }, `admin CIDR rejected — ${c.reason}`);
      }
    }
    await this.resolver.writeDefaults(ctx, {
      defaultAccessMode: input.defaultAccessMode,
      activatorSource: activatorSource ?? null,
      adminCidr: input.adminCidr ?? null,
    });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: `access-defaults-set:${input.defaultAccessMode}` });
    this.log.log(`access-defaults set org=${ctx.orgId} mode=${input.defaultAccessMode} corr=${correlationId}`);
  }

  // ── Compute the lockdown PLAN (PURE — SAFE, no cloud call) ─────────────────────────────────────────────────────
  async lockdownPlan(ctx: OrgContext, boxId: string, correlationId: string): Promise<LockdownPlanV1> {
    const box = await this.resolver.resolveBox(ctx, boxId);
    const result = await this.computeIntended(ctx, box);
    this.log.debug(`lockdown-plan org=${ctx.orgId} box=${boxId} ok=${result.ok} corr=${correlationId}`);
    return { boxAzureId: boxId, result, intendedVersion: result.ok ? result.ruleSet.modelVersion : null };
  }

  // ── Detect drift (observe via the mocked port + the PURE diff + cache + event) — SAFE, fail-closed ─────────────
  async driftCheck(ctx: OrgContext, boxId: string, correlationId: string): Promise<AccessDriftReportV1> {
    const box = await this.resolver.resolveBox(ctx, boxId);
    const intended = await this.computeIntended(ctx, box);

    // the model itself can fail closed (no activator / bad ports) → the drift status mirrors that, no observe needed
    if (!intended.ok) {
      const reason: AccessEventReason = intended.reason === 'invalid-app-ports' ? 'invalid-app-ports'
        : intended.reason === 'shared-rule-container' ? 'shared-rule-container' : 'activator-not-onboarded';
      const report = diffRuleSet(this.placeholderObserved(box), { ...PLACEHOLDER_INTENDED, modelVersion: ACCESS_MODEL_VERSION }, { reason, orgNonce: box.nonce });
      await this.persistDrift(ctx, box, report, reason, correlationId);
      return report;
    }

    // observe — read-only; a forbidden/transient failure is a TYPED reason, never a crash, never `conformant`
    let reason: AccessEventReason = 'observed';
    let observed;
    try {
      observed = await this.net.observe(box.account, box.locator);
    } catch (e) {
      reason = this.observeFailureReason(e);
      // fail-closed: an observe failure is `unknown` (an unread NSG is NEVER assumed conformant — §4). A KNOWN typed
      // NetworkError is an expected boundary failure (warn); an UNEXPECTED exception (an adapter/programming bug) is
      // surfaced at ERROR with the cause so it is DIAGNOSABLE, never silently swallowed (§1.1/§3.7).
      if (e instanceof NetworkError) {
        this.log.warn(`observe failed org=${ctx.orgId} box=${boxId} reason=${reason} corr=${correlationId}`);
      } else {
        this.log.error(`observe threw an UNEXPECTED error org=${ctx.orgId} box=${boxId} reason=${reason} corr=${correlationId}`, e instanceof Error ? e.stack : String(e));
      }
      const report = diffRuleSet(this.placeholderObserved(box), intended.ruleSet, { reason, orgNonce: box.nonce });
      await this.persistDrift(ctx, box, report, reason, correlationId);
      return report;
    }

    const report = diffRuleSet(observed, intended.ruleSet, { reason: 'observed', orgNonce: box.nonce });
    await this.persistDrift(ctx, box, report, 'observed', correlationId);
    if (report.status === 'bypass-open') {
      this.log.warn(`bypass-open drift org=${ctx.orgId} box=${boxId} corr=${correlationId}`); // public-mode fail-closed-loud
    }
    return report;
  }

  // ── Compute the private-access infra PLAN (PURE — SAFE, capability-gated) ──────────────────────────────────────
  async privatePlan(ctx: OrgContext, boxId: string, correlationId: string): Promise<PrivatePlanV1> {
    const box = await this.resolver.resolveBox(ctx, boxId);
    const caps = this.net.capabilities(box.cloud);
    if (!caps.supportsPrivateMode || !caps.privateInfraKind) {
      return { boxAzureId: boxId, plan: null, unavailableReason: 'mode_unsupported_on_cloud' };
    }
    const kind = caps.privateInfraKind;
    // ordered plan: provision the private reach BEFORE detaching the public IP, so the box is never left unreachable
    const steps = [
      `provision ${kind} private access in account ${box.accountId} (owner-run, GATE-D)`,
      'verify private reach is established',
      'then detach the public IP (active sessions over the public IP will drop)',
    ];
    this.log.debug(`private-plan org=${ctx.orgId} box=${boxId} kind=${kind} corr=${correlationId}`);
    return { boxAzureId: boxId, plan: { infraKind: kind, steps, detachPublicIp: true }, unavailableReason: null };
  }

  // ── GATE-D live mutators (throw before any SDK call unless the owner flag is set — §8.1) ───────────────────────
  async lockdownApply(ctx: OrgContext, boxId: string, correlationId: string): Promise<{ converged: boolean }> {
    const box = await this.resolver.resolveBox(ctx, boxId);
    const intended = await this.computeIntended(ctx, box);
    if (!intended.ok) {
      throw new NetworkError(
        intended.reason === 'invalid-app-ports' ? 'invalid_app_ports' : intended.reason === 'shared-rule-container' ? 'shared_nsg' : 'activator_source_unknown',
        'lockdownApply', { orgId: ctx.orgId, boxAzureId: boxId, correlationId },
      );
    }
    // ⛔ GATE-D — the port's live mutator re-enforces the isolation gate ITSELF and throws GateDRequiredError unless
    // the owner opened the flag. No event/audit of success is emitted unless a live apply + verifying re-observe converge.
    const observed = await this.net.applyRuleSet(box.account, box.nonce, box.locator, intended.ruleSet);
    const report = diffRuleSet(observed, intended.ruleSet, { reason: 'observed', orgNonce: box.nonce });
    const converged = report.status === 'conformant';
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'lockdown-applied', detail: `converged ${converged}`, vmAzureId: boxId });
    this.events.emit({ type: 'access.lockdown-applied.v1', orgId: ctx.orgId, accountId: box.accountId, boxAzureId: boxId, converged, intendedVersion: intended.ruleSet.modelVersion, correlationId, at: this.iso() });
    if (!converged) throw new NetworkError('apply_not_converged', 'lockdownApply', { orgId: ctx.orgId, boxAzureId: boxId, correlationId });
    return { converged };
  }

  async privateProvision(ctx: OrgContext, boxId: string, correlationId: string): Promise<{ infraKind: string }> {
    const box = await this.resolver.resolveBox(ctx, boxId);
    const plan = await this.privatePlan(ctx, boxId, correlationId);
    if (!plan.plan) throw new NetworkError('mode_unsupported_on_cloud', 'privateProvision', { orgId: ctx.orgId, boxAzureId: boxId });
    // ⛔ GATE-D — throws GateDRequiredError before any SDK call unless the owner opened the flag.
    const ref = await this.net.provisionPrivateAccess(box.account, box.nonce, box.locator, plan.plan);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'private-infra-provisioned', detail: ref.infraKind, vmAzureId: boxId });
    this.events.emit({ type: 'access.private-provisioned.v1', orgId: ctx.orgId, accountId: box.accountId, boxAzureId: boxId, infraKind: ref.infraKind, correlationId, at: this.iso() });
    return { infraKind: ref.infraKind };
  }

  // ── The read view (cost disclosure + drift trust signal + capabilities) ───────────────────────────────────────
  async getAccess(ctx: OrgContext, boxId: string): Promise<AccessViewV1> {
    const box = await this.resolver.resolveBox(ctx, boxId);
    const policy = await this.resolver.readAccessMode(ctx, boxId);
    return this.viewFor(ctx, box, policy);
  }

  // ── internals ─────────────────────────────────────────────────────────────────────────────────────────────────
  private async computeIntended(ctx: OrgContext, box: ResolvedBox): Promise<IntendedRuleSetResultV1> {
    const policy = await this.resolver.readAccessMode(ctx, box.boxAzureId);
    const defaults = await this.resolver.readDefaults(ctx);
    const mgmt: MgmtPolicyV1 = { mode: policy.accessMode, adminCidr: defaults.adminCidr };
    const boxShortId = box.boxAzureId.split('/').pop() ?? box.boxAzureId.slice(0, 12);
    return computeIntendedRuleSet(box.cloud, policy.accessMode, defaults.activatorSource ?? undefined, policy.accessModeMeta.appPorts, mgmt, requireGeneration(box.nonce), boxShortId);
  }

  private async persistDrift(ctx: OrgContext, box: ResolvedBox, report: AccessDriftReportV1, reason: AccessEventReason, correlationId: string): Promise<void> {
    const policy = await this.resolver.readAccessMode(ctx, box.boxAzureId);
    const observedAt = this.iso();
    const doc: AccessDriftDoc = {
      _id: box.boxAzureId, orgId: ctx.orgId, accountId: box.accountId, accessMode: policy.accessMode,
      observedAt, status: report.status, findings: report.findings, intendedVersion: report.intendedVersion,
      ownershipProven: report.ownershipProven, correlationId,
    };
    await this.store.for(ctx.orgId).accessDrift().updateOne({ _id: box.boxAzureId }, { $set: doc }, { upsert: true });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: `drift-detected:${report.status}`, vmAzureId: box.boxAzureId });
    this.events.emit({
      type: 'access.drift-detected.v1', orgId: ctx.orgId, accountId: box.accountId, boxAzureId: box.boxAzureId,
      status: report.status, findingKinds: report.findings.map((f) => f.kind), intendedVersion: report.intendedVersion,
      reason, correlationId, at: observedAt,
    });
  }

  private async viewFor(ctx: OrgContext, box: ResolvedBox, policy: { accessMode: AccessMode; accessModeMeta: { appPorts: number[]; mgmtAccess: MgmtAccessKind } }): Promise<AccessViewV1> {
    const cached = await this.store.for(ctx.orgId).accessDrift().findOne({ _id: box.boxAzureId });
    const caps = this.net.capabilities(box.cloud);
    return {
      boxAzureId: box.boxAzureId,
      accessMode: policy.accessMode,
      appPorts: policy.accessModeMeta.appPorts,
      mgmtAccess: policy.accessModeMeta.mgmtAccess,
      drift: cached
        ? { status: cached.status, observedAt: cached.observedAt, intendedVersion: cached.intendedVersion }
        : { status: 'not-checked', observedAt: null, intendedVersion: null },
      cost: costLine(policy.accessMode),
      capabilities: caps,
      // raw rule detail is available only on a proven container (drift cache says so) — role gating is at the controller
      ruleDetailAvailable: !!cached?.ownershipProven,
    };
  }

  private observeFailureReason(e: unknown): AccessEventReason {
    if (e instanceof NetworkError && e.category === 'nsg_forbidden') return 'observe-forbidden';
    return 'observe-unavailable';
  }

  /** A minimal fail-closed observed shape for the model-failed / observe-failed paths (the diff uses only the reason). */
  private placeholderObserved(box: ResolvedBox): ReturnType<typeof emptyObserved> {
    return emptyObserved(box.cloud);
  }

  private iso(): string {
    return new Date().toISOString();
  }
}

// A minimal observed-network placeholder (the drift check on a fail-closed reason only consults the reason, never the rules).
function emptyObserved(cloud: 'azure' | 'aws' | 'gcp') {
  const ownership =
    cloud === 'aws' ? { cloud: 'aws' as const, sgManaged: false, sgOrgNonce: null, attachedInstanceCount: null }
      : cloud === 'gcp' ? { cloud: 'gcp' as const, labelManaged: false, labelOrgNonce: null, targetTagExclusive: null }
        : { cloud: 'azure' as const, nsgScope: 'unknown' as const, nsgManaged: false, nsgOrgNonce: null };
  return {
    hasPublicIp: false, publicIpCidr: null, boxIdentity: { privateIp: null, nicAsgIds: [], tagsOrSas: [] },
    inbound: [], ruleSetOwnership: ownership, posture: 'unknown' as const, providerDefaultRuleNames: [],
  };
}

// A placeholder intended set used only on the model-failed path (the diff there branches on the reason, not the rules).
const PLACEHOLDER_INTENDED = {
  accessMode: 'public' as const,
  enforcement: { kind: 'explicit-deny' as const, rules: [] },
  expectsPublicIp: true,
  modelVersion: ACCESS_MODEL_VERSION,
  guaranteeScope: 'network-reachability' as const,
};
