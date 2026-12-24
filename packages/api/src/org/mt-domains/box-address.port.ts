/**
 * UI-F-008 — the wake-address port a create reaches the Domains context through (and, UI-F-011, a delete releases through).
 *
 * `MtVmsModule` cannot import `MtDomainsModule`: that closes the loop MtDomainsModule → MtActivatorModule → MtReconcileModule →
 * MtVmsModule. So the create path depends on this token only, and the `@Global()` `MtBoxAddressModule` provides it as a stateless
 * adapter over `MtDomainsService.ensureBoxAddress` (which reuses `mapBox` untouched). This file holds no module import on purpose,
 * so importing the token never drags either module graph along.
 */
import type { LoggerService } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import type { CreateBoxAddressNotMappedReasonV1 } from '../../../../contracts/src/m12-create-box';

export const BOX_ADDRESS_PORT = Symbol('BOX_ADDRESS_PORT');

/**
 * The domain id format `MtDomainsService` issues (`makeDomainsConfig().newId` in mt-domains.module.ts: `'d'` + 12 random bytes as
 * hex). The create DTO refuses anything else with a 400 before anything is created.
 */
export const DOMAIN_ID_RE = /^d[0-9a-f]{24}$/;

/** The answer of one `ensure`: the host now maps this box, or the reason it does not (never a thrown error for a known outcome). */
export type BoxAddressOutcome = { ok: true; host: string } | { ok: false; reason: CreateBoxAddressNotMappedReasonV1 };

export interface BoxAddressPort {
  /**
   * Make `<sub>.<the domain>` map `boxAzureId` in the caller's org, with the CALLER's `ctx` (its rights are the mapping route's).
   * Idempotent: an existing mapping of this box is answered without a second mapping, and a failure is re-read before a reason
   * is named.
   */
  ensure(ctx: OrgContext, domainId: string, sub: string, boxAzureId: string): Promise<BoxAddressOutcome>;
  /**
   * UI-F-011 — unmap every host mapped to `boxAzureId` in the caller's org (each through `unmapBox`: claim released, outbox
   * event, audit row), with the CALLER's `ctx`. Each host is tried on its own; a failed one is answered in `failed`, not thrown.
   */
  release(ctx: OrgContext, boxAzureId: string): Promise<BoxAddressRelease>;
}

/** The answer of one `release`: the hosts unmapped, and each host that could not be, with its sanitized cause. */
export type BoxAddressRelease = { released: string[]; failed: Array<{ host: string; reason: string }> };

/**
 * UI-F-011 — the ONE call every delete makes once the box's record is gone (and any transaction has committed). It never throws:
 * the delete has already happened, so a missing port or a failed unmap is reported (warn / error with the ids and the cause) and
 * the delete's own answer stands. `where` names the delete in the log line (e.g. `delete v123` or `box operation op_…`).
 */
export async function releaseDeletedBoxAddresses(
  port: BoxAddressPort | undefined, ctx: OrgContext, boxAzureId: string, where: string, log: Pick<LoggerService, 'debug' | 'warn' | 'error'>,
): Promise<void> {
  if (!port) {
    log.warn(`${where}: the wake addresses of ${boxAzureId} were not released — the address port is not wired on this server`);
    return;
  }
  const t0 = Date.now();
  log.debug?.(`${where}: releasing the wake addresses of ${boxAzureId} org=${ctx.orgId}`);
  try {
    const r = await port.release(ctx, boxAzureId);
    if (r.failed.length > 0) {
      log.error(`${where}: ${r.failed.length} wake address(es) of ${boxAzureId} org=${ctx.orgId} could not be released (${r.failed.map((f) => `${f.host}: ${f.reason}`).join('; ')}) — the box was deleted (${Date.now() - t0} ms)`);
    }
    log.debug?.(`${where}: wake addresses of ${boxAzureId} released=[${r.released.join(', ')}] failed=${r.failed.length} (${Date.now() - t0} ms)`);
  } catch (err) {
    log.error(`${where}: releasing the wake addresses of ${boxAzureId} org=${ctx.orgId} failed (${(err as Error).name}: ${(err as Error).message}) — the box was deleted (${Date.now() - t0} ms)`);
  }
}
