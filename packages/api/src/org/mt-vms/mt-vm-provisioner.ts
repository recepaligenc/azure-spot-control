import type { CreateWriteJournal } from '../../azure/azure-create-operation';
import { isKept } from './kept-disks.service';
import { SafeAzureError, safeAzureMessage } from '../../azure/azure-error';
import { AzureDeleteOps } from '../../azure/azure-delete-ops.service';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
// VALUE import via the relative contract file (the event-classify.ts pattern): '@idlezero/contracts' resolves only
// for type-imports in the api image (main = src/index.ts, not shipped) — a bare value import crashes at boot.
import { sshPublicKeyError, sshSourceCidrError } from '../../../../contracts/src/m12-create-box';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureNetworkService } from '../../azure/azure-network.service';
import { AzureDiskService } from '../../azure/azure-disk.service';
import { namesFor } from '../../azure/ownership-names';
import { orgClaimTags } from '../../azure/spot-org-gate';
import { creationMarkerTags } from '../../azure/creation-provenance';
import { TAG } from '../../azure/vm-tags';
import { deploymentScheduleTz, isValidTz, resolveScheduleTz } from '../../reconcile-shared/schedule-tz';
import { boundedOverrideUntil } from '../../reconcile-shared/schedule-time';
import { parseHolidays } from '../../reconcile-shared/now';
import type { AccountDoc } from '../repos/accounts.repo';
import type { AccountRef } from '../../azure/azure-credential';
import type { OrgContext } from '../org.service';
import type { CreateServerSpec } from './mt-vms.service';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { liveVmCreateAllowed } from '../../azure/live-vm-create-gate';
import { renderCloudInit, projectLabel } from '../../azure/cloud-init-render';
import type { CreateProgressPort } from '../mt-box-templates/create-journey.service';

/** The ONE image the wizard provisions (create-vm.sh parity — codex R1-MIN10 pin). */
export const CREATE_BOX_IMAGE = { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts-gen2', version: 'latest' } as const;
export const CREATE_BOX_ADMIN_USER = 'azureuser';

/** Thrown when the bounded orchestration exceeds its wall-clock budget. The caller must NOT compensate on this
 *  (the LRO may still land — codex R1-B2): the row is marked, and the tagged resources are discovered by the
 *  worker's next sync either way. */
export class CreateTimeoutError extends Error {
  constructor() {
    super('create orchestration timed out (10 min) — the Azure operation may still complete; the box will appear on the next sync if it does');
  }
}

const ORCHESTRATION_BUDGET_MS = 10 * 60_000;

/**
 * The create-box provisioner (design/CREATE-BOX-LIVE-DESIGN.md §3.2) — fills the `provisionSpotVm` seam.
 *
 * GATE: `IDLEZERO_ALLOW_LIVE_CREATE !== '1'` (read per call, worker-style) → the MOCK path, byte-compatible with
 * the previous inline mock. Flag ON → the LIVE saga under the BOUND ACCOUNT'S OWN service principal (never the
 * host identity, §5.3): preflight names → ensure vnet/subnet → [NSG] → NIC → [static IP] → spot VM → [data disk],
 * every resource tagged managedBy + the org nonce from birth, all inside the account's granted `scopeRg`.
 *
 * Compensation (codex R1-B3): a step failure deletes what THIS attempt created, in reverse order, including the
 * deterministically-named OS disk (`<name>-osdisk` — Azure VM delete does not delete managed disks). The durable
 * org plumbing (vnet/subnet) is deliberately NOT compensated (shared with concurrent creates; ownership-validated
 * on reuse instead). Cleanup failures are logged, never swallowed — then the ORIGINAL typed error is rethrown so
 * the service saga (cap-reservation removal) runs.
 */
/** What a create recorded about the VM and OS disk it made (LIFE-1 Part P1). */
export interface CreationIdentity { createdVmId: string; createdOsDiskId: string | null }

@Injectable()
export class MtVmProvisioner {
  private readonly log = new Logger(MtVmProvisioner.name);

  constructor(
    private readonly creds: MtAzureCredentialFactory,
    private readonly compute: AzureComputeService,
    private readonly network: AzureNetworkService,
    private readonly disks: AzureDiskService,
    // LIFE-1 Part P1: reads the just-created VM's instance id and OS-disk uniqueId (read-only)
    private readonly identityReads: AzureDeleteOps,
  ) {}

  /**
   * Can a LIVE create run right now? BOTH switches must be on (test-box readiness BOX-GATE-01, 2026-10-07):
   *  - `IDLEZERO_ALLOW_LIVE_CREATE=1` — the DEPLOYMENT gate: this server may create real resources at all;
   *  - `ALLOW_LIVE_VM_CREATE=true` — the owner's PER-RUN consent to spend money (live-vm-create-gate.ts, R5/R6).
   * This used to read only the first. The second was checked inside `createSpotVm`, the LAST step — after this
   * provisioner had already built the vnet, the NSG, the NIC and a static public IP, which bills from creation. With
   * consent off, a create therefore made billable resources, refused, and deleted them again (a failed delete left
   * them billing), and the wizard offered "Live" on a server that could not complete one. One predicate now answers
   * for the service's fail-fast check, the wizard's config and this provisioner's own re-check, so the refusal comes
   * before any Azure write. The SDK-side assert stays as the last line for any other caller.
   * Read PER CALL (like the worker's gates) so flipping the env on the running container takes effect.
   */
  static liveEnabled(): boolean {
    return MtVmProvisioner.liveGateOffReason() === null;
  }

  /** WHICH switch is off, in words an operator can act on; null when a live create may run. */
  static liveGateOffReason(): string | null {
    const off = [
      ...(process.env.IDLEZERO_ALLOW_LIVE_CREATE === '1' ? [] : ['IDLEZERO_ALLOW_LIVE_CREATE is not 1 (this server does not allow real creates)']),
      ...(liveVmCreateAllowed() ? [] : ['ALLOW_LIVE_VM_CREATE is not true (no per-run consent to spend money)']),
    ];
    return off.length ? off.join('; ') : null;
  }

  /**
   * The DOUBLE-GATE resolution (owner rule 2026-07-25): the server env flag `IDLEZERO_ALLOW_LIVE_CREATE` is the OUTER
   * deployment gate (no live create possible where it is off — prod safety); the per-box `provisionMode` is the INNER
   * choice. PURE (no I/O), so it is trivially testable and used identically by the service (fail-fast pre-check) and
   * this provisioner (defense-in-depth).
   *  - `live` + gate ON  → live.   `live` + gate OFF → REFUSE (a UI/client must never force a real spend past the gate).
   *  - `mock`            → mock (always, even when the gate is on — the per-box opt-out).
   *  - OMITTED           → follow the gate (backward-compat: gate on → live, gate off → mock).
   */
  static resolveLiveDecision(mode: 'mock' | 'live' | undefined, gateOn: boolean, offReason?: string | null): { live: boolean; refuse?: string } {
    if (mode === 'live' && !gateOn) {
      return { live: false, refuse: `live create requested but the server live gate is off (${offReason || 'IDLEZERO_ALLOW_LIVE_CREATE and ALLOW_LIVE_VM_CREATE must both be on'}) — pick mock, or ask the owner to enable the gate` };
    }
    return { live: mode === 'live' ? true : mode === 'mock' ? false : gateOn };
  }

  /**
   * The `manualOverrideUntil` a fresh box is born with: the ISO instant of the schedule's next CLOSE, or '' (sticky)
   * when the box has no schedule. The schedule is read back from its own tags with the worker's parser
   * (`parseSchedule`), so the bound is computed from exactly the window the worker will see.
   *
   * ZONE: `scheduleTz` is the zone `MtVmsService.createServer` resolved with the worker's own chain (box tz -> org
   * default -> SCHEDULE_TZ), so the bound lands on the same wall-clock close the worker enforces. Called without it
   * (a direct caller that did not resolve the org default), the zone falls back to the box's own tag then the
   * deployment default — the org-default layer is not available here, and that is the only edge left open.
   * If the window has no usable close (`nextScheduleClose` is null — no active days), the override stays sticky
   * (fail-open: the pre-OVERRIDE=NONE behaviour).
   */
  private static birthOverrideUntil(scheduleTags: Record<string, string>, scheduleTz?: string): string {
    const tz = isValidTz(scheduleTz) ? scheduleTz : resolveScheduleTz(scheduleTags, deploymentScheduleTz());
    return boundedOverrideUntil(scheduleTags, tz, Date.now(), parseHolidays());
  }

  /**
   * @param onIdentity LIFE-1 Part P1: called inside the create flow right after the VM exists, with the VM's instance
   *   id and its OS disk's uniqueId, so the box record can prove later which OS disk the app made. Runs in the flow
   *   itself, so it still happens when the HTTP race has already timed out.
   */
  async provision(ctx: OrgContext, account: AccountDoc, spec: CreateServerSpec, id: string,
    onIdentity?: (identity: CreationIdentity) => Promise<void>, progress?: CreateProgressPort): Promise<string> {
    const offReason = MtVmProvisioner.liveGateOffReason(); // read ONCE: the decision and its message agree
    const decision = MtVmProvisioner.resolveLiveDecision(spec.provisionMode, offReason === null, offReason);
    if (decision.refuse) throw new BadRequestException(decision.refuse); // defense-in-depth (the service already fail-fast checked)
    if (!decision.live) {
      // the mock path writes no Azure tags at all (nothing exists in Azure): the purpose lives on the box record only
      this.log.log(`[mock] provisioning spot VM ${spec.name} (${spec.size}/${spec.region}) for org ${ctx.orgId} — mode=${spec.provisionMode ?? 'gate'}${spec.environment ? ` environment=${spec.environment}` : ''} (live gate ${offReason === null ? 'on' : `off: ${offReason}`})`);
      return `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${id}`;
    }

    // ---- live-path input gates (fail BEFORE any ARM call; §5.1 — precise, typed refusals) ----
    const rg = account.scopeRg ?? null;
    if (!rg) {
      throw new BadRequestException('no-granted-scope: this account has no granted resource group — grant an RG-scoped role (docs/AZURE-RBAC-CREATE.md) and set it on the account before creating boxes');
    }
    const sshPublicKey = (spec.sshPublicKey ?? '').trim();
    const keyErr = sshPublicKey ? sshPublicKeyError(sshPublicKey) : 'sshPublicKey is required for a live create';
    if (keyErr) throw new BadRequestException(keyErr);
    const publicIp = spec.publicIp !== false; // default true (contract)
    const sshSourceCidr = (spec.sshSourceCidr ?? '').trim();
    if (publicIp) {
      const cidrErr = sshSourceCidr ? sshSourceCidrError(sshSourceCidr) : 'sshSourceCidr is required when the box gets a public IP — a box is never created internet-open (design §3.1b)';
      if (cidrErr) throw new BadRequestException(cidrErr);
    }

    // cloud-init rendered HERE, before any ARM call (review P-1): the project is only a comment label, so an unusable
    // one is replaced, never refused; a bad admin user is a programming error and must surface before anything bills
    const customData = renderCloudInit({ project: projectLabel(spec.project, spec.name), adminUser: CREATE_BOX_ADMIN_USER });

    const ref = await this.creds.toAccountRef(trustedScopeFromContext(ctx), account);
    const nonce = account.spOrgNonce;
    const scheduleTags: Record<string, string> = spec.schedule?.enabled
      ? {
          [TAG.scheduleEnabled]: 'true',
          ...(spec.schedule.openUk ? { [TAG.openUk]: spec.schedule.openUk } : {}),
          ...(spec.schedule.closeUk ? { [TAG.closeUk]: spec.schedule.closeUk } : {}),
          [TAG.days]: (spec.schedule.days ?? []).join(','),
          ...(isValidTz(spec.schedule.tz) ? { [TAG.scheduleTz]: spec.schedule.tz } : {}),
        }
      : {};
    // orgClaimTags LAST would be wrong here — managedBy/spotOrg must win over the optional tags, so spread them last.
    const tags: Record<string, string> = {
      ...(spec.project ? { [TAG.project]: spec.project } : {}),
      // UI-P1-003 wave 6: the wizard's purpose, already whitelisted at the DTO (BOX_ENVIRONMENTS) — a label, not an intent
      ...(spec.environment ? { [TAG.environment]: spec.environment } : {}),
      // active-hours schedule set at birth (TZ-3): the worker reads these tags + converges power in the box's own
      // tz (scheduleTz → org default → env). Written only when ENABLED and already service-validated (open<close,
      // ISO days, real IANA tz). The run override below still wins first (box runs once before the schedule reaps
      // it); after it expires, the schedule governs. tz written only when a real zone was supplied.
      ...scheduleTags,
      // bounded run override: a fresh box boots once and stays up until its next scheduled close
      // (manualOverrideUntil); after that the schedule governs. Without a schedule the override is sticky
      // (create-vm.sh parity). Owner decision OVERRIDE=NONE, 2026-10-27 — before this, the override was sticky in
      // both cases and a scheduled box never slept (Codex 2026-10-26 finding 3).
      [TAG.manualOverride]: 'run',
      [TAG.manualOverrideUntil]: MtVmProvisioner.birthOverrideUntil(scheduleTags, spec.scheduleTz),
      // provenance back to the reservation row (codex R2-B1): a late-landing VM is matched to its pending row
      [namesFor(nonce).createId]: id,
      ...orgClaimTags(nonce),
      // the creation marker (LIFE-1 Part P): every resource this create makes carries it; reused ones never get it
      ...creationMarkerTags(nonce),
    };

    let timedOut = false;
    let rejectRace: ((err: Error) => void) | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      // HARD bound too (codex R3-M3): a hung LRO must not hold the HTTP request open past the budget — the
      // race below rejects NOW; the in-flight orchestration keeps running detached (its late failure still
      // compensates; a late SUCCESS is the tagged, reaper-resolved case — never deleted blind).
      rejectRace?.(new CreateTimeoutError());
    }, ORCHESTRATION_BUDGET_MS);
    const checkpoint = (step: string) => {
      // Cooperative budget check BETWEEN steps: we never abandon a step mid-LRO (unknown terminal state — R1-B2);
      // the budget fires at the next boundary, the caller marks the row, nothing is deleted blind.
      if (timedOut) throw new CreateTimeoutError();
      this.log.log(`create-box ${spec.name} (org ${ctx.orgId}): ${step}`);
    };

    const created = { nsg: false, nic: false, ip: false, vm: false };
    const raceTimeout = new Promise<never>((_, rej) => {
      rejectRace = rej;
    });
    // Compensation lives ON THE FLOW ITSELF (codex R4-M1): a non-timeout failure compensates even when the
    // race already returned CreateTimeoutError to the caller — a detached late failure must not orphan billable
    // resources. Timeout errors (from a checkpoint) still skip compensation (unknown terminal state, R1-B2).
    const flow = this.liveFlow(ctx, ref, rg, nonce, spec, sshPublicKey, sshSourceCidr, publicIp, tags, customData, created, checkpoint, onIdentity, progress)
      .catch(async (err) => {
        if (!(err instanceof CreateTimeoutError)) await this.compensate(ref, rg, spec.name, created, progress);
        throw err;
      });
    flow.catch(() => undefined); // detached-path unhandled-rejection guard; the race still surfaces the error when it wins
    try {
      return await Promise.race([flow, raceTimeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The live saga body (raced against the wall-clock budget above). Mutates `created` so the caller's
   *  compensation sees exactly what this attempt made, even when the race already returned. */
  private async liveFlow(
    ctx: OrgContext,
    ref: AccountRef,
    rg: string,
    nonce: string,
    spec: CreateServerSpec,
    sshPublicKey: string,
    sshSourceCidr: string,
    publicIp: boolean,
    tags: Record<string, string>,
    customData: string,
    created: { nsg: boolean; nic: boolean; ip: boolean; vm: boolean },
    checkpoint: (step: string) => void,
    onIdentity?: (identity: CreationIdentity) => Promise<void>,
    progress?: CreateProgressPort,
  ): Promise<string> {
    {
      // REQ-BOX-TEMPLATE (design §3.2 R4-05): `intend` is AWAITED before each Azure write, so a journal that cannot be written
      // stops the create before anything is sent; `verified` follows each read-back. Both are no-ops for an id-less create.
      const armId = (provider: string, type: string, name: string) =>
        `/subscriptions/${ref.subscriptionId}/resourceGroups/${rg}/providers/${provider}/${type}/${name}`;
      const intend = (key: Parameters<CreateProgressPort['intend']>[0], name: string, id: string | null) => progress?.intend(key, name, id);
      const journals = (...keys: Parameters<NonNullable<CreateProgressPort['operation']>>[0]): [] | [CreateWriteJournal] =>
        progress?.operation ? [(event) => progress.operation!(keys, event)] : [];
      const verified = (key: Parameters<CreateProgressPort['verified']>[0], instanceId: string | null = null) => progress?.verified(key, instanceId);
      checkpoint('preflight');
      if (await this.compute.vmExists(ref, rg, spec.name)) {
        throw new BadRequestException(`a VM named "${spec.name}" already exists in ${rg} — pick another name (never overwritten)`);
      }

      checkpoint('network plumbing');
      const subnetId = await this.network.ensureVnetSubnet(ref, rg, spec.region, nonce);

      let nsgId: string | undefined;
      if (publicIp) {
        checkpoint('nsg');
        await intend('nsg', `${spec.name}-nsg`, armId('Microsoft.Network', 'networkSecurityGroups', `${spec.name}-nsg`));
        nsgId = await this.network.createNsgWithSshRule(ref, rg, `${spec.name}-nsg`, spec.region, sshSourceCidr, tags, ...journals('nsg'));
        created.nsg = true;
        await verified('nsg');
      }

      checkpoint('nic');
      await intend('nic', `${spec.name}-nic`, armId('Microsoft.Network', 'networkInterfaces', `${spec.name}-nic`));
      await this.network.createNic(ref, rg, `${spec.name}-nic`, spec.region, subnetId, tags, { nsgId, orgNonce: nonce }, ...journals('nic'));
      created.nic = true;
      await verified('nic');
      const nicId = `/subscriptions/${ref.subscriptionId}/resourceGroups/${rg}/providers/Microsoft.Network/networkInterfaces/${spec.name}-nic`;

      if (publicIp) {
        checkpoint('public ip');
        await intend('public-ip', `${spec.name}-ip`, armId('Microsoft.Network', 'publicIPAddresses', `${spec.name}-ip`));
        // created.ip only if THIS attempt created the IP (a reused existing one is never compensated — BOX-PROV-02)
        created.ip = (await this.network.attachPublicIp(ref, rg, `${spec.name}-nic`, spec.region, `${spec.name}-ip`, nonce, tags, ...journals('public-ip', 'nic'))).created;
        await verified('public-ip');
      }

      checkpoint('vm');
      // the VM write also makes the deterministically-named OS disk (`createSpotVm` pins osDisk.name = `<name>-osdisk`)
      await intend('os-disk', `${spec.name}-osdisk`, armId('Microsoft.Compute', 'disks', `${spec.name}-osdisk`));
      await intend('vm', spec.name, armId('Microsoft.Compute', 'virtualMachines', spec.name));
      const made = await this.compute.createSpotVm(ref, {
        rg,
        name: spec.name,
        region: spec.region,
        size: spec.size,
        image: CREATE_BOX_IMAGE,
        nicId,
        adminUsername: CREATE_BOX_ADMIN_USER,
        sshPublicKey,
        maxPrice: spec.maxPrice ?? -1,
        tags,
        osDiskGb: spec.osDiskGb,
        // the same cloud-init create-vm.sh boots with: /data mount, compose autostart and the spot-eviction watcher
        // (owner decision WATCHER=WIRE, 2026-10-27 — app-created boxes used to boot with no in-VM eviction preparation)
        customData,
      }, ...journals('vm', 'os-disk'));
      created.vm = true;
      const azureId = made.id;
      await verified('vm', made.vmId);
      await this.captureIdentity(ref, made, spec.name, onIdentity, progress);

      if (spec.existingDataDiskId) {
        // LIFE-1 Part D5: the KEPT disk the service already checked. Attached with deleteOption Detach, so if a later
        // step fails, the compensation's VM delete only DETACHES it — an existing disk is never deleted by a create.
        checkpoint('data disk (kept)');
        // re-checked RIGHT BEFORE attaching (review W5-F1): minutes passed since the pre-spend check, and the disk must
        // still be that same instance, still the app's, still unattached — otherwise the create fails and compensates
        const kept = await this.identityReads.readResource(ref, 'disk', spec.existingDataDiskId);
        if (!kept || !spec.existingDataDiskInstanceId || kept.instanceId !== spec.existingDataDiskInstanceId || !isKept(kept, nonce)) {
          throw new SafeAzureError('the kept disk changed since the create was checked (replaced, attached elsewhere or no longer the app\'s) — it was not attached');
        }
        // (a kept disk already exists, so it is NOT an `intended` resource — compensation never deletes it; it is only `verified`)
        await this.disks.attachExistingDisk(ref, rg, spec.name, spec.existingDataDiskId, ...journals('vm'));
        if (progress) await this.verifyDataDisk(ref, azureId, spec.existingDataDiskId, kept.instanceId, progress);
      } else if ((spec.dataDiskGb ?? 0) > 0) {
        checkpoint('data disk');
        if (progress) {
          await this.disks.attachDisk(ref, rg, spec.name, spec.dataDiskGb!, 'Premium_LRS', nonce, tags, journals('data-disk')[0],
            async (name, id) => { await intend('data-disk', name, id); });
        } else await this.disks.attachDisk(ref, rg, spec.name, spec.dataDiskGb!, 'Premium_LRS', nonce, tags);
        if (progress) await this.verifyDataDisk(ref, azureId, null, null, progress);
      }

      checkpoint('done');
      return azureId;
    }
  }

  /**
   * Read the VM back after the data disk step and record `data-disk` as verified only if it is really in the VM's disk list
   * (REQ-BOX-TEMPLATE R4-02: "present in the VM's disk list"). A kept disk must be that very disk; a new one is any data disk.
   * Not read back ⇒ not verified ⇒ the hand-over marks the box `landed-incomplete` and the kept-disk reference stays reserved.
   */
  private async verifyDataDisk(ref: AccountRef, vmId: string, keptDiskId: string | undefined | null, keptInstanceId: string | null,
    progress: CreateProgressPort): Promise<void> {
    let present = false;
    try {
      const vm = await this.identityReads.readVm(ref, vmId);
      present = !!vm && (keptDiskId ? vm.dataDisks.some((d) => d.id.toLowerCase() === keptDiskId.toLowerCase()) : vm.dataDisks.length > 0);
    } catch (err) {
      // the disk step itself succeeded; a failed read-back must not fail (and then compensate) a create that worked — it is left
      // unverified, which the hand-over reports as `landed-incomplete` and which keeps the hold and the reference reserved
      this.log.error(`create-box: the data disk could not be read back from the VM (${safeAzureMessage(err)}) — left unverified`);
    }
    if (present) await progress.verified('data-disk', keptInstanceId);
  }

  /**
   * LIFE-1 Part P1 — record which VM instance and which OS disk THIS create made, before the flow's next step. The OS
   * disk carries no tag, so this recorded uniqueId is the only proof a later Delete accepts for it. A failed read or
   * write does NOT fail the create (the VM exists and bills; failing would only orphan it): the box is simply left
   * without that proof, and Delete keeps its OS disk and lists it. Logged as an error, never silent; and nothing fills
   * the id in later, because a later read could see a swapped disk and adopt it as the app's.
   */
  private async captureIdentity(ref: AccountRef, made: { id: string; vmId: string | null; osDiskId: string | null }, name: string,
    onIdentity?: (identity: CreationIdentity) => Promise<void>, progress?: CreateProgressPort): Promise<void> {
    if (!onIdentity) return;
    try {
      // the CREATE's own answer is the authority on which instance and which OS disk it made (review W4B-C1): the
      // read below only adds the disk's uniqueId, and is accepted only if it still shows that same VM and that disk
      if (!made.vmId || !made.osDiskId) throw new Error('the create answer named no instance id or OS disk');
      const vm = await this.identityReads.readVm(ref, made.id);
      if (!vm || vm.vmId !== made.vmId) throw new Error('the VM at this address is no longer the one this create made');
      if (!vm.osDisk || vm.osDisk.id.toLowerCase() !== made.osDiskId.toLowerCase()) throw new Error('the VM\'s OS disk is not the one this create made');
      const os = await this.identityReads.readResource(ref, 'disk', made.osDiskId);
      if (!os?.instanceId || (os.attachedTo ?? '').toLowerCase() !== made.id.toLowerCase()) throw new Error('the OS disk could not be confirmed as attached to this VM');
      await onIdentity({ createdVmId: made.vmId, createdOsDiskId: os.instanceId });
      await progress?.verified('os-disk', os.instanceId); // the OS disk was read back as attached to this very VM
    } catch (err) {
      this.log.error(`create-box ${name}: the creation identity was NOT recorded (${safeAzureMessage(err)}) — the box works, but a later Delete will keep its OS disk and list it as not provably the app's`);
    }
  }

  /** Reverse-order best-effort cleanup of what THIS attempt created, respecting attachments (codex R2-M3):
   *  VM first (waited — it holds the NIC), then its OS disk, then NIC (holds NSG + IP refs), then IP, then NSG.
   *  Failures logged loudly, never swallowed silently. */
  private async compensate(ref: AccountRef, rg: string, name: string, created: { nsg: boolean; nic: boolean; ip: boolean; vm: boolean }, progress?: CreateProgressPort): Promise<void> {
    const operation = (key: Parameters<CreateProgressPort['deleted']>[0]): [] | [CreateWriteJournal] =>
      progress?.operation ? [(event) => progress.operation!([key], event)] : [];
    const step = async (what: string, run: () => Promise<unknown>, journal?: { key: Parameters<CreateProgressPort['deleted']>[0]; name: string }) => {
      try {
        await run();
        // the delete was AWAITED to terminal success: the only operation evidence the app can record (see create-evidence.ts)
        if (journal) await progress?.deleted(journal.key, journal.name);
      } catch (err) {
        this.log.error(`create-box compensation: ${what} cleanup failed for ${name} in ${rg} — MANUAL CLEANUP may be needed: ${(err as Error).message}`);
      }
    };
    if (created.vm) {
      await step('vm', () => this.compute.deleteVm(ref, rg, name, { deleteDisks: false, deletePublicIp: false }, true, ...operation('vm')), { key: 'vm', name });
      // Azure VM delete does NOT delete managed disks (R1-B3) — the deterministically-named OS disk goes explicitly
      // (createSpotVm pins osDisk.name = `<name>-osdisk`).
      await step('os disk', () => this.disks.deleteDisk(ref, rg, `${name}-osdisk`, ...operation('os-disk')), { key: 'os-disk', name: `${name}-osdisk` });
    }
    if (created.nic) await step('nic', () => this.network.deleteNic(ref, rg, `${name}-nic`, ...operation('nic')), { key: 'nic', name: `${name}-nic` });
    if (created.ip) await step('public ip', () => this.network.deletePublicIp(ref, rg, `${name}-ip`, ...operation('public-ip')), { key: 'public-ip', name: `${name}-ip` });
    if (created.nsg) await step('nsg', () => this.network.deleteNsg(ref, rg, `${name}-nsg`, ...operation('nsg')), { key: 'nsg', name: `${name}-nsg` });
    // vnet/subnet deliberately NOT compensated — durable, shared org plumbing (design §3.2.7 / R1-M9 triage).
  }
}
