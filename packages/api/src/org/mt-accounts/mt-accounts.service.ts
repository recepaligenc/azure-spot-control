import { AZURE_RESOURCE_PROVIDERS, PREREQ_DEADLINE_MS, ProviderReadError, type AzureResourceProvidersPort } from '../../mt-events/provider-registration';
import { installedExpressManifest } from '../mt-onboarding/express-role-definition';
import { observedStateOf } from '../mt-onboarding/express-provider-registration';
import { EXPRESS_MANIFEST_VERSION, EXPRESS_PROVIDER_NAMESPACES } from '../../../../contracts/src/express-manifest';
import type { ExpressProviderResultV1 } from '../../../../contracts/src/m7-express-connect';
import { expressAccountStatus } from '../mt-onboarding/express-account-status';
import type { MtAccountExpressStatusV1 } from '../../../../contracts/src/m7-express-connect';
import { AzureConnectionMetricsRepo } from '../repos/azure-connection-metrics.repo';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { TokenCredential } from '@azure/identity';
import { CryptoService } from '../../crypto/crypto.service';
import { VaultClient } from '../../secrets/vault-client.service';
import { AccountSecretStore } from '../../secrets/account-secret.store';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { validateSpCertPem, certNotAfter } from '../../azure/sp-cert';
import { ARM_SCOPE, listingPolicyFor } from '../../azure/azure-credential';
import { classifyAzureError, safeAzureMessage } from '../../azure/azure-error';
import { MongoAccountsRepo, isDuplicateAccountName, newAccountId, type AccountDoc, type AccessWatchLease } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoService } from '../../mongo/mongo.service';
import type { ClientSession } from 'mongodb';
import { accountRefFromAccountDoc } from '../../providers/account-ref';
// VALUE import via the RELATIVE path (the @idlezero/contracts alias is runtime-unresolvable in the built api).
import { requiredCapability } from '../../../../contracts/src/azure-permission-model';
import { resolveCheckAccess } from '../capabilities/checkaccess-resolve';
import type { ToggleableCapabilityKey } from '../../../../contracts/src/capability-intent';
import { describeAccessChanges, foldAccess, readAccess, type AccessChange, type AccessState } from './access-watch';
import type { ProviderSeamFactory } from '../../providers/provider-seam';
import { classifyMtAccountHealth, type MtAccountHealth } from './mt-account-health';
import { BOX_ADDRESS_PORT, releaseDeletedBoxAddresses, type BoxAddressPort } from '../mt-domains/box-address.port';
import { capabilityStatus } from '../capabilities/capability-status';
import { capabilityEvidenceFromAccount } from '../capabilities/capability-evidence';
import { defaultCapabilityIntentForNewAccount, backfillCapabilityIntentForExisting } from '../capabilities/capability-migration';
// VALUE import (isToggleableCapability) via the RELATIVE path — the @idlezero/contracts alias is runtime-unresolvable
// in the built api; a value import through it crashes startup (`Cannot find module '@idlezero/contracts'`).
import { isToggleableCapability, type CapabilityStatusV1 } from '../../../../contracts/src/capability-intent';
import type { OrgContext } from '../org.service';
import { generationOf, NEW_CONNECTION_GENERATION, type NameGeneration } from '../../azure/ownership-names';
import { allowNames, NewNamesGuard } from '../new-names/new-names.guard';
import { isAzureTenantId } from '../../providers/azure/azure-tenant-id';

/** DI token for the per-context provider seam factory the recheck probe reaches `checkSession` through (mirrors
 *  mt-finance's FINANCE_SEAMS — a per-context factory so the credential mint is bound to the server-resolved ctx). */
export const ACCOUNTS_SEAMS = Symbol('ACCOUNTS_SEAMS');

export interface SafeMtAccount {
  id: string;
  name: string;
  subscriptionId: string;
  /** Public routing hint from this org's stored account; never proof of the current user's Azure access. */
  azureTenantId: string | null;
  source: 'wif' | 'sp-cert' | 'sp-secret' | 'express-app';
  isDefault: boolean;
  /** Which name set this connection writes, so a screen can name its tags. Null when the stored code is malformed. */
  nameGeneration: NameGeneration | null;
  createdAt: Date;
  // Derived credential health (typed status + proactive secret-expiry warning) — the legacy `SafeAccount.health`
  // twin, computed from the mt model. Restores the account-health surface the inventory (§2.4) flagged as dropped.
  health: MtAccountHealth;
  // The last-probe markers (the legacy `lastTokenOkAt`/`lastError` twin), sanitized. Present so the UI can show
  // "last checked" / the safe failure reason; null until the first `recheck`.
  lastTokenOkAt: Date | null;
  lastError: string | null;
  // The wizard Step-5 scope choice (wizard-v2 Round-3): the granted resource group, or null = subscription-wide.
  scopeRg: string | null;
  // Role-usable probe markers (verify check 2 — "signs in but 403" surfaced distinctly; the incident fix).
  lastRoleOkAt: Date | null;
  lastRoleError: string | null;
  lastRoleBoxCount: number | null; // last successful probe's managed-box count (OK + 0 is NOT an error)
  lastCostOkAt: Date | null;
  lastCostError: string | null;
  lastCostErrorCategory: 'forbidden' | 'unauthorized' | 'transient' | null;
  lastCostRetryAt: Date | null;
  // Monitoring-access probe markers (verify check 4, A5): a zero-VM-safe Activity-Log read. Optional access —
  // its failure never changes health; a LIVE ok upgrades the Monitoring grant from "declared" to proven.
  lastMonitoringOkAt: Date | null;
  lastMonitoringError: string | null;
  lastMonitoringErrorCategory: 'forbidden' | 'unauthorized' | 'transient' | null;
  /** Owner acknowledged "cost unavailable on this subscription type" (unauthorized only — design D4). */
  costAcknowledgedAt: Date | null;
  /** Operator-DECLARED grants for roles no probe can prove (design D5R/D6R): honest "recorded as granted
   *  (declared)" — never rendered as a live-verified ✓. Timestamps of the declaration. */
  declaredGrants: { networkContributor: Date | null; monitoringReader: Date | null };
  /** GRANT-1 W4: present ONLY on express accounts — installed permission manifest and provider setup. */
  express?: MtAccountExpressStatusV1;
  // The SP application (client) id — a NON-secret public identifier the operator entered at connect time.
  // Exposed so the verify panel's cost-grant guide can pre-fill the az command's --assignee; null for WIF rows.
  clientId: string | null;
}
export interface CreateMtAccountInput {
  name: string;
  subscriptionId: string;
  azureTenantId: string;
  clientId: string;
  clientSecret?: string;
  clientCertificatePem?: string;
  secretExpiresAt?: string; // operator-supplied expiry for a CLIENT SECRET (a cert's expiry is read from the PEM)
  scopeRg?: string; // the Step-5 resource-group scope; omitted/blank = subscription-wide grant
}
/** In-place EDIT/rotation (all optional — only the provided fields change; blank = keep current). */
export interface UpdateMtAccountInput {
  name?: string;
  subscriptionId?: string;
  azureTenantId?: string;
  clientId?: string;
  clientSecret?: string;
  clientCertificatePem?: string;
  secretExpiresAt?: string; // with a clientSecret (required then), or ALONE to correct an sp-secret's stored expiry
  scopeRg?: string | null; // set a new RG scope; null (or '') = clear back to subscription-wide
}

/**
 * Azure resource-group name grammar (§5.1 trust-boundary validation — the controller DTO checks this too, but a
 * direct service caller must not store an injectable/oversized name): 1–90 chars of alphanumerics, underscore,
 * period, hyphen, parentheses; must not END with a period. A `/` can never appear (it would splice the ARM path).
 */
const RG_NAME = /^[A-Za-z0-9._()-]{1,90}$/;
function validateScopeRg(rg: string): string | null {
  if (!RG_NAME.test(rg) || rg.endsWith('.')) {
    return 'scopeRg must be a valid Azure resource-group name (1–90 alphanumerics/._()-, not ending in a period)';
  }
  return null;
}

/** The Manage-screen RG picker payload — the resource groups (with box counts) the account's managed boxes live in.
 *  `reason` is a SAFE category (forbidden / unavailable / …) when the SP couldn't list them — never a fabricated empty. */
export interface AccountResourceGroups {
  resourceGroups: Array<{ resourceGroup: string; boxCount: number }>;
  reason: string | null;
}

/** Safe projection — NEVER returns ciphertext (spSecretEnc/spCertEnc) or the spotOrg nonce. The SP client id
 *  (a NON-secret public identifier) IS returned since 2026-07-04 — it pre-fills the cost-grant az command. */
function toSafe(a: AccountDoc, nowMs: number): SafeMtAccount {
  const lastTokenOkAt = a.lastTokenOkAt ?? null;
  const lastError = a.lastError ?? null;
  const lastRoleError = a.lastRoleError ?? null;
  const expressStatus = expressAccountStatus(a);
  return {
    id: a._id,
    name: a.name,
    subscriptionId: a.subscriptionId,
    azureTenantId: isAzureTenantId(a.azureTenantId) && a.azureTenantId.toLowerCase() !== '9188040d-6c67-4c5b-b112-36a304b66dad' ? a.azureTenantId.toLowerCase() : null,
    source: a.source,
    isDefault: a.isDefault,
    nameGeneration: generationOf(a.spOrgNonce),
    createdAt: a.createdAt,
    lastTokenOkAt,
    lastError,
    scopeRg: a.scopeRg ?? null,
    lastRoleOkAt: a.lastRoleOkAt ?? null,
    lastRoleError,
    lastRoleBoxCount: a.lastRoleBoxCount ?? null,
    lastCostOkAt: a.lastCostOkAt ?? null,
    lastCostError: a.lastCostError ?? null,
    lastCostErrorCategory: a.lastCostErrorCategory ?? null,
    lastCostRetryAt: a.lastCostRetryAt ?? null,
    lastMonitoringOkAt: a.lastMonitoringOkAt ?? null,
    lastMonitoringError: a.lastMonitoringError ?? null,
    lastMonitoringErrorCategory: a.lastMonitoringErrorCategory ?? null,
    clientId: a.spClientId ?? null,
    costAcknowledgedAt: a.costAcknowledgedAt ?? null,
    declaredGrants: {
      networkContributor: a.declaredNetworkContributorAt ?? null,
      monitoringReader: a.declaredMonitoringReaderAt ?? null,
    },
    health: classifyMtAccountHealth(
      {
        source: a.source, lastError, lastTokenOkAt, secretExpiresAt: a.secretExpiresAt ?? null, lastRoleError,
        // D4 (owner 2026-07-04): a DURABLE cost failure is an attention-tier health state — spend untracked.
        lastCostError: a.lastCostError ?? null,
        lastCostErrorCategory: a.lastCostErrorCategory ?? null,
        costAcknowledged: a.costAcknowledgedAt != null,
      },
      nowMs,
    ),
    ...(expressStatus ? { express: expressStatus } : {}),
  };
}

/**
 * Org-scoped accounts (the multi-tenant accounts cut-over). EVERY method is bound to the caller's OrgContext via
 * MongoAccountsRepo → physical per-org isolation. Credentials are encrypted upstream (CryptoService) and never
 * returned; `cli` source is gone (host identity is meaningless multi-tenant — design §6). sp accounts carry
 * exactly one of secret/cert; `wif` accounts are SECRETLESS (minted at runtime via the WIF descriptor — W1).
 */
@Injectable()
export class MtAccountsService {
  private readonly logger = new Logger(MtAccountsService.name);

  private readonly secrets: AccountSecretStore;

  constructor(
    private readonly repo: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly crypto: CryptoService,
    private readonly vault: VaultClient,
    // The per-context provider seam factory the recheck probe reaches `checkSession` through. @Inject-token +
    // @Optional so a test/DI graph without the Azure seam still constructs (recheck then reports the wiring gap
    // loudly, never a fake "ok"); the module wires the real AzureSeamFactory exactly as mt-finance does.
    @Optional() @Inject(ACCOUNTS_SEAMS) private readonly seams?: ProviderSeamFactory<OrgContext>,
    // U1: account-secret writes/destroys go through the ONE scoped seam, so no caller builds the path itself
    // (asserted by the architecture test). LAST param + @Optional so existing positional constructions are unaffected.
    @Optional() secrets?: AccountSecretStore,
    // The transaction the account-removal cascade needs (2026-09-19). LAST and @Optional so every existing positional
    // construction keeps working; MongoModule is @Global, so the real DI graph always supplies it. It is NOT silently
    // optional at runtime: `remove` refuses loudly without it rather than falling back to a non-atomic delete.
    @Optional() private readonly mongo?: MongoService,
    @Optional() private readonly connectionMetrics?: AzureConnectionMetricsRepo,
    /**
     * GRANT-1 W3: the provider-registration reader with the account's OWN credential (the subscription role holds
     * `providers/read`). LAST and @Optional; registered in MtAccountsModule. Absent → no provider read happens and
     * nothing is written: the absence of a probe is not evidence.
     */
    @Optional() @Inject(AZURE_RESOURCE_PROVIDERS) private readonly providers?: AzureResourceProvidersPort,
    /**
     * UI-F-013: an account removal gives up its boxes' wake addresses (`BOX_ADDRESS_PORT`, the @Global MtBoxAddressModule —
     * MtAccountsModule never imports MtDomainsModule, see box-address.port.ts). @Optional and near the end, so a hand-built service
     * keeps working; without it the removal still happens and the missing release is logged.
     */
    @Optional() @Inject(BOX_ADDRESS_PORT) private readonly boxAddress?: BoxAddressPort,
    @Optional() private readonly newNames?: NewNamesGuard,
  ) {
    this.secrets = secrets ?? new AccountSecretStore(this.vault);}

  async list(ctx: OrgContext): Promise<SafeMtAccount[]> {
    const now = Date.now();
    return (await this.repo.list(ctx)).map((a) => toSafe(a, now));
  }

  async get(ctx: OrgContext, id: string): Promise<SafeMtAccount> {
    const a = await this.repo.get(ctx, id);
    if (!a) throw new NotFoundException('account not found'); // a cross-org id is simply not in this org's collection
    return toSafe(a, Date.now());
  }

  /**
   * The unified per-account capability status (design/CAPABILITY-MANAGEMENT-DESIGN.md). Derived PURELY from the
   * stored evidence markers + the admin intent (capability-status.ts) — NO live Azure call, NO new permission. Read
   * access mirrors `get` (org membership); a cross-org id is simply not in this org's collection → 404.
   */
  async capabilities(ctx: OrgContext, id: string): Promise<CapabilityStatusV1[]> {
    const a = await this.repo.get(ctx, id);
    if (!a) throw new NotFoundException('account not found');
    return capabilityStatus(capabilityEvidenceFromAccount(a));
  }

  /**
   * Set the org-admin ON/OFF intent for ONE toggleable capability (org-admin only — the controller @OrgRoles gate;
   * audited). A non-toggleable/unknown key → 400 (never silently persisted). `effective` still requires the grant
   * evidence, so turning intent ON never activates a capability Azure has not granted. Returns the refreshed list.
   */
  async setCapabilityIntent(ctx: OrgContext, id: string, key: string, intent: boolean): Promise<CapabilityStatusV1[]> {
    if (!isToggleableCapability(key)) throw new BadRequestException(`"${key}" is not a toggleable capability`);
    const a = await this.repo.get(ctx, id);
    if (!a) throw new NotFoundException('account not found');
    // ATOMIC per-key merge (impl review): the repo merges `§7 backfill defaults ← the live doc's map ← this key` in
    // ONE update, so toggling one capability never drops the others on an un-migrated account AND two concurrent
    // admin toggles of different keys never clobber each other (a read-merge-replace would).
    const updated = await this.repo.mergeCapabilityIntent(ctx, id, key, intent, backfillCapabilityIntentForExisting(capabilityEvidenceFromAccount(a)));
    if (!updated) throw new NotFoundException('account not found');
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'capability-intent:set', detail: `${updated.name}: ${key}=${intent ? 'on' : 'off'}` });
    return capabilityStatus(capabilityEvidenceFromAccount(updated));
  }

  async create(ctx: OrgContext, dto: CreateMtAccountInput): Promise<SafeMtAccount> {
    // Prefer Vault (org+user-scoped, not env, not Mongo — §5.3); fall back to Mongo-encrypted (SECRETS_KEY) only when
    // Vault is unconfigured (a bare dev run). At least one at-rest store must be available.
    const useVault = this.vault.configured;
    if (!useVault && !this.crypto.configured) {
      throw new ConflictException('Vault or SECRETS_KEY must be configured to store a credential');
    }
    const hasSecret = !!dto.clientSecret;
    const hasCert = !!dto.clientCertificatePem;
    if (hasSecret === hasCert) throw new BadRequestException('provide exactly one of clientSecret or clientCertificatePem');
    // The Step-5 scope choice — validated at the trust boundary (§5.1); blank = subscription-wide (not stored).
    const scopeRg = dto.scopeRg?.trim() || undefined;
    if (scopeRg) {
      const reason = validateScopeRg(scopeRg);
      if (reason) throw new BadRequestException(reason);
    }
    if (hasCert) {
      const reason = validateSpCertPem(dto.clientCertificatePem!);
      if (reason) throw new BadRequestException(`clientCertificatePem ${reason}`);
    }
    // FALSE-HEALTHY GUARD (§5.1 — enforce at the TRUST BOUNDARY, not just the UI): credential-health can only warn
    // before a credential expires if we KNOW its expiry. So we REFUSE to store a credential whose expiry is unknowable,
    // for EVERY caller (a non-UI API caller could otherwise store a never-warning credential):
    //  - a client SECRET always expires in Azure but the expiry isn't in the secret → the operator MUST supply it.
    //  - a client CERT carries its expiry in the PEM → it must be PARSEABLE (certNotAfter non-null), else reject.
    if (hasSecret && !dto.secretExpiresAt) {
      throw new BadRequestException('secretExpiresAt is required with a clientSecret — a client secret always expires; we need its expiry to warn before it does');
    }
    // ...and it must be a VALID, FUTURE date (§5.1 authoritative boundary — the UI + the controller's @IsISO8601
    // check this too, but a direct service caller must not store an unparseable/already-dead expiry). `Number.isFinite`
    // rejects an unparseable date (new Date('x').getTime() → NaN, and NaN <= now is false → would otherwise slip through).
    if (hasSecret) {
      const expiryMs = new Date(dto.secretExpiresAt!).getTime();
      if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
        throw new BadRequestException('secretExpiresAt must be a valid future date — an unparseable or already-expired client secret expiry cannot be stored');
      }
    }
    const certExpiry = hasCert ? certNotAfter(dto.clientCertificatePem!) : null;
    if (hasCert && !certExpiry) {
      throw new BadRequestException('clientCertificatePem is not a parseable certificate — its expiry cannot be read, so credential-health could never warn');
    }
    // persist the secret/cert expiry so credential-health (finance secret-expiry, account health) is meaningful: a
    // cert's TRUE embedded expiry (certNotAfter) when cert, else the operator-supplied date for a secret (codex).
    const secretExpiresAt = hasCert ? certExpiry : new Date(dto.secretExpiresAt!);
    // ROLLBACK-ORPHAN HARDENING (VAULT PATH ONLY, codex R1-LOW-3, §3.2): pre-generate the id so the credential lands in
    // Vault BEFORE the Mongo insert. Writing Vault first means a crash — or a failure — between the two leaves at worst
    // an INVISIBLE-INERT orphan Vault entry (no listed account points to it), never a VISIBLE-BROKEN account row whose
    // secret is nowhere. The crypto-fallback path has NO such window (the ciphertext is IN the doc, atomic with the
    // insert), so it lets the repo generate the id as before.
    // Asked before the credential goes to Vault: a refusal leaves nothing behind.
    const names = await allowNames(this.newNames, NEW_CONNECTION_GENERATION);
    const accountId = useVault ? newAccountId() : undefined;
    if (useVault) {
      // ORG + USER scoped: the path carries the org; addedByUserId records WHO connected it.
      await this.secrets.writeFields(trustedScopeFromContext(ctx), accountId!, {
        ...(hasSecret ? { clientSecret: dto.clientSecret } : { clientCertificatePem: dto.clientCertificatePem }),
        addedByUserId: ctx.userId,
        addedAt: new Date().toISOString(),
      });
    }
    let created: AccountDoc;
    try {
      created = await this.repo.create(ctx, {
        ...(accountId ? { _id: accountId } : {}),
        name: dto.name,
        subscriptionId: dto.subscriptionId,
        azureTenantId: dto.azureTenantId,
        source: hasCert ? 'sp-cert' : 'sp-secret',
        spClientId: dto.clientId,
        // In Vault mode the secret/cert lives in Vault (written above) — NOTHING at rest in Mongo. Only the fallback
        // path encrypts into the doc.
        spSecretEnc: !useVault && hasSecret ? this.crypto.encrypt(dto.clientSecret!) : undefined,
        spCertEnc: !useVault && hasCert ? this.crypto.encrypt(dto.clientCertificatePem!) : undefined,
        secretExpiresAt,
        ...(scopeRg ? { scopeRg } : {}), // absent = subscription-wide (never store an undefined-as-null key)
        // Recommended-on capability intent (design D3): all optional capabilities pre-enabled. Safe — `effective`
        // still requires the real grant, so this only surfaces the grant steps, never activates an ungranted capability.
        capabilityIntent: defaultCapabilityIntentForNewAccount(),
        isDefault: false,
      }, names);
    } catch (err) {
      // The insert failed AFTER the Vault write — roll back the now-orphan Vault secret so it doesn't linger (§3.2).
      // ACCEPTED LOW residual (codex, §1.3 disclose): an AMBIGUOUS insert (throws but actually committed) would destroy
      // the secret of a committed row → visible-broken; and a newAccountId collision is theoretically possible. Both are
      // astronomically rare (96-bit id + a committed-yet-throwing insert); closing them needs a read-back/CAS not worth
      // the complexity for this window. The COMMON failure + crash-between is correctly an invisible-inert orphan now.
      if (useVault) {
        await this.secrets.destroy(trustedScopeFromContext(ctx), accountId!).catch((destroyErr: unknown) => {
          // The Vault write succeeded, the Mongo insert failed, AND the rollback destroy also failed → an orphan
          // credential lingers in Vault with no account row pointing to it (inert, but real material). LOG it so an
          // operator can prune it (codex LOW — never swallow a leaked-credential-material path silently, §3.2/§1.2).
          this.logger.error(
            `Vault rollback-destroy FAILED for org ${ctx.orgId} account ${accountId} — an ORPHAN credential remains at ${this.secrets.pathFor(trustedScopeFromContext(ctx), accountId!)}: ${destroyErr instanceof Error ? destroyErr.message : 'unknown'}`,
          );
        });
      }
      if (isDuplicateAccountName(err)) throw new ConflictException(`an account named ${dto.name} already exists`);
      throw err;
    }
    // Secret-free audit row (every mutating route audits — CLAUDE.md; the value of the credential is never logged).
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'account-connected', detail: `${created.source} · ${created.name}` });
    return toSafe(created, Date.now());
  }

  async remove(ctx: OrgContext, id: string): Promise<{ boxRecordsRemoved: number }> {
    const doc = await this.repo.get(ctx, id); // fetched first so the audit row can name what was removed
    if (!doc) throw new NotFoundException('account not found');
    if (!this.mongo) {
      // A wiring gap, said out loud. Falling back to deleting the account row alone is exactly the defect this
      // method was rewritten to remove — the boxes' rows would be orphaned again, silently.
      throw new Error('MtAccountsService.remove needs MongoService for its transaction — the provider is not wired');
    }

    /**
     * The account and the box records that exist only because of it go TOGETHER (see
     * `MongoAccountsRepo.removeWithBoxRecords` for why, and for why the in-flight check cannot be raced). A refusal
     * is thrown INSIDE the transaction so the account delete it follows is rolled back with it.
     */
    let outcome: { kind: 'removed'; boxRecords: number; boxAzureIds: string[] } | { kind: 'not-found' };
    try {
      outcome = await this.mongo.withTransaction(async (session: ClientSession) => {
        const r = await this.repo.removeWithBoxRecords(ctx, id, session);
        if (r.kind === 'create-in-flight') throw new AccountCreateInFlight(r.count, r.classes);
        if (r.kind === 'delete-in-flight') throw new AccountDeleteInFlight(r.count);
        return r;
      });
    } catch (err) {
      if (err instanceof AccountCreateInFlight) {
        // REQ-BOX-TEMPLATE (design §3.2 F1-04): the refusal names WHICH kinds of unfinished create work hold the account — recovery of
        // each needs this account's credential to read Azure, so removing it would strand them. Zero counts are left out.
        const parts = [
          err.classes.pendingCreates > 0 && `${err.classes.pendingCreates} still being created`,
          err.classes.unresolvedAttempts > 0 && `${err.classes.unresolvedAttempts} create(s) that left parts in Azure or did not confirm everything asked for`,
          err.classes.unresolvedRecords > 0 && `${err.classes.unresolvedRecords} cleaned-up create(s) not yet confirmed either way`,
          err.classes.holds > 0 && `${err.classes.holds} kept disk(s) held by an attach, a delete or a box being created`,
        ].filter(Boolean);
        throw new ConflictException(
          `a box on this account is still being created (${err.count}) — wait for it to finish, then remove the account${parts.length ? `. Unfinished: ${parts.join('; ')}` : ''}`,
        );
      }
      if (err instanceof AccountDeleteInFlight) {
        throw new ConflictException(
          `a box delete on this account is not finished (${err.count}) — resume, cancel or acknowledge it under Operations in progress and finished first`,
        );
      }
      throw err;
    }
    // Removed by someone else between the read above and the transaction: the same answer a missing id gets.
    if (outcome.kind === 'not-found') throw new NotFoundException('account not found');
    // UI-F-013: the transaction has committed, so the boxes' rows are gone — release each one's wake addresses with the caller's
    // ctx. One at a time, and never thrown: a failed release is logged with its ids and cause, and the removal stands.
    for (const boxAzureId of outcome.boxAzureIds) {
      await releaseDeletedBoxAddresses(this.boxAddress, ctx, boxAzureId, `account remove ${id}`, this.logger);
    }

    // Cascade: purge the account's Vault secret too (best-effort — the account row is already gone; a lingering
    // Vault entry is inert but should not accumulate). Idempotent (a 404 in destroy is fine).
    if (this.vault.configured) await this.secrets.destroy(trustedScopeFromContext(ctx), id).catch(() => undefined);
    await this.audit.append(ctx, {
      actorUserId: ctx.userId,
      action: 'account-removed',
      // The count is in the record because it is the part a later reader cannot reconstruct: which boxes stopped
      // being managed here. They are NOT deleted in Azure, and a running one keeps billing.
      detail: `${doc.source} · ${doc.name} · ${outcome.boxRecords} box record(s) removed (the VMs themselves are untouched in Azure)`,
    });
    return { boxRecordsRemoved: outcome.boxRecords };
  }

  /**
   * In-place EDIT / credential ROTATION — the Manage screen's "fix it here" path (owner un-deferred the legacy
   * rotate-secret gap). Only the PROVIDED fields change; a new secret/cert replaces the vaulted credential at the
   * SAME org+account path (KV overwrite), and the probe markers are RESET to `unchecked` whenever the credential or
   * an identity field (subscription/tenant/client id) changes — the new credential is honestly "not verified yet",
   * never silently inheriting the old probe's green. A name-only edit keeps the markers (nothing about auth moved).
   *
   * PARTIAL-FAILURE DISCLOSURE (§1.3): on the Vault path the new credential is written BEFORE the Mongo update
   * (same order as create). If the Mongo update then fails, Vault already holds the NEW credential while the row
   * still describes the old one — a mismatch that surfaces loudly (mint fails / stale expiry), fixed by retrying
   * the update. We cannot restore the old plaintext (it is never kept), so this window is logged, not rolled back.
   */
  async update(ctx: OrgContext, id: string, dto: UpdateMtAccountInput): Promise<SafeMtAccount> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('account not found'); // cross-org / missing id — never leaks existence
    const provided = (Object.keys(dto) as Array<keyof UpdateMtAccountInput>).filter((k) => dto[k] !== undefined);
    if (provided.length === 0) throw new BadRequestException('nothing to update — provide at least one field');

    const hasSecret = dto.clientSecret !== undefined;
    const hasCert = dto.clientCertificatePem !== undefined;
    // A federated (wif) account has no stored credential and its identity is pinned by the WIF descriptor — only the
    // display name is editable here; credential/identity fixes for WIF go through the onboarding flow.
    if ((doc.source === 'wif' || doc.source === 'express-app') && provided.some((k) => k !== 'name')) {
      throw new BadRequestException('a federated (secret-less) account only supports a name edit here — manage its identity via onboarding');
    }
    if (hasSecret && hasCert) throw new BadRequestException('provide at most one of clientSecret or clientCertificatePem');
    if (hasCert) {
      const reason = validateSpCertPem(dto.clientCertificatePem!);
      if (reason) throw new BadRequestException(`clientCertificatePem ${reason}`);
      if (dto.secretExpiresAt !== undefined) throw new BadRequestException('secretExpiresAt is not accepted with a certificate — its expiry is read from the PEM');
    }
    // Same false-healthy guard as create (§5.1): a rotated secret MUST carry its new expiry; an expiry sent alone is
    // only meaningful as a correction on an existing sp-secret credential.
    if (hasSecret && !dto.secretExpiresAt) {
      throw new BadRequestException('secretExpiresAt is required with a clientSecret — a client secret always expires; we need its expiry to warn before it does');
    }
    if (!hasSecret && !hasCert && dto.secretExpiresAt !== undefined && doc.source !== 'sp-secret') {
      throw new BadRequestException('secretExpiresAt alone only corrects an sp-secret account — a certificate account reads its expiry from the PEM');
    }
    if (dto.secretExpiresAt !== undefined) {
      const expiryMs = new Date(dto.secretExpiresAt).getTime();
      if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
        throw new BadRequestException('secretExpiresAt must be a valid future date — an unparseable or already-expired client secret expiry cannot be stored');
      }
    }

    const set: Partial<AccountDoc> = {};
    const unset: Array<'spSecretEnc' | 'spCertEnc'> = [];
    if (dto.name !== undefined) set.name = dto.name;
    if (dto.subscriptionId !== undefined) set.subscriptionId = dto.subscriptionId;
    if (dto.azureTenantId !== undefined) set.azureTenantId = dto.azureTenantId;
    if (dto.clientId !== undefined) set.spClientId = dto.clientId;
    if (!hasSecret && !hasCert && dto.secretExpiresAt !== undefined) set.secretExpiresAt = new Date(dto.secretExpiresAt);
    // Scope edit (Step-5 choice): a valid RG name sets it; null/blank clears back to subscription-wide (§5.1 grammar).
    if (dto.scopeRg !== undefined) {
      const trimmed = typeof dto.scopeRg === 'string' ? dto.scopeRg.trim() : null;
      if (trimmed) {
        const reason = validateScopeRg(trimmed);
        if (reason) throw new BadRequestException(reason);
        set.scopeRg = trimmed;
      } else {
        set.scopeRg = null;
      }
    }
    // A rename to a name another account of this org already uses is refused HERE, before the credential write below:
    // the unique index would only refuse it at the final update, after a rotated secret had already reached Vault.
    // The duplicate-key mapping on that update stays as the backstop for a concurrent rename.
    if (dto.name !== undefined && dto.name !== doc.name && (await this.repo.list(ctx)).some((a) => a.name === dto.name && a._id !== id)) {
      throw new ConflictException(`an account named ${dto.name} already exists`);
    }

    if (hasSecret || hasCert) {
      const useVault = this.vault.configured;
      if (!useVault && !this.crypto.configured) {
        throw new ConflictException('Vault or SECRETS_KEY must be configured to store a credential');
      }
      set.source = hasCert ? 'sp-cert' : 'sp-secret';
      set.secretExpiresAt = hasCert ? certNotAfter(dto.clientCertificatePem!) : new Date(dto.secretExpiresAt!);
      if (hasCert && !set.secretExpiresAt) {
        throw new BadRequestException('clientCertificatePem is not a parseable certificate — its expiry cannot be read, so credential-health could never warn');
      }
      if (useVault) {
        // KV overwrite at the SAME path the factory reads — the put replaces `data`, so a secret↔cert switch never
        // leaves the superseded field readable in the current version. See the partial-failure disclosure above.
        await this.secrets.writeFields(trustedScopeFromContext(ctx), id, {
          ...(hasSecret ? { clientSecret: dto.clientSecret } : { clientCertificatePem: dto.clientCertificatePem }),
          rotatedByUserId: ctx.userId,
          rotatedAt: new Date().toISOString(),
        });
        unset.push('spSecretEnc', 'spCertEnc'); // vault is now authoritative — drop any crypto-fallback ciphertext
      } else {
        if (hasSecret) { set.spSecretEnc = this.crypto.encrypt(dto.clientSecret!); unset.push('spCertEnc'); }
        else { set.spCertEnc = this.crypto.encrypt(dto.clientCertificatePem!); unset.push('spSecretEnc'); }
      }
    }

    // Reset the probe markers when auth-relevant fields moved: the old green (or red) says nothing about the NEW
    // credential/identity. `unchecked` is the honest state until the operator re-verifies sign-in.
    const authChanged = hasSecret || hasCert || dto.subscriptionId !== undefined || dto.azureTenantId !== undefined || dto.clientId !== undefined;
    if (authChanged) { set.lastTokenOkAt = null; set.lastError = null; set.lastErrorCategory = null; }
    // The ROLE markers reset on an identity change AND on a scope change: the old role probe proved a role at the OLD
    // identity/scope — it says nothing about the new one. A name-only edit keeps everything.
    if (authChanged || dto.scopeRg !== undefined) {
      set.lastRoleOkAt = null; set.lastRoleError = null; set.lastRoleBoxCount = null; set.lastRoleErrorCategory = null;
      // Capability write-grant evidence is credential/scope-bound (design §5.2): a rotation or RG change invalidates
      // the operator declarations, the mutation-proofs, the confirmed denials, and any one-shot retry token — none
      // may survive to wrongly (de)activate a capability on the NEW identity. Intent (the admin's desire) is NOT reset.
      set.declaredNetworkContributorAt = null; set.declaredMonitoringReaderAt = null;
      set.provenAt = {}; set.deniedAt = {}; set.retryGrant = {};
      set.writeCheckAt = {}; set.writeCheckDenied = {}; // checkAccess proofs/denials are cred/scope-bound too (§15R)
      set.capabilityEvidence = {}; // scoped action facts belong to the prior credential/scope too
      // …and so is what the access WATCH last saw (S8): reset, so the first reading of the new identity or scope is
      // recorded, never reported as "access changed" — the customer changed nothing in Azure.
      set.accessWatch = null;
      set.accessWatchLease = null;
    }
    // A credential-identity change invalidates the cost markers too (new principal, new RBAC); a scope change
    // does NOT (billed-cost access is subscription-level, independent of the VM role's RG scope).
    if (authChanged) {
      set.lastCostOkAt = null;
      set.lastCostError = null;
      set.lastCostErrorCategory = null;
      set.lastCostRetryAt = null;
      // A5: monitoring markers follow the same rule — subscription-level access, invalidated by a NEW principal,
      // untouched by a scope-only edit (the probe never depended on the RG scope).
      set.lastMonitoringOkAt = null;
      set.lastMonitoringError = null;
      set.lastMonitoringErrorCategory = null;
    }

    // authChanged also bumps credentialGeneration ATOMICALLY ($inc in the repo — a computed +1 from this
    // stale read could collide under two concurrent rotations; codex closure round): invalidates ANY
    // in-flight probe of the previous identity (same-client secret/cert rotations + tenant/sub edits included).
    let updated: AccountDoc | null;
    try {
      updated = await this.repo.update(ctx, id, set, unset, authChanged);
    } catch (err) {
      if (isDuplicateAccountName(err)) throw new ConflictException(`an account named ${dto.name} already exists`);
      throw err;
    }
    if (updated === null) {
      // Concurrent delete between get and update. On the Vault path the rotated credential was already written — the
      // remove cascade has (or will have) destroyed the path; log for the rare interleave where it survived.
      if (hasSecret || hasCert) this.logger.warn(`account ${id} (org ${ctx.orgId}) vanished mid-update after a credential write — its Vault path may hold an orphan`);
      throw new NotFoundException('account not found');
    }
    // Secret-free audit: field NAMES only, never values (§5.3). A rotation is called out with the new method.
    const changed = provided.map((k) => (k === 'clientSecret' || k === 'clientCertificatePem' ? `credential(${set.source})` : k)).join(' · ');
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'account-updated', detail: `${updated.name}: ${changed}` });
    return toSafe(updated, Date.now());
  }

  /**
   * Re-probe the account's credential health (the legacy `POST /accounts/:id/recheck` twin). Does a REAL, LIVE ARM
   * token fetch — the honest health check the legacy `AzureComputeService.checkSession` performed (a mere
   * credential CONSTRUCTION does not prove auth: an `@azure/identity` client is built lazily, so a revoked/offline SP
   * still constructs — codex HIGH). So this: (1) mints the credential via the provider seam (the ONE org-isolated
   * decrypt path, §5.3), then (2) calls `getToken(ARM_SCOPE)` on it to prove the session actually authenticates, and
   * PERSISTS the sanitized result (`lastTokenOkAt`/`lastError`) so the derived `health` reflects reality on the next
   * read. READ-ONLY on Azure (an identity token fetch — no VM touched, no money spent).
   *
   * Fully org-scoped: the doc is fetched from the caller's collection (a cross-org id → 404), and the secretless ref
   * is built via the ONE sanctioned producer `accountRefFromAccountDoc(ctx, doc)` (the IDOR choke point). Every
   * failure is reduced to a SAFE category (`safeAzureMessage` / the seam's secret-free reason) — a raw SDK/MSAL error
   * can echo credential material, so it is logged server-side only, never stored/returned (§5.3).
   *
   * LIVE Azure is un-verifiable in THIS env (no `az login`, CLAUDE.md) — so here the probe legitimately FAILS
   * (token-error), which is the honest result. A genuine green probe is owner-verify on a real subscription.
   */
  /**
   * Set/clear the "cost unavailable on this subscription type" acknowledgment (design PERMISSIONS-AT-CONNECT §4).
   * UNAUTHORIZED-only: a grantable `forbidden` (or a healthy/transient state) is never acknowledgeable — 400, no
   * side effect. Suppresses ONLY the classifier's cost escalation input; evidence surfaces stay truthful. Audited.
   */
  async setCostAck(ctx: OrgContext, id: string, ack: boolean): Promise<SafeMtAccount> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('account not found'); // cross-org / missing id — never leaks existence
    if (ack && doc.lastCostErrorCategory !== 'unauthorized')
      throw new BadRequestException('only an unauthorized (subscription-type) cost state is acknowledgeable');
    const updated = await this.repo.update(ctx, id, { costAcknowledgedAt: ack ? new Date() : null });
    if (!updated) throw new NotFoundException('account not found');
    await this.audit.append(ctx, {
      actorUserId: ctx.userId,
      action: ack ? 'account-cost-ack:set' : 'account-cost-ack:clear',
      detail: updated.name,
    });
    return toSafe(updated, Date.now());
  }

  /**
   * Record an operator-DECLARED grant (design D5R/D6R): Network Contributor's write access and Monitoring
   * Reader's read (until its probe ships) cannot be live-proven — the operator declares having run the grant,
   * and every surface renders it as "declared", NEVER as a verified ✓. Audited; cross-org → 404; org-admin+CSRF.
   */
  async declareGrant(ctx: OrgContext, id: string, roleKey: 'network-contributor' | 'monitoring-reader', declared: boolean): Promise<SafeMtAccount> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('account not found');
    const field = roleKey === 'network-contributor' ? 'declaredNetworkContributorAt' : 'declaredMonitoringReaderAt';
    const updated = await this.repo.update(ctx, id, { [field]: declared ? new Date() : null });
    if (!updated) throw new NotFoundException('account not found');
    await this.audit.append(ctx, {
      actorUserId: ctx.userId,
      action: declared ? 'account-grant-declared' : 'account-grant-declared:cleared',
      detail: `${updated.name}: ${roleKey}`,
    });
    return toSafe(updated, Date.now());
  }

  /**
   * `audit: false` is for the access WATCH (D2 = SELF), which runs this for every account on a timer: one audit row per
   * run per account would bury the Activity log in "re-checked, fine". The watch writes its own row, and only when
   * what it found CHANGED (`watchAccess`). A person pressing Re-check is still audited every time.
   */
  async recheck(ctx: OrgContext, id: string, opts: { audit?: boolean; accessWatchLease?: AccessWatchLease } = {}): Promise<SafeMtAccount> {
    const audited = opts.audit !== false;
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('account not found'); // cross-org / missing id — never leaks existence
    if (opts.accessWatchLease && (doc.accessWatchLease?.owner !== opts.accessWatchLease.owner ||
        (doc.credentialGeneration ?? null) !== opts.accessWatchLease.generation ||
        (doc.scopeRg ?? null) !== opts.accessWatchLease.scopeRg)) return toSafe(doc, Date.now());
    const res = await this.probeCredential(ctx, doc);
    const now = new Date();
    // On success stamp lastTokenOkAt + clear the error; on failure KEEP the prior lastTokenOkAt and store the safe
    // reason (mirrors the legacy recheck: a failed probe doesn't erase the last-known-good timestamp).
    // Keep-last-known-good BY OMISSION (workflow correctness-lens): on failure the *OkAt fields are simply
    // NOT in the $set — the prior values stay untouched in Mongo. Writing the pre-probe snapshot back would
    // be a stale-snapshot lost-update against any concurrent successful recheck.
    const health: Parameters<MongoAccountsRepo['setHealth']>[2] = res.ok
      ? { lastTokenOkAt: now, lastError: null }
      : { lastError: res.reason, lastErrorCategory: res.category };
    // Verify check 2 (wizard-v2 Round-3, the incident fix): the ROLE-USABLE probe — a live, SCOPED VM list with the
    // account's own credential. Runs ONLY when sign-in succeeded (a token failure says nothing about RBAC; the role
    // fields are then ABSENT from the $set so the prior role state is not overwritten by an unknown). Same
    // keep-last-known-good contract as the token markers.
    if (res.ok) {
      const role = await this.probeRoleUsable(ctx, doc);
      if (role.ok) {
        health.lastRoleOkAt = now;
        health.lastRoleError = null;
        health.lastRoleErrorCategory = null; // clear on success — a fresh ok supersedes any prior rejection
        health.lastRoleBoxCount = role.count;
      } else {
        health.lastRoleError = role.reason; // OkAt/BoxCount omitted — prior values survive by omission
        health.lastRoleErrorCategory = role.category; // structured — a confirmed forbidden/unauthorized fails caps closed
      }
      // Verify check 3 — the OPTIONAL billed-cost access probe (Cost Management Reader). Same contract as the
      // role probe: runs only on a live sign-in, keep-last-known-good on failure, sanitized reasons only. Its
      // outcome NEVER changes the account's health category — cost access is optional by design (project rule:
      // a missing cost role degrades cost to a disclosed reason; VMs still work).
      const cost = await this.probeCostAccess(ctx, doc);
      health.lastCostRetryAt = cost.ok ? null : (cost.retryAt ?? null);
      if (cost.ok) {
        health.lastCostOkAt = now;
        health.lastCostError = null;
        health.lastCostErrorCategory = null;
      } else {
        health.lastCostError = cost.reason; // OkAt omitted — prior value survives by omission
        health.lastCostErrorCategory = cost.category; // structured — the UI never sniffs the wording
      }
      // Verify check 4 (A5, GAP-CONN 2026-07-19) — the OPTIONAL Monitoring-access probe: a bounded,
      // zero-VM-safe Activity-Log read through the seam. Same contract as cost: live-sign-in only,
      // keep-last-known-good on failure, sanitized categorized reasons, never changes health. A LIVE ok is
      // what upgrades the Monitoring grant from "declared" to proven in the UI.
      const mon = await this.probeMonitoringAccess(ctx, doc);
      if (mon.ok) {
        health.lastMonitoringOkAt = now;
        health.lastMonitoringError = null;
        health.lastMonitoringErrorCategory = null;
      } else if (mon.category !== 'unprobeable') {
        health.lastMonitoringError = mon.reason; // OkAt omitted — prior value survives by omission
        health.lastMonitoringErrorCategory = mon.category;
      } // 'unprobeable' (no monitoring seam wired): write NOTHING — absence of a probe is not evidence
    }
    // GRANT-1 W3: on a live sign-in, an express account on the current manifest re-reads its providers with its OWN
    // identity, so "Azure setup incomplete" clears once someone registers a provider in the portal — no administrator
    // sign-in needed. Written generation-guarded; a refused read is "status unavailable", never "not registered".
    if (res.ok) {
      // Isolated: a failed provider read or readiness write must not cost the account its write-access and health
      // checks below. Logged by category, and nothing is recorded — absence of a reading is not evidence.
      await this.refreshProviderReadiness(ctx, doc).catch((err: unknown) =>
        this.logger.warn(`provider readiness refresh failed org=${ctx.orgId} account=${doc._id}: ${err instanceof Error ? err.name : 'non-error value'}`));
    }
    // WRITE-grant verification (capability-mgmt §15R): checkAccess self-introspection proves power/create/run-command
    // WITHOUT mutating. Runs on EVERY recheck (incl. a credential/seam FAILURE — impl review: a token/seam failure
    // must CLEAR a stale writeCheckAt, never retain a false granted). Best-effort + fail-open — writes the
    // writeCheckAt/writeCheckDenied markers directly (generation/scope-guarded), never touches `health`, never throws.
    await this.probeWriteAccess(ctx, doc, res.ok, opts.accessWatchLease);
    // Identity precondition (rotation race): if a PATCH swapped the credential/scope while the probes ran,
    // this probe's evidence belongs to the OLD identity — the guarded update matches nothing and we discard it.
    const updated = await this.repo.setHealth(ctx, id, health, {
      // generation covers every auth-material change (incl. Vault-path rotations); scopeRg covers
      // scope-only edits, whose role-marker reset the generation deliberately does not bump for.
      credentialGeneration: doc.credentialGeneration ?? null, scopeRg: doc.scopeRg ?? null,
      ...(opts.accessWatchLease ? { accessWatchLease: opts.accessWatchLease } : {}),
    });
    if (!updated) {
      const fresh = await this.repo.get(ctx, id);
      // A concurrent delete → genuinely gone.
      if (!fresh) throw new NotFoundException('account not found');
      // Credential/scope changed mid-probe: return the CURRENT honest (reset/unchecked) state; probe discarded.
      if (audited) await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'account-recheck:discarded-stale-probe', detail: fresh.name });
      return toSafe(fresh, now.getTime());
    }
    // Audit the probe OUTCOME category only (ok / the sanitized reason is already secret-free, but keep the row terse).
    const outcome = !res.ok ? 'failed' : health.lastRoleError ? 'role-blocked' : 'ok';
    if (audited) await this.audit.append(ctx, { actorUserId: ctx.userId, action: `account-recheck:${outcome}`, detail: updated.name });
    return toSafe(updated, now.getTime());
  }

  /**
   * One run of the access watch for one account (owner decision D2 = SELF, 2026-09-19): re-check it quietly, fold what
   * was found into the recorded state, and report ONLY a change — one audit row, which the Notifications feed shows.
   *
   * The record is per credential GENERATION: a rotated credential is a different identity, so its record starts over
   * rather than reporting the rotation as a loss. The first reading of any dimension is recorded, never reported.
   * A server-clock claim serializes replica probes. Its owner, expiry and identity fence every probe-marker write;
   * a prior-state CAS and audit insert commit in one transaction. A crash before commit leaves the old baseline;
   * a replay after commit sees that baseline already advanced, so the same transition has no second fact.
   * A failed run (the account vanished, the database refused) throws to the caller, which counts it and moves on.
   */
  async watchAccess(ctx: OrgContext, id: string, now = new Date(), dueBefore = now): Promise<{ changes: AccessChange[]; recorded: boolean }> {
    if (!this.mongo) throw new Error('Mongo transaction required for access watch');
    const claimed = await this.repo.claimAccessWatch(ctx, id, dueBefore);
    const lease = claimed?.accessWatchLease;
    if (!claimed || !lease) return { changes: [], recorded: false };
    try {
      await this.recheck(ctx, id, { audit: false, accessWatchLease: lease });
      const doc = await this.repo.get(ctx, id);
      if (!doc || doc.accessWatchLease?.owner !== lease.owner ||
          (doc.credentialGeneration ?? null) !== lease.generation || (doc.scopeRg ?? null) !== lease.scopeRg) {
        return { changes: [], recorded: false };
      }
      const prior = claimed.accessWatch && (claimed.accessWatch.generation ?? null) === lease.generation &&
        (claimed.accessWatch.scopeRg ?? null) === lease.scopeRg ? (claimed.accessWatch.state as AccessState) : {};
      const { next, changes } = foldAccess(prior, readAccess(doc));
      // Start-of-pass time may be minutes old by this account's turn. Schedule the next check from completion.
      const observedAt = new Date();
      const recorded = await this.mongo.withTransaction(async (session) => {
        const saved = await this.repo.setAccessWatch(ctx, id,
          { state: next, at: observedAt, generation: lease.generation, scopeRg: lease.scopeRg },
          { lease, prior: claimed.accessWatch }, session);
        if (saved && changes.length) await this.audit.appendAccessWatchChange(ctx,
          { accountId: id, owner: lease.owner, detail: describeAccessChanges(doc.name, changes), at: observedAt }, session);
        return saved;
      });
      return { changes: recorded ? changes : [], recorded };
    } finally {
      await this.repo.releaseAccessWatch(ctx, id, lease.owner).catch(() => {
        // The bounded lease still expires if a disconnected database prevents release.
        this.logger.warn(`access watch claim release failed org=${ctx.orgId} account=${id}`);
      });
    }
  }

  /**
   * The real, live credential probe (legacy-parity): mint via the seam (org-isolated decrypt), then acquire an ARM
   * token to prove the session authenticates. Azure-specific only because the probe IS Azure auth today; the mint
   * stays behind the cloud-agnostic seam. NEVER throws (folds every failure into a safe reason) and NEVER returns the
   * token/credential. An unwired seam ⇒ a failed probe with a clear reason (never a fabricated "ok").
   */
  /**
   * `category` says whether AZURE refused the credential (`auth_failed`) or the probe could not tell (`transient`) —
   * a timeout, a throttle, an unconfigured seam or an empty token prove nothing about the credential, and the access
   * watch must not report them as lost access (access-watch.ts).
   */
  private async refreshProviderReadiness(ctx: OrgContext, doc: AccountDoc): Promise<void> {
    if (!this.providers || doc.connectRoute !== 'express' || installedExpressManifest(doc) < EXPRESS_MANIFEST_VERSION) return;
    const readings: ExpressProviderResultV1[] = [];
    for (const namespace of EXPRESS_PROVIDER_NAMESPACES) {
      const observedAt = new Date().toISOString();
      let reading: ExpressProviderResultV1;
      try {
        const state = observedStateOf(await this.providers.read({ scope: trustedScopeFromContext(ctx), account: doc, namespace,
          signal: AbortSignal.timeout(PREREQ_DEADLINE_MS) }));
        const outcome = state === 'Registered' ? 'registered' : state === 'Registering' ? 'registering'
          : state === 'NotRegistered' ? 'not-registered' : state === 'Unregistering' ? 'unknown' : 'malformed';
        reading = { namespace, subscriptionId: doc.subscriptionId, observedState: state, outcome, dispatch: 'none', observedAt, observedBy: 'app', asOf: observedAt };
      } catch (err) {
        // Any failure — a 403, a throttle, a timeout, a credential problem — means the status could not be read.
        if (!(err instanceof ProviderReadError)) throw err;
        reading = { namespace, subscriptionId: doc.subscriptionId, observedState: 'unreadable', outcome: 'unavailable', dispatch: 'none', observedAt, observedBy: 'app', asOf: observedAt };
      }
      readings.push(reading);
    }
    // Merged into what is stored NOW, not into this request's snapshot (R18A2-B1: a concurrent re-check's newer
    // evidence must survive).
    await this.repo.mergeProviderReadiness(ctx, doc._id, doc.credentialGeneration ?? null, readings);
  }

  private async probeCredential(ctx: OrgContext, doc: AccountDoc): Promise<{ ok: boolean; reason: string | null; category: 'auth_failed' | 'transient' | null }> {
    if (!this.seams) return { ok: false, reason: 'credential probe unavailable — the Azure seam is not configured', category: 'transient' };
    try {
      const cred = await this.seams.forContext(ctx).identity.credentialFor(accountRefFromAccountDoc(ctx, doc));
      if (cred.provider !== 'azure') return { ok: false, reason: `unsupported provider for probe: ${cred.provider}`, category: 'transient' };
      // A real ARM token fetch — the honest "does this credential authenticate" check (legacy azure-compute:71).
      const token = await (cred.tokenCredential as TokenCredential).getToken(ARM_SCOPE);
      if (!token?.token) return { ok: false, reason: 'could not acquire a management token', category: 'transient' };
      return { ok: true, reason: null, category: null };
    } catch (err) {
      // sanitize — a raw SP/MSAL error can echo credential material (§5.3); log server-side, store/return only the category.
      const reason = safeAzureMessage(err);
      this.logger.warn(`recheck probe failed for org ${ctx.orgId} account ${doc._id}: ${reason}`);
      return { ok: false, reason, category: classifyAzureError(err) === 'auth_failed' ? 'auth_failed' : 'transient' };
    }
  }

  /**
   * The ROLE-USABLE probe (verify check 2): a live, SCOPED VM list with the account's own credential — the check the
   * sign-in probe cannot make (a valid token proves Entra authentication, not one byte of ARM authorization; the
   * exact hole the "UI green, worker 403" incident fell through). The list is scoped by the STORED Step-5 choice
   * (`scopeRg` → `list(rg)`, else `listAll()`) via the ref's `azureScopeRg` — so an RG-scoped grant verifies against
   * the RG it was actually made on. NEVER throws; failures fold to the sanitized category (§5.3). OK + 0 boxes is a
   * SUCCESS (role works, nothing tagged yet) — the count is surfaced, never judged.
   */
  /**
   * Verify check 3 (OPTIONAL): can this credential read billed cost? A minimal org-isolated Cost Management
   * probe through the SAME seam the cost screens use (`managedSliceMtd` — spotOrg-nonce scoped, never another
   * org's spend). NEVER throws; never returns amounts to the caller — this is an ACCESS check, not a number.
   */
  private async probeCostAccess(
    ctx: OrgContext,
    doc: AccountDoc,
  ): Promise<{ ok: true } | { ok: false; reason: string; category: 'forbidden' | 'unauthorized' | 'transient'; retryAt?: Date }> {
    const retryAt = doc.lastCostRetryAt;
    if (retryAt && retryAt.getTime() > Date.now()) return {
      ok: false, reason: 'Azure Cost Management requests are paused until the retry time', category: 'transient', retryAt,
    };
    if (!this.seams) return { ok: false, reason: 'cost probe unavailable — the Azure seam is not configured', category: 'transient' };
    try {
      // `fresh: true` — a VERIFICATION may only claim what a LIVE probe proved: never served from the cost
      // cache (positive or negative); the live result is written back so background pollers are absorbed.
      const r = await this.seams.forContext(ctx).cost.managedSliceMtd(accountRefFromAccountDoc(ctx, doc), doc.spOrgNonce, { fresh: true });
      if (r.status === 'ok') return { ok: true };
      if (r.status === 'forbidden')
        return { ok: false, reason: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription', category: 'forbidden' };
      if (r.status === 'unauthorized')
        return {
          ok: false,
          // Honest + permanent-shaped: NOT retryable copy, NOT a role hint — the UI renders category-driven guidance.
          reason: 'billed-cost access rejected by Azure Cost Management — not a role issue',
          category: 'unauthorized',
        };
      if (r.retryAt && Number.isFinite(Date.parse(r.retryAt)) && Date.parse(r.retryAt) > Date.now()) return {
        ok: false, reason: 'Azure Cost Management requests are paused until the retry time', category: 'transient', retryAt: new Date(r.retryAt),
      };
      return { ok: false, reason: 'billed-cost service unavailable — transient; retry later', category: 'transient' };
    } catch (err) {
      // The CATEGORY comes from the classifier, never from the display copy — a thrown 403's safe
      // message ("The account lacks permission…") carries no "forbidden" token (re-audit F1). A thrown 401
      // (auth_failed) is the SAME cost-API rejection as the inline 401 → unauthorized, not transient.
      const reason = safeAzureMessage(err);
      this.logger.warn(`cost-access probe failed for org ${ctx.orgId} account ${doc._id}: ${reason}`);
      const cat = classifyAzureError(err);
      if (cat === 'auth_failed')
        // The FIXED rejection copy (design §1) — a generic "credentials invalid" safe message under the
        // unauthorized guidance would contradict the "not a role issue" headline (codex phase-loop finding).
        return { ok: false, reason: 'billed-cost access rejected by Azure Cost Management — not a role issue', category: 'unauthorized' };
      return { ok: false, reason, category: cat === 'forbidden' ? 'forbidden' : 'transient' };
    }
  }

  /**
   * Verify check 4 (A5): the Monitoring-access probe — a bounded, zero-VM-safe, subscription-scope Activity-Log
   * read via the OPTIONAL `monitoring` seam. 'unprobeable' = the seam is absent/unwired here — the caller writes
   * NOTHING then (absence of a probe is not evidence), so declared-state rendering is untouched.
   */
  private async probeMonitoringAccess(
    ctx: OrgContext,
    doc: AccountDoc,
  ): Promise<{ ok: true } | { ok: false; reason: string; category: 'forbidden' | 'unauthorized' | 'transient' | 'unprobeable' }> {
    const monitoring = this.seams?.forContext(ctx).monitoring;
    if (!monitoring) return { ok: false, reason: 'monitoring probe unavailable — no monitoring seam wired', category: 'unprobeable' };
    try {
      const r = await monitoring.probeActivityRead(accountRefFromAccountDoc(ctx, doc));
      if (r.status === 'ok') return { ok: true };
      if (r.status === 'forbidden')
        return { ok: false, reason: 'activity-log access forbidden — grant “Monitoring Reader” on the subscription', category: 'forbidden' };
      if (r.status === 'unauthorized')
        return { ok: false, reason: 'activity-log access rejected by Azure — credential problem, not a role issue', category: 'unauthorized' };
      return { ok: false, reason: 'activity-log service unavailable — transient; retry later', category: 'transient' };
    } catch (err) {
      const reason = safeAzureMessage(err);
      this.logger.warn(`monitoring-access probe failed for org ${ctx.orgId} account ${doc._id}: ${reason}`);
      const cat = classifyAzureError(err);
      if (cat === 'auth_failed') return { ok: false, reason: 'activity-log access rejected by Azure — credential problem, not a role issue', category: 'unauthorized' };
      return { ok: false, reason, category: cat === 'forbidden' ? 'forbidden' : 'transient' };
    }
  }

  /**
   * WRITE-grant verification via checkAccess (capability-mgmt §15R). For each WRITE bundle it self-queries the SP's
   * effective access to that bundle's actions at the account scope (the granted RG when set, else the subscription),
   * applies the STRICT F3 bijection (`resolveCheckAccess`), and writes the mutually-exclusive marker via
   * `setWriteCheck` (allowed→writeCheckAt / denied→writeCheckDenied / inconclusive→clear writeCheckAt only). Guarded
   * by the credential generation (a mid-probe rotation discards the stale verdict). FAIL-OPEN + NON-mutating: an
   * unwired seam, an absent `checkAccess`, or any error → `inconclusive` (never a false grant, never a break). NOT
   * called by the reconcile worker. Live ARM is GATE-D (verify on the owner's Azure).
   */
  private async probeWriteAccess(ctx: OrgContext, doc: AccountDoc, credentialOk: boolean, accessWatchLease?: AccessWatchLease): Promise<void> {
    const now = new Date();
    const expected = { generation: doc.credentialGeneration ?? null, scopeRg: doc.scopeRg ?? null,
      ...(accessWatchLease ? { accessWatchLease } : {}) };
    // create verifies the create+network UNION at the RG scope ONLY, and is skipped without scopeRg (§15R F4).
    const bundles: Array<{ key: ToggleableCapabilityKey; actions: string[]; scope: string | null; skip: boolean }> = [
      { key: 'power', actions: [...requiredCapability('power').actions], scope: doc.scopeRg ?? null, skip: false },
      { key: 'run-command', actions: [...requiredCapability('run-command').actions], scope: doc.scopeRg ?? null, skip: false },
      { key: 'create', actions: [...requiredCapability('create').actions, ...requiredCapability('network').actions], scope: doc.scopeRg ?? null, skip: !doc.scopeRg },
    ];
    // TOTAL fail-open (impl review #3/#4): the ENTIRE setup + loop is guarded; ANY failure — seam resolution, the
    // account-ref build, a credential failure, an unwired/absent checkAccess, a per-bundle error — writes
    // `inconclusive` (which CLEARS a stale `writeCheckAt`, leaving provenAt/deniedAt intact → degrades to
    // `declared`/`provenAt`), never a false grant and never a throw into recheck.
    const clearAll = async (reason: string) => {
      for (const b of bundles) { if (!b.skip) await this.repo.setWriteCheck(ctx, doc._id, b.key, 'inconclusive', now, expected); }
      if (reason) this.logger.warn(`write-access verification skipped for org ${ctx.orgId} account ${doc._id}: ${reason}`);
    };
    try {
      const inv = this.seams?.forContext(ctx).inventory;
      // credential failing OR no checkAccess seam → we cannot re-verify a WRITE grant now: invalidate any stale
      // check-positive so a token/seam failure can never retain a false `granted` (§15R error/token-fail clears writeCheckAt).
      if (!credentialOk || !inv?.checkAccess) { await clearAll(credentialOk ? '' : 'sign-in failing'); return; }
      const ref = accountRefFromAccountDoc(ctx, doc);
      for (const b of bundles) {
        if (b.skip) continue;
        try {
          const rows = await inv.checkAccess(ref, b.actions, b.scope);
          await this.repo.setWriteCheck(ctx, doc._id, b.key, resolveCheckAccess(b.actions, rows), now, expected);
        } catch (err) {
          this.logger.warn(`write-access checkAccess probe failed for org ${ctx.orgId} account ${doc._id} bundle ${b.key}: ${safeAzureMessage(err)}`);
          await this.repo.setWriteCheck(ctx, doc._id, b.key, 'inconclusive', now, expected);
        }
      }
    } catch (err) {
      // setup (seam/ref) threw — total fail-open: clear all, never propagate into recheck.
      await clearAll(safeAzureMessage(err)).catch(() => undefined);
    }
  }

  private async probeRoleUsable(ctx: OrgContext, doc: AccountDoc): Promise<{ ok: true; count: number } | { ok: false; reason: string; category: 'forbidden' | 'unauthorized' | 'transient' }> {
    if (!this.seams) return { ok: false, reason: 'role probe unavailable — the Azure seam is not configured', category: 'transient' };
    try {
      const boxes = await this.seams.forContext(ctx).inventory.listManagedBoxes(accountRefFromAccountDoc(ctx, doc));
      await this.connectionMetrics?.recordExpressInventory(ctx, doc);
      return { ok: true, count: boxes.length };
    } catch (err) {
      const reason = safeAzureMessage(err);
      this.logger.warn(`role-usable probe failed for org ${ctx.orgId} account ${doc._id}: ${reason}`);
      // STRUCTURED category (impl review): a confirmed forbidden/unauthorized must fail capability effectiveness
      // closed (capability-status), distinct from a transient that keeps last-known-good. Mirrors the cost probe.
      const cat = classifyAzureError(err);
      const category: 'forbidden' | 'unauthorized' | 'transient' = cat === 'forbidden' ? 'forbidden' : cat === 'auth_failed' ? 'unauthorized' : 'transient';
      return { ok: false, reason, category };
    }
  }

  /**
   * The connected account's resource groups that hold managed boxes — the AUTO-POPULATED source for the Manage-screen
   * "which RGs do we manage?" picker. The operator can't list RGs PRE-grant (the SP has no role yet, and the app never
   * uses the host `az` — multi-customer isolation); POST-grant the vaulted SP CAN read its VMs, so we derive the RGs
   * from the managedBy-tagged boxes it sees (no extra Azure permission / no new SDK). Read-only. NEVER throws — a SP
   * that lacks VM-read (or an unwired seam) folds into a safe `reason` (forbidden / unavailable), never a fabricated
   * empty "you have no resource groups".
   */
  async listResourceGroups(ctx: OrgContext, id: string): Promise<AccountResourceGroups> {
    const doc = await this.repo.get(ctx, id);
    if (!doc) throw new NotFoundException('account not found'); // cross-org / missing id — never leaks existence
    if (!this.seams) return { resourceGroups: [], reason: 'inventory unavailable — the Azure seam is not configured' };
    try {
      const inv = this.seams.forContext(ctx).inventory;
      const ref = accountRefFromAccountDoc(ctx, doc);
      const boxes = await inv.listManagedBoxes(ref);
      const counts = new Map<string, number>();
      for (const b of boxes) {
        const rg = b.loc.groupOrName?.trim();
        if (rg) counts.set(rg, (counts.get(rg) ?? 0) + 1);
      }
      let reason: string | null = null;
      const bound = listingPolicyFor(doc);
      if (bound) {
        /**
         * GRANT-1 (2026-10-08): an express connection bound to one resource group can only ever manage that group, so
         * the picker answers with that group alone. The subscription-level group list is neither needed nor granted — the
         * express subscription role deliberately leaves `resourceGroups/read` at subscription scope out. The count is
         * the real one from the group-scoped box list above (case folded: ARM ids do not keep the group's casing).
         */
        let boxCount = 0;
        for (const [rg, n] of [...counts]) {
          if (rg.toLowerCase() === bound.resourceGroup.toLowerCase()) { boxCount += n; counts.delete(rg); }
        }
        counts.set(bound.resourceGroup, boxCount);
      } else if (inv.listAllResourceGroups) {
        // Best-effort DISCOVERY: also list ALL resource groups the credential can read (real ARM list) so the
        // create-grant helper can offer them — even on a fresh account with no managed boxes yet. FAIL-OPEN: an absent
        // method or a `resourceGroups/read` forbidden leaves ONLY the managed-box-derived RGs (the prior behavior), with
        // a disclosed reason; it never fails the call. Groups without managed boxes carry boxCount 0.
        try {
          for (const rg of await inv.listAllResourceGroups(ref)) {
            const name = rg.trim();
            if (name && !counts.has(name)) counts.set(name, 0);
          }
        } catch (discoverErr) {
          reason = `couldn’t list all resource groups (${safeAzureMessage(discoverErr)}) — showing only groups with managed boxes; grant Reader on the subscription to list all`;
          this.logger.warn(`resource-groups full-list failed for org ${ctx.orgId} account ${doc._id}: ${safeAzureMessage(discoverErr)}`);
        }
      }
      const resourceGroups = [...counts.entries()]
        .map(([resourceGroup, boxCount]) => ({ resourceGroup, boxCount }))
        .sort((a, b) => a.resourceGroup.localeCompare(b.resourceGroup));
      return { resourceGroups, reason };
    } catch (err) {
      // sanitize (§5.3) — never echo a raw ARM/SP error; return only the category (forbidden = SP lacks VM read, etc.).
      const reason = safeAzureMessage(err);
      this.logger.warn(`resource-groups list failed for org ${ctx.orgId} account ${doc._id}: ${reason}`);
      return { resourceGroups: [], reason };
    }
  }
}

/** Thrown inside the removal transaction to abort it; mapped to a 409 outside. Never reaches a caller as-is. */
class AccountCreateInFlight extends Error {
  constructor(
    readonly count: number,
    readonly classes: { pendingCreates: number; unresolvedAttempts: number; unresolvedRecords: number; holds: number },
  ) { super('account has a create in flight'); }
}
class AccountDeleteInFlight extends Error {
  constructor(readonly count: number) { super('account has an unfinished box delete'); }
}
