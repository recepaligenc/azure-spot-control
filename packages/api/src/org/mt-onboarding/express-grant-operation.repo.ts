import { ConflictException, Injectable, Optional } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import { isDuplicateAccountName, type AccountDoc } from '../repos/accounts.repo';
import type { ExpressAttemptDoc } from './express-attempt.repo';
import type {
  ExpressFailureReason, ExpressGrantEvidenceV1, ExpressGrantJournalEntryV2, ExpressProviderJournalEntryV1, ExpressProviderResultV1,
} from '../../../../contracts/src/m7-express-connect';
import { ExpressTargetLeaseRepo, ExpressTargetSuperseded, ExpressTargetTakenOver, expressTargetKey, type HeldTargetLease } from './express-target-lease.repo';
import { ProviderCheckpointRefused, foldProviderEvidence, mergeProviderResult } from './express-provider-registration';
import { boundExpressScope, expressAccountBindingFilter, matchesExpressAccount } from './express-account-binding';
import { GRANT_OPERATION_STATUS as OP, transitionSources, transitionTarget } from './express-connect.machine';
import { ownershipCodeFrom, usableGeneration, type UsableNames } from '../../azure/ownership-names';

// Every state written here is a declared transition target (W3, 2026-10-04); a refused target fails the import.
const CLAIM_FROM = transitionSources('grant-claimed');
const CLAIMED = transitionTarget('grant-claimed', 'granting');
const FAILED_REFUSED = transitionTarget('grant-failed', 'partial');
const FAILED_UNKNOWN = transitionTarget('grant-failed', 'recovery-required');
const RELEASE_FROM = transitionSources('grant-released-unstarted');
const CANCEL_FROM = transitionSources('cancel-requested');
const CANCEL_WHILE_RUNNING = transitionTarget('cancel-requested', 'cancellation-requested');
const CANCEL_WITH_PROGRESS = transitionTarget('cancel-requested', 'recovery-required');
const CANCEL_EMPTY = transitionTarget('cancel-requested', 'abandoned');
const COMPLETE_FROM = transitionSources('grant-succeeded');
const COMPLETED = transitionTarget('grant-succeeded', 'granted');

/**
 * API-F-002: the new account's name was taken by another account between the setup-start name check
 * (`findExpressCreateConflict`) and this completion's insert — the `accounts` unique `name_1` index refused it. The
 * attempt records it as `name-taken`, never as an Azure outage.
 */
export class ExpressAccountNameTaken extends Error {
  constructor() {
    super('an account with this name was created while the setup ran');
    this.name = 'ExpressAccountNameTaken';
  }
}

/** The journal shares the attempt document: claiming, cancellation and progress have one atomic fence. */
@Injectable()
export class ExpressGrantOperationRepo {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService,
    /** GRANT-1 W2: completion's authorisation point. Required whenever a lease is passed to `complete`. */
    @Optional() private readonly leases?: ExpressTargetLeaseRepo) {}
  private attempts(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<ExpressAttemptDoc>('express_attempts'); }

  async claim(ctx: OrgContext, id: string, previewDigest: string): Promise<ExpressAttemptDoc | null> {
    const now = new Date();
    return this.attempts(ctx).findOneAndUpdate({ _id: id, orgId: ctx.orgId, schemaVersion: 2,
      state: { $in: CLAIM_FROM },
      'preview.digest': previewDigest, expiresAt: { $gt: now }, azureToken: { $ne: null },
      'operation.cancellationRequested': { $ne: true },
      $or: [{ operation: null }, { 'operation.status': { $ne: OP.running } }, { 'operation.leaseUntil': { $lte: now } }],
    } as never, [{ $set: { state: CLAIMED, failureReason: null, operation: { $mergeObjects: [{ journal: [] }, { $ifNull: ['$operation', {}] },
      { owner: randomBytes(24).toString('hex'), leaseUntil: new Date(Date.now() + 120_000),
        status: OP.running, cancellationRequested: false }] }, updatedAt: now } }] as never, { returnDocument: 'after' });
  }

  async checkpoint(ctx: OrgContext, id: string, owner: string, entry: ExpressGrantJournalEntryV2, beforeWrite: boolean): Promise<void> {
    const filter = { _id: id, orgId: ctx.orgId, 'operation.owner': owner,
      ...(beforeWrite ? { 'operation.cancellationRequested': false, 'operation.leaseUntil': { $gt: new Date() } } : {}) };
    const result = await this.attempts(ctx).updateOne(filter as never,
      { $push: { 'operation.journal': entry }, $set: { updatedAt: new Date() } } as never);
    if (result.matchedCount !== 1) throw new Error('grant claim lost or cancellation requested');
  }

  /**
   * GRANT-1 W3 — journal a provider step in `operation.providerJournal`, never in `journal` (pre-GRANT-1 readers
   * format every `journal` entry's role fields). Same fences as `checkpoint` when it precedes a write.
   */
  async providerCheckpoint(ctx: OrgContext, id: string, owner: string, entry: ExpressProviderJournalEntryV1, beforeWrite: boolean, timeoutMs?: number): Promise<void> {
    const filter = { _id: id, orgId: ctx.orgId, 'operation.owner': owner,
      ...(beforeWrite ? { 'operation.cancellationRequested': false, 'operation.leaseUntil': { $gt: new Date() } } : {}) };
    // R6A1-B3: the provider step's remaining time is this write's database timeout, so a slow write is abandoned by
    // the driver instead of holding the grant (the caller maps the timeout to `ProviderStepDeadline`).
    const result = await this.attempts(ctx).updateOne(filter as never,
      { $push: { 'operation.providerJournal': entry }, $set: { updatedAt: new Date() } } as never,
      timeoutMs !== undefined ? { timeoutMS: Math.max(1, Math.floor(timeoutMs)) } : undefined);
    if (result.matchedCount !== 1) throw new ProviderCheckpointRefused();
  }

  async fail(ctx: OrgContext, id: string, owner: string, uncertain: boolean, reason: ExpressFailureReason | null = null): Promise<void> {
    const unknownOutcome = { $or: [uncertain, { $eq: ['$operation.cancellationRequested', true] }] };
    await this.attempts(ctx).updateOne({ _id: id, 'operation.owner': owner, state: { $in: transitionSources('grant-failed') } } as never,
      [{ $set: { state: { $cond: [unknownOutcome, FAILED_UNKNOWN, FAILED_REFUSED] },
        'operation.status': { $cond: [unknownOutcome, OP.recoveryRequired, OP.partial] }, failureReason: reason, updatedAt: new Date() } }] as never);
  }

  /** A local gate closed before dispatch. Never erase a previous write or a concurrent cancellation. */
  async releaseUnstarted(ctx: OrgContext, id: string, owner: string): Promise<boolean> {
    const result = await this.attempts(ctx).updateOne({ _id: id, orgId: ctx.orgId, state: { $in: RELEASE_FROM },
      'operation.owner': owner, 'operation.status': OP.running, 'operation.journal': { $size: 0 },
      'operation.cancellationRequested': false } as never,
    { $set: { operation: null, updatedAt: new Date() } });
    return result.matchedCount === 1;
  }

  async cancel(ctx: OrgContext, id: string): Promise<ExpressAttemptDoc | null> {
    // Pipeline evaluates current claim/journal atomically, including a claim racing this cancellation.
    return this.attempts(ctx).findOneAndUpdate({ _id: id, orgId: ctx.orgId,
      state: { $in: CANCEL_FROM } } as never, [{ $set: {
      state: { $cond: [{ $eq: ['$operation.status', OP.running] }, CANCEL_WHILE_RUNNING,
        { $cond: [{ $gt: [{ $size: { $ifNull: ['$operation.journal', []] } }, 0] }, CANCEL_WITH_PROGRESS, CANCEL_EMPTY] }] },
      operation: { $mergeObjects: [{ $ifNull: ['$operation', {}] }, { cancellationRequested: true }] }, azureToken: null, refreshLease: null,
      generation: { $add: [{ $ifNull: ['$generation', 0] }, 1] }, updatedAt: new Date(),
    } }] as never, { returnDocument: 'after' });
  }

  async complete(ctx: OrgContext, doc: ExpressAttemptDoc, owner: string, evidence: ExpressGrantEvidenceV1,
    credential: NonNullable<AccountDoc['expressCredential']>, lease?: HeldTargetLease,
    names: UsableNames = 1): Promise<ExpressAttemptDoc | null> {
    // The caller asked the guard for THIS attempt's generation; a caller that forgot is refused, never given other names.
    if (usableGeneration(names) !== (doc.nameGeneration ?? 1)) throw new Error('the account would not get the names its setup installed');
    if (lease && !this.leases) throw new Error('target lease store unavailable — cannot authorise completion');
    const accountId = doc.accountId || `a${createHash('sha256').update(`${ctx.orgId}:${doc._id}`).digest('hex').slice(0, 24)}`;
    const subscriptionId = doc.scope!.split('/')[2];
    const scopeRg = /\/resourceGroups\/([^/]+)$/i.exec(doc.scope!)?.[1] ?? null;
    const manifestRef = (generation: number) => evidence.manifest ? { expressManifest: { version: evidence.manifest.version,
      digest: evidence.manifest.digest, installedAt: new Date(), principalId: credential.principalId, scope: doc.scope!.toLowerCase(),
      credentialGeneration: generation } } : {};
    const readiness = (prev: Record<string, ExpressProviderResultV1> | undefined) => {
      // R7A-B1: the account also receives the evidence of this attempt's EARLIER runs and of the setup it resumed — a
      // deadline (or a possibly-sent request) that lives only there must reach the account, or the next
      // re-authorization would act as if it never happened. Then this run's results, the newest.
      const next = foldProviderEvidence(prev ?? {}, subscriptionId, doc.priorProviders, doc.operation?.providerJournal);
      for (const result of evidence.providers ?? []) next[result.namespace] = mergeProviderResult(next[result.namespace], result);
      return Object.keys(next).length ? { providerReadiness: next } : {};
    };
    return this.mongo.withTransaction(async session => {
      const accounts = this.store.for(ctx.orgId).collection<AccountDoc>('accounts');
      // GRANT-1 W2 — one express account per canonical target, read INSIDE the transaction (the grant-time check is only
      // a preflight). Used twice below, so "already saved" is always this one reading.
      const targetSaved = async (): Promise<boolean> => {
        const target = expressTargetKey(doc.consentedTenantId!, subscriptionId, doc.scope!);
        const existing = await accounts.find({ orgId: ctx.orgId, connectRoute: 'express' } as never, { session })
          .project<{ azureTenantId?: string; subscriptionId?: string; scopeRg?: string | null }>({ azureTenantId: 1, subscriptionId: 1, scopeRg: 1 }).toArray();
        return existing.some(a => !!a.azureTenantId && !!a.subscriptionId && expressTargetKey(a.azureTenantId, a.subscriptionId,
          `/subscriptions/${a.subscriptionId}${a.scopeRg ? `/resourceGroups/${a.scopeRg}` : ''}`) === target);
      };
      // GRANT-1 W2 — completion's authorisation point. A takeover changed the epoch, so a taken-over owner is refused
      // whichever finishes first; an expired owner nobody took over completes. Rerun on every transaction retry.
      // The refusal says WHICH (build review round 4): `superseded` only when a connection for the target is actually
      // saved — and only for a new connection, since a re-authorized account exists whether or not the other setup
      // finished — otherwise `taken-over`, which stays resumable because the other setup may still fail.
      if (lease && !await this.leases!.releaseForCompletion(ctx, lease, session)) {
        throw !doc.accountId && await targetSaved() ? new ExpressTargetSuperseded() : new ExpressTargetTakenOver();
      }
      let account: AccountDoc | null = null;
      if (doc.accountId) {
        const binding = doc.accountBinding;
        account = await accounts.findOne({ _id: accountId, orgId: ctx.orgId }, { session });
        if (!binding || binding.accountId !== accountId || binding.orgId !== ctx.orgId || !matchesExpressAccount(binding, account)
          || boundExpressScope(binding).toLowerCase() !== doc.scope!.toLowerCase()
          || boundExpressScope(binding).toLowerCase() !== evidence.scope.toLowerCase()
          || binding.tenantId.toLowerCase() !== doc.consentedTenantId?.toLowerCase()
          || binding.clientId.toLowerCase() !== credential.clientId.toLowerCase()
          || binding.principalId.toLowerCase() !== credential.principalId.toLowerCase()) {
          throw new ConflictException('the existing Express target changed or was removed; restart permission setup from the saved connection');
        }
      }
      const saved = await this.attempts(ctx).findOneAndUpdate({ _id: doc._id, orgId: ctx.orgId,
        state: { $in: COMPLETE_FROM }, 'operation.owner': owner, 'operation.cancellationRequested': false,
      } as never, { $set: { state: COMPLETED, accountId, evidence, failureReason: null, pendingExchange: null, azureToken: null,
        refreshLease: null, 'operation.status': OP.complete, updatedAt: new Date() }, $inc: { generation: 1 } } as never,
      { session, returnDocument: 'after' });
      if (!saved) return null;
      if (doc.accountId) {
        const updated = await accounts.findOneAndUpdate(expressAccountBindingFilter(doc.accountBinding!) as never,
        { $set: { source: 'express-app', connectRoute: 'express', expressCredential: credential,
          spClientId: credential.clientId, scopeRg: doc.accountBinding!.scopeRg, lastTokenOkAt: null, lastError: null, capabilityEvidence:{},
          credentialGeneration: (doc.accountBinding!.credentialGeneration ?? 0) + 1,
          ...manifestRef((doc.accountBinding!.credentialGeneration ?? 0) + 1), ...readiness(account?.providerReadiness) },
          $unset: { spSecretEnc: '', spCertEnc: '', wifConfig: '', provenAt:'', deniedAt:'',
            writeCheckAt:'',writeCheckDenied:'',retryGrant:'',accessWatch:'',lastRoleOkAt:'',lastCostOkAt:'',lastMonitoringOkAt:'' },
        } as never, { session, returnDocument: 'after' });
        if (!updated) throw new ConflictException('the target account changed or was removed during grant; restart permission setup');
        if (doc.metricVersion === 1) {
          const binding = { metricVersion: 1 as const, attemptId: doc._id,
            credentialGeneration: updated.credentialGeneration!, scope: doc.scope!.toLowerCase() };
          await accounts.updateOne({ _id: accountId, orgId: ctx.orgId }, { $set: { expressMetricBinding: binding } }, { session });
          await this.attempts(ctx).updateOne({ _id: doc._id, orgId: ctx.orgId },
            { $set: { runtimeMetricBinding: { credentialGeneration: binding.credentialGeneration, scope: binding.scope } } }, { session });
        } else {
          // Completing a legacy journal cannot manufacture a versioned denominator.
          await accounts.updateOne({ _id: accountId, orgId: ctx.orgId }, { $unset: { expressMetricBinding: '' } }, { session });
        }
      } else {
        // GRANT-1 W2 — one express account per canonical target. Two setups for one target serialise on the lease
        // document's key.
        if (await targetSaved()) throw new ExpressTargetSuperseded();
        await accounts.insertOne({ _id: accountId, orgId: ctx.orgId, name: doc.pendingAccount!.name,
          source: 'express-app', connectRoute: 'express', azureTenantId: doc.consentedTenantId!, subscriptionId,
          spClientId: credential.clientId, expressCredential: credential, scopeRg,
          ...(doc.metricVersion === 1 ? { expressMetricBinding: { metricVersion: 1 as const,
            attemptId: doc._id, credentialGeneration: 1, scope: doc.scope!.toLowerCase() } } : {}),
          isDefault: false, credentialGeneration: 1, spOrgNonce: ownershipCodeFrom(randomBytes(12).toString('hex'), names), createdAt: new Date(),
          ...manifestRef(1), ...readiness(undefined),
        }, { session }).catch((err: unknown) => { throw isDuplicateAccountName(err) ? new ExpressAccountNameTaken() : err; });
        if (doc.metricVersion === 1) await this.attempts(ctx).updateOne({ _id: doc._id, orgId: ctx.orgId },
          { $set: { runtimeMetricBinding: { credentialGeneration: 1, scope: doc.scope!.toLowerCase() } } }, { session });
      }
      return saved;
    });
  }
}
