import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { isTerminalExpressState, EXPRESS_FROZEN_STATES, GRANT_OPERATION_STATUS, checkExpressTransition, transitionSources, transitionTarget, type ExpressTransitionName } from './express-connect.machine';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import type {
  ExpressConnectState, ExpressExchange, ExpressFailureReason, ExpressGrantEvidenceV1,
  ExpressGrantPreviewV2, ExpressGrantPreviewV3, ExpressGrantJournalEntryV2, ExpressProviderJournalEntryV1, ExpressProviderResultV1,
} from '../../../../contracts/src/m7-express-connect';
import { CONNECT_LIMITS } from './connect-time-limits';
import { usableGeneration, type NameGeneration, type UsableNames } from '../../azure/ownership-names';

/**
 * Durable storage for express-connect attempts (design/OAUTH-EXPRESS-CONNECT-DESIGN.md).
 *
 * WHY AN ATTEMPT IS PERSISTED AT ALL, rather than living in a session: the flow deliberately spans TWO PEOPLE and
 * therefore two sessions. A tenant admin consents; a subscription owner — who may not even be a user of this
 * product — later finishes the grant from a resumable link (§2.1/S4). An attempt held in the first person's session
 * would simply not exist when the second one arrives, which is the dead end the design forbids.
 *
 * WHAT IS DELIBERATELY ABSENT: any credential, token, or secret. `ExpressConnectAttemptV1` omits them by contract
 * and this document adds none. The express path exists partly to remove secret custody from onboarding; a token
 * cached here would hand it straight back.
 */
export interface ExpressAttemptDoc extends Document {
  _id: string; // attemptId
  orgId: string;
  schemaVersion?: 2;
  /** Only attempts begun after measurement activation belong to this cohort. */
  metricVersion?: 1;
  firstRuntimeVmInventoryAt?: Date;
  runtimeMetricBinding?: { credentialGeneration: number; scope: string };
  actor?: { userId: string; session: string; kind: 'app' | 'guest' };
  /** The sponsoring app administrator survives a guest actor taking over the Azure authorization. */
  initiatingUserId?: string;
  generation?: number;
  expiresAt?: Date;
  selectedSubscriptionId?: string | null;
  /** A routing suggestion from the initiating actor's verified session connection, not grant authority. */
  suggestedScope?: string;
  /** W4: the partial/unreconciled setup this one finishes. */
  resumeOf?: string | null;
  /**
   * Build review R6A1-B1 / R7A-B2: the provider evidence the setup this one finishes had recorded — its own journal
   * folded over what it carried — one reading per (subscription, namespace), every subscription kept, so a recorded
   * `Retry-After` survives "Finish setup" and a resume chain that changes subscription and comes back.
   */
  priorProviders?: ExpressProviderResultV1[] | null;
  /** W4: the setup that finished this one (`pending:<nonce>` while the hand-over is being written). */
  resumedBy?: string | null;
  /** W4: a `pending:` reservation lapses here, so a crash mid-resume cannot lock "Finish setup" forever. */
  resumeLeaseUntil?: Date | null;
  subscriptions?: Array<{ subscriptionId: string; displayName: string }>;
  preview?: ExpressGrantPreviewV2 | ExpressGrantPreviewV3 | null;
  appPrincipalId?: string | null;
  operation?: {
    owner: string; leaseUntil: Date; status: 'running' | 'partial' | 'recovery-required' | 'complete';
    cancellationRequested: boolean; journal: ExpressGrantJournalEntryV2[];
    /** GRANT-1 W3: provider steps, kept OUT of `journal` so pre-GRANT-1 readers never see them. */
    providerJournal?: ExpressProviderJournalEntryV1[];
  } | null;
  refreshLease?: { owner: string; expiresAt: Date } | null;
  /**
   * The account this attempt attaches permissions to — NULL while connecting a brand-new subscription.
   *
   * The record is created only when the grant SUCCEEDS (see the service). Creating it up front would leave a
   * half-real account behind every time a customer opened the flow and walked away, and those rows are worse than
   * useless: they appear in the account list looking connected while authorising nothing.
   */
  accountId: string | null;
  /** Existing Express targets are immutable across authorization, grant checkpoints and account completion. */
  accountBinding?: import('./express-account-binding').ExpressAccountBinding;
  /**
   * What to create once the grant lands, for an attempt that started with no account.
   *
   * ONLY A HUMAN LABEL. The subscription and tenant ids are NOT asked for: the tenant is whoever consented, and the
   * subscription comes from the read-only discovery step — both are learned, not typed. Asking an operator to
   * hand-copy two GUIDs before signing in would defeat the one thing this route promises, which is that there is
   * nothing to paste (owner, 2026-08-09).
   */
  pendingAccount: { name: string } | null;
  /**
   * Which brand names this setup installs, recorded when the attempt begins and so before any cloud write; the ownership
   * code minted at the end takes its shape from here. Missing (attempts begun before the field existed) = 1.
   */
  nameGeneration?: NameGeneration;
  /** The tenant that actually consented — proven by the verified callback, never typed or asserted. */
  consentedTenantId: string | null;
  /**
   * The outstanding consent request: the single-use `state` we issued and the tenant it was pinned to.
   *
   * Stored so the callback can be checked against a request WE made. Without it the callback route is an open door
   * — anyone could invoke it and claim a consent, which is exactly the bypass this replaced.
   */
  consent: { state: string; expectedTenantId: string | null; issuedAtMs: number; consumedAt: Date | null } | null;
  /**
   * The outstanding SIGN-IN request — the leg that discovers the directory.
   *
   * Separate from `consent` because they are two different exchanges with two different authorities, and collapsing
   * them would let a callback for one be spent on the other.
   */
  signin: { state: string; nonce: string; issuedAtMs: number; consumedAt: Date | null } | null;
  state: ExpressConnectState;
  pendingExchange: ExpressExchange | null;
  failureReason: ExpressFailureReason | null;
  handoffId: string | null;
  evidence: ExpressGrantEvidenceV1 | null;
  /** The ARM scope the customer picked (S3). Null until they choose. */
  scope: string | null;
  /**
   * The customer administrator's Azure tokens, obtained by the authorization-code exchange (owner decision
   * EXPRESS-TOKEN-CUSTODY, 2026-09-10, approved as `CUSTODY=ONAY; REFRESH=EVET`).
   *
   * WHY IT IS HERE AT ALL, since the design used to say the opposite. Discovery and the grant are separate
   * requests minutes apart, with the operator choosing a scope in between, so a token that lived only for one
   * request could not do the job. That is what makes this custody rather than a pass-through.
   *
   * WHAT IS STORED AND WHAT IS NOT. Ciphertext only — the plaintext token never rests here, never reaches a log,
   * an audit row, an error message or any API response. `scope` records the ONE Azure scope the token was
   * requested for, so what it can be used for stays bounded even though, with a refresh token, how long it lives
   * is not.
   *
   * THE REFRESH TOKEN IS THE DANGEROUS HALF, and it is named rather than folded in with the other. An access
   * token expires in about an hour, so holding one is bounded by that; a refresh token can mint fresh access to
   * that customer's cloud until it is revoked or expires under Entra's own policy. I recommended against taking
   * one, twice; the owner chose it for the interrupted-wizard case with that cost stated. Its presence is why
   * `clearTokens` is called on EVERY terminal state and on offboarding rather than only on the happy path — a
   * refresh token outliving the account it was taken for is the worst version of this.
   */
  /**
   * The outstanding AUTHORIZATION-CODE request: the single-use `state` we issued, the PKCE verifier that proves
   * the exchange belongs to the same session, and the directory it was pinned to.
   *
   * Same role as `consent` above and stored for the same reason: without it the callback route is an open door
   * that anyone could invoke and claim a code against.
   *
   * (Declared explicitly, which is not a formality here: `ExpressAttemptDoc extends Document`, and Mongo's index
   * signature makes `doc.anyFieldAtAll` type-check. A field this flow depends on would otherwise compile whether
   * or not it existed — so the type is documentation and protection only when the field is actually written down.)
   */
  /** Missing purpose is a pre-migration ARM request; an identity request never supplies Azure credentials. */
  codeRequest: { state: string; verifier: string; expectedTenantId: string; issuedAtMs: number; consumedAt: Date | null;
    nonce?: string; redirectUri?: string; generation?: number; purpose?: 'identity' | 'arm'; expectedOid?: string } | null;
  azureToken: {
    /** Ciphertext of the access token. */
    accessEnc: string;
    /** Ciphertext of the refresh token, when one was granted. */
    refreshEnc: string | null;
    /** When the ACCESS token stops working. Not the refresh token's life, which Entra governs and we do not see. */
    expiresAt: Date;
    /** The single Azure scope this was requested for — the bound on what it can do. */
    scope: string;
  } | null;
  /** The last discovery snapshot, so S3 can be re-rendered without a second read-only sign-in. */
  discovery: { visibleResourceGroups: string[]; signerCanAssignRoles: boolean; observedAt: Date } | null;
  startedAt: Date;
  updatedAt: Date;
}

/** An opaque, unguessable attempt id. Not a credential — the org scoping is the boundary — but not enumerable either. */
export const newAttemptId = (): string => 'ea' + randomBytes(12).toString('hex');

/** How long a "Finish setup" reservation holds before another request may take it over (machine work, not a person's window). */
export const RESUME_LEASE_MS = 120_000;

@Injectable()
export class ExpressAttemptRepo extends OrgScopedRepo<ExpressAttemptDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'express_attempts';

  async create(
    ctx: OrgContext,
    target: ({ accountId: string; accountBinding?: import('./express-account-binding').ExpressAccountBinding } | { pendingAccount: { name: string } }) & { tenantId?: string | null; nameGeneration: UsableNames },
  ): Promise<ExpressAttemptDoc> {
    const now = new Date();
    const doc = this.orgStore.for(ctx.orgId).stamp({
      _id: newAttemptId(),
      schemaVersion: 2,
      metricVersion: 1,
      generation: 1,
      expiresAt: new Date(now.getTime() + CONNECT_LIMITS.expressSetupWindowMs),
      operation: null,
      accountId: 'accountId' in target ? target.accountId : null,
      ...('accountId' in target && target.accountBinding ? { accountBinding: target.accountBinding } : {}),
      pendingAccount: 'pendingAccount' in target ? target.pendingAccount : null,
      nameGeneration: usableGeneration(target.nameGeneration),
      consentedTenantId: null,
      consent: null,
      signin: null,
      state: transitionTarget('created', 'not-started'),
      pendingExchange: null,
      failureReason: null,
      handoffId: null,
      evidence: null,
      scope: null,
      codeRequest: null,
      azureToken: null,
      discovery: null,
      startedAt: now,
      updatedAt: now,
    }) as ExpressAttemptDoc;
    return this.insert(ctx, doc);
  }

  async get(ctx: OrgContext, attemptId: string): Promise<ExpressAttemptDoc | null> {
    return this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .findOne({ _id: attemptId, orgId: ctx.orgId } as never);
  }

  /**
   * Apply a patch to a LIVE attempt only.
   *
   * The `state` guard in the filter is the durable half of the state machine's terminal rule: the machine refuses a
   * transition out of `granted`/`failed`/`abandoned`, and this makes a concurrent writer unable to sneak past it
   * between the read and the write. Without it, two callbacks arriving together could both read `granting` and both
   * record evidence — the second overwriting the first's assignment id.
   */
  /**
   * Forget this attempt's tokens, unconditionally.
   *
   * Deliberately NOT state-fenced like `patchLive`. Every other write here asks "is the attempt still where I
   * think it is?", because writing a decision into a record someone else has moved on is how work gets lost. This
   * one is the opposite case: it destroys a credential, and there is no state in which keeping one is the safer
   * answer. A fenced version would silently leave a refresh token behind exactly when the attempt had gone
   * somewhere unexpected — which is when you would most want it gone.
   *
   * Idempotent: clearing an attempt that holds nothing is a no-op, so every terminal path can call it without
   * first checking.
   */
  /**
   * ATOMICALLY claim this attempt's outstanding code request, or refuse.
   *
   * Reading the request, judging it, and then writing `consumedAt` is check-then-act, and the window between the
   * two is exactly long enough for a second callback to pass the same judgement — two callbacks then both spend
   * the code at Microsoft (reproduced by the reviewer, 2026-09-10). The claim is the filter: the state must be
   * the one we issued AND still unconsumed AND the attempt must not have finished. Whoever's write matches owns
   * the exchange; the loser is told the state was consumed, which is what actually happened to it.
   */
  async consumeCodeRequest(ctx: OrgContext, attemptId: string, state: string): Promise<ExpressAttemptDoc | null> {
    const res = await this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .findOneAndUpdate(
        {
          _id: attemptId, orgId: ctx.orgId,
          'codeRequest.state': state,
          'codeRequest.consumedAt': null,
          // A finished attempt is nobody's to advance — without this, a code could be redeemed into an abandoned
          // one and its tokens stored on a record the operator believes is closed.
          state: { $nin: [...EXPRESS_FROZEN_STATES] },
        } as never,
        { $set: { 'codeRequest.consumedAt': new Date(), updatedAt: new Date() } } as never,
        { returnDocument: 'after' },
      );
    return (res as unknown as ExpressAttemptDoc | null) ?? null;
  }

  /**
   * Store the tokens, REFUSING a finished attempt.
   *
   * The refusal is not belt-and-braces: the exchange takes a network round trip, and an attempt can be abandoned
   * while it is in flight. Writing then would leave a live credential on a record nothing will ever clean up,
   * because the transition that would have cleared it has already happened.
   */
  async storeAzureToken(ctx: OrgContext, attemptId: string, token: ExpressAttemptDoc['azureToken'], expectedGeneration?: number, refreshOwner?: string): Promise<boolean> {
    const res = await this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .updateOne(
        { _id: attemptId, orgId: ctx.orgId, state: { $nin: [...EXPRESS_FROZEN_STATES] },
          ...(expectedGeneration !== undefined ? { generation: expectedGeneration } : {}),
          ...(refreshOwner ? { 'refreshLease.owner': refreshOwner } : {}) } as never,
        { $set: { azureToken: token, updatedAt: new Date(), refreshLease: null } } as never,
      );
    return (res.matchedCount ?? 0) === 1;
  }

  async clearTokens(ctx: OrgContext, attemptId: string, expectedGeneration?: number, owner?: string): Promise<void> {
    await this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .updateOne(
        { _id: attemptId, orgId: ctx.orgId,
          ...(expectedGeneration === undefined ? {} : { generation: expectedGeneration }),
          ...(owner ? { 'refreshLease.owner': owner } : {}) } as never,
        { $set: { azureToken: null, updatedAt: new Date(), refreshLease: null }, $inc: { generation: 1 } } as never,
      );
  }

  /** Forget the tokens of EVERY attempt belonging to an account — the offboarding path. */
  async clearTokensForAccount(ctx: OrgContext, accountId: string): Promise<number> {
    const res = await this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .updateMany(
        { orgId: ctx.orgId, accountId, azureToken: { $ne: null } } as never,
        { $set: { azureToken: null, updatedAt: new Date(), refreshLease: null }, $inc: { generation: 1 } } as never,
      );
    return res.modifiedCount ?? 0;
  }

  async claimRefresh(ctx: OrgContext, attemptId: string, generation: number, owner: string): Promise<boolean> {
    const result = await this.coll(ctx).updateOne({ _id: attemptId, generation,
      state: { $nin: [...EXPRESS_FROZEN_STATES] },
      $or: [{ refreshLease: null }, { 'refreshLease.expiresAt': { $lte: new Date() } }],
    } as never, { $set: { refreshLease: { owner, expiresAt: new Date(Date.now() + 30_000) } } } as never);
    return result.matchedCount === 1;
  }

  async releaseRefresh(ctx: OrgContext, attemptId: string, owner: string): Promise<void> {
    await this.coll(ctx).updateOne({ _id: attemptId, 'refreshLease.owner': owner } as never,
      { $set: { refreshLease: null } } as never);
  }

  async patchLive(
    ctx: OrgContext,
    attemptId: string,
    expectedState: ExpressConnectState,
    patch: Partial<ExpressAttemptDoc>,
    /**
     * `transition` names the row of `EXPRESS_TRANSITIONS` this write performs (W3, 2026-10-04). Production writes
     * always pass it — a gate test checks — and a write its transition does not allow throws instead of landing.
     * It is optional only so test fixtures can still place an attempt directly in a state.
     */
    fence?: { generation?: number; codeState?: string; transition?: ExpressTransitionName },
  ): Promise<ExpressAttemptDoc | null> {
    /**
     * A TRANSITION INTO A TERMINAL STATE DESTROYS THE TOKENS, IN THE SAME WRITE.
     *
     * This is here rather than at the call sites on purpose. There are five places that move an attempt to
     * `granted`, `failed` or `abandoned`, and a `clearTokens()` line beside each of them is a control that works
     * until someone adds a sixth — which is the shape of defect I have already made once this session, fixing an
     * instance and leaving its sibling standing one line away. Every state transition goes through this method,
     * so putting it here makes forgetting it impossible rather than merely unlikely.
     *
     * One write, not two: a separate follow-up delete could be interrupted, and the thing left behind would be a
     * refresh token on a finished attempt.
     */
    const terminal = patch.state !== undefined && isTerminalExpressState(patch.state);
    // A frozen attempt is nobody's to write; that stays the quiet "it changed" answer it always was.
    if (EXPRESS_FROZEN_STATES.includes(expectedState)) return null;
    if (fence?.transition) {
      const refused = checkExpressTransition(fence.transition, expectedState, patch.state ?? expectedState);
      if (refused) throw new Error(`express attempt write refused by its transition: ${refused}`);
    }
    const res = await this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .findOneAndUpdate(
        { _id: attemptId, orgId: ctx.orgId, state: expectedState, 'operation.status': { $ne: 'running' },
          ...(fence?.generation === undefined ? {} : { generation: fence.generation }),
          ...(fence?.codeState ? { 'codeRequest.state': fence.codeState } : {}),
        } as never,
        { $set: { ...patch, ...(terminal ? { azureToken: null } : {}), updatedAt: new Date() } } as never,
        { returnDocument: 'after' },
      );
    return (res as unknown as ExpressAttemptDoc | null) ?? null;
  }

  /**
   * W4 — reserve a partial/unreconciled setup for exactly ONE resume. The fence (`resumedBy` unset, an eligible
   * state, no running write) is what refuses a second resume; the reservation is released if the new setup could
   * not be created, and completed — the old setup closed and its token dropped — once it exists.
   */
  async reserveResume(ctx: OrgContext, attemptId: string, nonce: string): Promise<ExpressAttemptDoc | null> {
    const now = new Date();
    return (await this.coll(ctx).findOneAndUpdate({ _id: attemptId, orgId: ctx.orgId,
      state: { $in: transitionSources('resumed-elsewhere') },
      $or: [{ resumedBy: null }, { resumedBy: { $regex: '^pending:' }, resumeLeaseUntil: { $lte: now } }],
      'operation.status': { $ne: GRANT_OPERATION_STATUS.running } } as never,
    { $set: { resumedBy: `pending:${nonce}`, resumeLeaseUntil: new Date(now.getTime() + RESUME_LEASE_MS), updatedAt: now } } as never,
    { returnDocument: 'after' })) as ExpressAttemptDoc | null;
  }

  async completeResume(ctx: OrgContext, attemptId: string, nonce: string, resumedBy: string): Promise<boolean> {
    const res = await this.coll(ctx).updateOne({ _id: attemptId, orgId: ctx.orgId, resumedBy: `pending:${nonce}`,
      state: { $in: transitionSources('resumed-elsewhere') } } as never,
    { $set: { resumedBy, resumeLeaseUntil: null, state: transitionTarget('resumed-elsewhere', 'abandoned'), azureToken: null, refreshLease: null,
      pendingExchange: null, updatedAt: new Date() }, $inc: { generation: 1 } } as never);
    return res.matchedCount === 1;
  }

  /**
   * GRANT-1 (build review round 5): the reservation holder found the target already connected. The stopped setup keeps
   * its state and records `superseded`; the reservation is cleared in the same write, so it can never be both.
   */
  async supersedeResume(ctx: OrgContext, attemptId: string, nonce: string): Promise<ExpressAttemptDoc | null> {
    return (await this.coll(ctx).findOneAndUpdate({ _id: attemptId, orgId: ctx.orgId, resumedBy: `pending:${nonce}`, accountId: null,
      state: { $in: transitionSources('superseded-on-resume') } } as never,
    { $set: { failureReason: 'superseded', resumedBy: null, resumeLeaseUntil: null, updatedAt: new Date() } } as never,
    { returnDocument: 'after' })) as ExpressAttemptDoc | null;
  }

  async releaseResume(ctx: OrgContext, attemptId: string, nonce: string): Promise<void> {
    await this.coll(ctx).updateOne({ _id: attemptId, orgId: ctx.orgId, resumedBy: `pending:${nonce}` } as never,
      { $set: { resumedBy: null, resumeLeaseUntil: null, updatedAt: new Date() } } as never);
  }

  /** The org's attempts, newest first — the operator's view of onboarding in flight. */
  async listForOrg(ctx: OrgContext, limit = 20): Promise<ExpressAttemptDoc[]> {
    const capped = Math.max(1, Math.min(100, Math.floor(limit) || 20));
    return this.orgStore.for(ctx.orgId).collection<ExpressAttemptDoc>(this.collectionName)
      .find({ orgId: ctx.orgId } as never)
      .sort({ startedAt: -1 })
      .limit(capped)
      .toArray();
  }
}
