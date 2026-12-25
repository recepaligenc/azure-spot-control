import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { VmActivityEvent } from '@idlezero/contracts';
import { AzureActivityService } from '../../azure/azure-activity.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import type { AccountRef } from '../../azure/azure-credential';
import { rgAndName } from '../../azure/azure-delete-ops.service';
import { safeAzureMessage } from '../../azure/azure-error';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { reduceSerialLog } from './assistant-redaction';

/** The error's class name (ours, never provider text) — names the cause in the operator log without its message. */
function errorName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

/** Days of Azure activity log one read covers. */
export const ACTIVITY_LOG_DAYS = 7;

export type BootLogStatus = 'ok' | 'not_enabled' | 'forbidden' | 'unavailable';

/** `GET /mt/vms/:id/boot-log` — the reduced error lines of the serial-log tail, never the raw log. */
export interface BootLogView {
  status: BootLogStatus;
  lines: string[];
  /** Error lines dropped because they could not be cleaned with confidence. */
  withheld: number;
}

/** The raw tail, for the assistant's own reduction (`runTool` reduces it again before anything leaves). */
export interface BootLogRaw {
  status: BootLogStatus;
  raw: string | null;
}

/**
 * The two per-VM LIVE Azure reads that had no caller (UI-P1-003 wave 8, plan row 8): the VM's Azure activity log and
 * its boot/serial-log tail. Shared by the read routes (`MtVmDiagnosticsController`) and the assistant's read port, so
 * both reach Azure the same way:
 *  · the machine is looked up in the CALLER's organisation collection (another organisation's id → 404);
 *  · the call uses that organisation's OWN account credential, minted by the one credential seam from the account
 *    record the machine belongs to — never an ambient identity (R1);
 *  · an Azure failure surfaces only as `safeAzureMessage` (no raw provider text, no secret).
 */
@Injectable()
export class VmDiagnosticsService {
  private readonly log = new Logger('VmDiagnostics');

  constructor(
    private readonly vms: MongoVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly activity: AzureActivityService,
    private readonly compute: AzureComputeService,
  ) {}

  /** The machine in the caller's organisation, or 404 (another organisation's id is simply not in this collection). */
  private async vm(ctx: OrgContext, vmId: string): Promise<VmDoc> {
    const vm = await this.vms.get(ctx, vmId);
    if (!vm) throw new NotFoundException('vm not found');
    return vm;
  }

  private static isAzure(vm: VmDoc): boolean {
    return vm.azureId.toLowerCase().startsWith('/subscriptions/');
  }

  /** The organisation's own credential for the machine's account (the account is looked up in the same org). */
  private async accountRef(ctx: OrgContext, vm: VmDoc): Promise<AccountRef> {
    const acct = await this.accounts.get(ctx, vm.accountId);
    if (!acct) throw new NotFoundException("the machine's cloud account no longer exists in this organisation");
    return this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
  }

  /** Azure activity-log events of one machine over the last `ACTIVITY_LOG_DAYS` days, newest first (at most 50). */
  async activityLog(ctx: OrgContext, vmId: string): Promise<VmActivityEvent[]> {
    const vm = await this.vm(ctx, vmId);
    if (!VmDiagnosticsService.isAzure(vm)) throw new BadRequestException('the Azure activity log exists only for Azure machines');
    let ref: AccountRef;
    try {
      ref = await this.accountRef(ctx, vm);
    } catch (e) {
      if (e instanceof NotFoundException) throw e;
      this.log.warn(`activity log of ${vm._id}: the account credential could not be built (${errorName(e)}): ${safeAzureMessage(e)}`);
      throw new BadGatewayException(`the Azure activity log could not be read: ${safeAzureMessage(e)}`);
    }
    try {
      return await this.activity.getRecentActivity(ref, vm.azureId, ACTIVITY_LOG_DAYS);
    } catch (e) {
      throw new BadGatewayException(`the Azure activity log could not be read: ${safeAzureMessage(e)}`);
    }
  }

  /** The raw serial-log tail (VM-controlled text) with the boot-diagnostics status. */
  async bootLogRaw(ctx: OrgContext, vmId: string): Promise<BootLogRaw> {
    const vm = await this.vm(ctx, vmId);
    if (!VmDiagnosticsService.isAzure(vm)) return { status: 'unavailable', raw: null };
    let rg: string;
    let name: string;
    try {
      ({ rg, name } = rgAndName(vm.azureId));
    } catch {
      return { status: 'unavailable', raw: null };
    }
    let ref: AccountRef;
    try {
      ref = await this.accountRef(ctx, vm);
    } catch (e) {
      if (e instanceof NotFoundException) throw e;
      this.log.warn(`boot log of ${vm._id}: the account credential could not be built (${errorName(e)}): ${safeAzureMessage(e)}`);
      return { status: 'unavailable', raw: null };
    }
    const diag = await this.compute.getBootDiagnostics(ref, rg, name); // degrades to a reason itself; never throws
    if (diag.reason !== 'ok') return { status: diag.reason, raw: null };
    if (!diag.serialLogUrl) return { status: 'not_enabled', raw: null }; // a screenshot alone carries no log
    const raw = await this.compute.fetchSerialLogTail(diag.serialLogUrl);
    return raw === null ? { status: 'unavailable', raw: null } : { status: 'ok', raw };
  }

  /** The route's view: only the reduced, redacted error lines (at most 50) and how many were withheld. */
  async bootLog(ctx: OrgContext, vmId: string): Promise<BootLogView> {
    const r = await this.bootLogRaw(ctx, vmId);
    if (r.status !== 'ok' || r.raw === null) return { status: r.status, lines: [], withheld: 0 };
    const reduced = reduceSerialLog(r.raw);
    return { status: 'ok', lines: reduced.lines, withheld: reduced.withheld };
  }
}
