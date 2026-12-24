import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ExpressConnectService, isResumable } from './express-connect.service';
import { EXPRESS_TRANSITIONS, checkExpressTransition, type ExpressTransitionName } from './express-connect.machine';
import type { ExpressAttemptDoc } from './express-attempt.repo';
import type { OrgContext } from '../org.service';
import type { ExpressConnectState } from '../../../../contracts/src/m7-express-connect';

/**
 * W4 of MS-CONNECT-REMEDIATION (PLAN.md, 2026-10-04): a setup that stopped as `partial` or `recovery-required`
 * can be FINISHED at any age, instead of every interruption meaning "start over with every Microsoft trip again".
 */
const ctx = { orgId: 'oeng', userId: 'user1' } as OrgContext;
const actor = { userId: 'user1', session: 'session1', kind: 'app' as const };
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SCOPE = '/subscriptions/0a0a0a01-1111-4111-8111-0a0a0a0a0a01/resourceGroups/non-prod';

function oldSetup(over: Partial<ExpressAttemptDoc> = {}): ExpressAttemptDoc {
  return {
    _id: 'old', orgId: 'oeng', schemaVersion: 2, generation: 3, state: 'partial', failureReason: 'assignment-refused',
    expiresAt: new Date(Date.now() - 5 * 3_600_000), azureToken: null, accountId: null, pendingAccount: { name: 'acme' },
    consentedTenantId: TENANT, scope: SCOPE, selectedSubscriptionId: '0a0a0a01-1111-4111-8111-0a0a0a0a0a01',
    operation: { owner: 'o', leaseUntil: new Date(0), status: 'partial', cancellationRequested: false, journal: [{
      key: 'k', scope: SCOPE, roleDefinitionId: '/rd', assignmentId: 'a', principalId: 'p', stage: 'verified', ownership: 'created', at: '2026-10-04T07:00:00Z' }] },
    handoffId: null, evidence: null, pendingExchange: null, consent: null, signin: null, codeRequest: null,
    startedAt: new Date(Date.now() - 6 * 3_600_000), updatedAt: new Date(), ...over,
  } as ExpressAttemptDoc;
}

function harness(start: ExpressAttemptDoc, over: { failCreate?: boolean; failComplete?: boolean; failAudit?: boolean; savedAccount?: string; failSavedRead?: boolean; commitThenThrow?: boolean; failParentRead?: boolean } = {}) {
  const docs = new Map<string, ExpressAttemptDoc>([[start._id, { ...start }]]);
  let next = 0;
  let parentReadFails = false;
  const attempts = {
    get: jest.fn(async (c: OrgContext, id: string) => {
      if (parentReadFails && id === start._id) throw new Error('attempt store unavailable');
      return c.orgId === 'oeng' && docs.has(id) ? { ...docs.get(id)! } : null;
    }),
    create: jest.fn(async (_c: OrgContext, target: Record<string, unknown>) => {
      if (over.failCreate) throw new Error('storage unavailable');
      const doc = { ...oldSetup(), _id: `new${++next}`, state: 'not-started', generation: 1, operation: null, scope: null,
        consentedTenantId: null, accountId: null, pendingAccount: null, failureReason: null, resumedBy: null,
        expiresAt: new Date(Date.now() + 3_600_000), startedAt: new Date(), ...target } as ExpressAttemptDoc;
      docs.set(doc._id, doc); return { ...doc };
    }),
    // The double enforces the same named-transition rule as the repository, so a write the table refuses fails here.
    patchLive: jest.fn(async (_c: OrgContext, id: string, expected: ExpressConnectState, patch: Partial<ExpressAttemptDoc>, fence?: { transition?: ExpressTransitionName }) => {
      const doc = docs.get(id);
      if (!doc || doc.state !== expected) return null;
      if (fence?.transition) {
        const refused = checkExpressTransition(fence.transition, expected, (patch.state ?? expected) as ExpressConnectState);
        if (refused) throw new Error(refused);
      }
      Object.assign(doc, patch); return { ...doc };
    }),
    // Mirrors the repository fence, including the lapsed-lease takeover (review F4).
    reserveResume: jest.fn(async (_c: OrgContext, id: string, nonce: string) => {
      const doc = docs.get(id);
      const lapsed = doc?.resumedBy?.startsWith('pending:') && (doc.resumeLeaseUntil?.getTime() ?? 0) <= Date.now();
      if (!doc || !['partial', 'recovery-required'].includes(doc.state) || (doc.resumedBy && !lapsed) || doc.operation?.status === 'running') return null;
      doc.resumedBy = `pending:${nonce}`; doc.resumeLeaseUntil = new Date(Date.now() + 120_000); return { ...doc };
    }),
    completeResume: jest.fn(async (_c: OrgContext, id: string, nonce: string, by: string) => {
      if (over.failComplete) return false;
      const doc = docs.get(id);
      if (!doc || doc.resumedBy !== `pending:${nonce}`) return false;
      Object.assign(doc, { resumedBy: by, state: 'abandoned', azureToken: null });
      // R6A2-B1: the write COMMITTED, then its answer was lost on the way back.
      if (over.commitThenThrow) { if (over.failParentRead) parentReadFails = true; throw new Error('connection reset after commit'); }
      return true;
    }),
    releaseResume: jest.fn(async (_c: OrgContext, id: string, nonce: string) => {
      const doc = docs.get(id); if (doc?.resumedBy === `pending:${nonce}`) doc.resumedBy = null;
    }),
    // Mirrors the repository fence of the GRANT-1 round-5 write: the reservation holder, a new connection, an eligible state.
    supersedeResume: jest.fn(async (_c: OrgContext, id: string, nonce: string) => {
      const doc = docs.get(id);
      if (!doc || doc.resumedBy !== `pending:${nonce}` || doc.accountId || !['partial', 'recovery-required'].includes(doc.state)) return null;
      Object.assign(doc, { failureReason: 'superseded', resumedBy: null, resumeLeaseUntil: null }); return { ...doc };
    }),
  };
  const accounts = { get: jest.fn(async () => null), findExpressForScope: jest.fn(async () => {
    if (over.failSavedRead) throw new Error('accounts store unavailable');
    return over.savedAccount ?? null;
  }) };
  const crypto = { ready: true, encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v };
  const oauthStates = { issue: jest.fn(async () => undefined) };
  const audit = { append: jest.fn(async () => { if (over.failAudit) throw new Error('audit store unavailable'); }) };
  const arm = { grantReadiness: () => 'ready' as const, discover: jest.fn(), grant: jest.fn() };
  const svc = new ExpressConnectService(
    attempts as never, {} as never, accounts as never, oauthStates as never, {} as never, {} as never,
    arm as never, undefined as never, crypto as never, undefined, undefined, undefined, audit as never,
  );
  return { svc, docs, attempts, audit, arm, accounts };
}

beforeAll(() => {
  Object.assign(process.env, {
    EXPRESS_CLIENT_ID: '11111111-2222-3333-4444-555555555555', EXPRESS_APP_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
    EXPRESS_CLIENT_SECRET: 'secret', EXPRESS_CODE_REDIRECT_URI: 'https://app.example/code', EXPRESS_CONSENT_REDIRECT_URI: 'https://app.example/consent',
  });
});

describe('Finish setup: a stopped setup continues instead of starting over', () => {
  it('opens ONE linked setup for a partial grant hours after its window closed, needing a single Microsoft sign-in', async () => {
    const h = harness(oldSetup());
    const view = await h.svc.resumeSetup(ctx, 'old', actor);
    const url = new URL(view.authorizationUrl!);
    expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('scope')).toContain('https://management.azure.com/user_impersonation');
    const created = h.docs.get(view.attemptId)!;
    expect(created).toMatchObject({ resumeOf: 'old', suggestedScope: SCOPE, state: 'awaiting-admin-consent', pendingAccount: { name: 'acme' } });
    expect(h.docs.get('old')).toMatchObject({ state: 'abandoned', resumedBy: view.attemptId, azureToken: null });
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'cloud.connection.started' }));
    expect(h.arm.grant).not.toHaveBeenCalled(); // nothing is written to Azure before the new setup's own preview
  });

  it('finishes a recovery-required setup the same way', async () => {
    const h = harness(oldSetup({ state: 'recovery-required', failureReason: null }));
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).resolves.toMatchObject({ state: 'awaiting-admin-consent', resumeOf: 'old' });
  });

  it('refuses a second resume and creates nothing more', async () => {
    const h = harness(oldSetup());
    await h.svc.resumeSetup(ctx, 'old', actor);
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.attempts.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['granted', {}], ['failed', {}], ['granting', {}], ['awaiting-admin-consent', {}],
    ['partial', { operation: { owner: 'o', leaseUntil: new Date(Date.now() + 60_000), status: 'running', cancellationRequested: false, journal: [] } }],
    ['partial', { scope: null }], ['partial', { consentedTenantId: null }],
  ] as Array<[ExpressConnectState, Partial<ExpressAttemptDoc>]>)('refuses %s %o with no side effect', async (state, over) => {
    const h = harness(oldSetup({ state, ...over }));
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.attempts.create).not.toHaveBeenCalled();
    expect(h.attempts.reserveResume).not.toHaveBeenCalled();
  });

  it('does not find another organization\'s setup', async () => {
    const h = harness(oldSetup());
    await expect(h.svc.resumeSetup({ ...ctx, orgId: 'other' } as OrgContext, 'old', actor)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.attempts.create).not.toHaveBeenCalled();
  });

  it('refuses without an application session', async () => {
    const h = harness(oldSetup());
    await expect(h.svc.resumeSetup(ctx, 'old', undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(h.svc.resumeSetup(ctx, 'old', { ...actor, kind: 'guest' })).rejects.toBeInstanceOf(BadRequestException);
    expect(h.attempts.reserveResume).not.toHaveBeenCalled();
  });

  it('loses a race cleanly: a concurrent resume that reserved first wins', async () => {
    const h = harness(oldSetup());
    h.attempts.reserveResume.mockResolvedValueOnce(null);
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toBeInstanceOf(ConflictException);
    expect(h.attempts.create).not.toHaveBeenCalled();
  });

  it('releases the reservation when the new setup cannot be created, so the button still works later', async () => {
    const h = harness(oldSetup(), { failCreate: true });
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toThrow(/storage unavailable/);
    expect(h.docs.get('old')).toMatchObject({ state: 'partial', resumedBy: null });
  });
});

describe('GRANT-1 round 5: "Finish setup" on a target that is already connected ends there, never in a loop', () => {
  it('a taken-over NEW connection whose target is now connected becomes "superseded" in place: no new setup, no sign-in', async () => {
    const h = harness(oldSetup({ state: 'recovery-required', failureReason: 'taken-over' }), { savedAccount: 'acc-saved' });
    const view = await h.svc.resumeSetup(ctx, 'old', actor);
    expect(view).toMatchObject({ attemptId: 'old', state: 'recovery-required', failureReason: 'superseded', resumable: false, retryable: false });
    expect(view.authorizationUrl ?? null).toBeNull();
    expect(h.attempts.create).not.toHaveBeenCalled();
    expect(h.docs.get('old')).toMatchObject({ resumedBy: null, failureReason: 'superseded' });
    // the read uses the preflight's own rule, for this attempt's exact target
    expect(h.accounts.findExpressForScope).toHaveBeenCalledWith(ctx, expect.objectContaining({ tenantId: TENANT,
      subscriptionId: '0a0a0a01-1111-4111-8111-0a0a0a0a0a01', resourceGroup: 'non-prod' }));
  });

  it('applies to ANY stopped new connection, not only a taken-over one (a timed-out setup another one completed)', async () => {
    const h = harness(oldSetup({ failureReason: 'timed-out' }), { savedAccount: 'acc-saved' });
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).resolves.toMatchObject({ failureReason: 'superseded', resumable: false });
    expect(h.attempts.create).not.toHaveBeenCalled();
  });

  it('a target with nothing saved resumes normally (the taker may have failed)', async () => {
    const h = harness(oldSetup({ state: 'recovery-required', failureReason: 'taken-over' }));
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).resolves.toMatchObject({ state: 'awaiting-admin-consent', resumeOf: 'old' });
  });

  it('a re-authorization is not checked this way: its account exists whether or not the taker finished', async () => {
    const h = harness(oldSetup({ state: 'recovery-required', failureReason: 'taken-over', accountId: 'acc1' }), { savedAccount: 'acc1' });
    // (its own identity fence, requireBoundAccount, is what refuses it — tested with the binding elsewhere)
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toBeInstanceOf(ConflictException);
    expect(h.accounts.findExpressForScope).not.toHaveBeenCalled();
  });

  it('a superseded setup is never offered a retry, even with a live token (nothing is left to grant)', async () => {
    const live = { accessEnc: 'enc', refreshEnc: 'enc', expiresAt: new Date(Date.now() + 60_000), scope: 'https://management.azure.com/user_impersonation' };
    const h = harness(oldSetup({ state: 'recovery-required', expiresAt: new Date(Date.now() + 3_600_000), azureToken: live } as Partial<ExpressAttemptDoc>));
    expect((await h.svc.get(ctx, 'old')).retryable).toBe(true); // the same setup, still to be finished
    h.docs.get('old')!.failureReason = 'superseded';
    expect((await h.svc.get(ctx, 'old')).retryable).toBe(false);
  });

  it('an unreadable account store releases the reservation and opens nothing — the button still works later', async () => {
    const h = harness(oldSetup({ failureReason: 'taken-over' }), { failSavedRead: true });
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toThrow(/accounts store unavailable/);
    expect(h.attempts.create).not.toHaveBeenCalled();
    expect(h.docs.get('old')).toMatchObject({ state: 'partial', resumedBy: null, failureReason: 'taken-over' });
  });
});

describe('build review R6A2-B1 — a hand-over that committed with its answer lost strands neither setup', () => {
  it('the old setup already points at the new one: the new setup is KEPT and returned, nothing is undone', async () => {
    const h = harness(oldSetup(), { commitThenThrow: true });
    const view = await h.svc.resumeSetup(ctx, 'old', actor);
    expect(view).toMatchObject({ resumeOf: 'old', state: 'awaiting-admin-consent' });
    expect(h.docs.get('old')).toMatchObject({ state: 'abandoned', resumedBy: view.attemptId });
    expect(h.docs.get(view.attemptId)!.state).toBe('awaiting-admin-consent'); // not cancelled
    expect(h.attempts.releaseResume).not.toHaveBeenCalled();
  });

  it('the outcome cannot be read back: nothing is undone (no reservation release, no cancellation) and the error surfaces', async () => {
    const h = harness(oldSetup(), { commitThenThrow: true, failParentRead: true });
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toThrow('connection reset after commit');
    const created = [...h.docs.values()].find((d) => d._id !== 'old')!;
    expect(created.state).not.toBe('abandoned');
    expect(h.attempts.releaseResume).not.toHaveBeenCalled();
  });
});

describe('build review R6A1-B1 — "Finish setup" carries the stopped setup\'s provider readings', () => {
  it('a recorded Retry-After travels to the new setup (folded from the old journal), so it is honoured there', async () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const sub = '0a0a0a01-1111-4111-8111-0a0a0a0a0a01';
    const h = harness(oldSetup({ operation: { ...oldSetup().operation!, providerJournal: [{ kind: 'provider-registration', namespace: 'Microsoft.Compute',
      subscriptionId: sub, observedState: 'NotRegistered', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator', dispatch: 'sent',
      outcome: 'throttled', at: '2026-10-08T10:00:00Z', retryNotBefore: later }] } }));
    const view = await h.svc.resumeSetup(ctx, 'old', actor);
    expect(h.docs.get(view.attemptId)!.priorProviders).toEqual([expect.objectContaining({ namespace: 'Microsoft.Compute', outcome: 'throttled', retryNotBefore: later })]);
  });

  it('a stopped setup with no provider steps carries nothing (no empty field written)', async () => {
    const h = harness(oldSetup());
    const view = await h.svc.resumeSetup(ctx, 'old', actor);
    expect(h.docs.get(view.attemptId)!.priorProviders).toBeUndefined();
  });
});

describe('a failed resume never strands either setup (review F7)', () => {
  it.each([['the old setup changed', { failComplete: true }], ['the audit write failed', { failAudit: true }]] as const)(
    'when %s: the old setup stays resumable and the new one is cancelled', async (_why, over) => {
      const h = harness(oldSetup(), over);
      await expect(h.svc.resumeSetup(ctx, 'old', actor)).rejects.toThrow();
      expect(h.docs.get('old')).toMatchObject({ state: 'partial', resumedBy: null });
      const created = [...h.docs.values()].filter(d => d._id !== 'old');
      expect(created).toHaveLength(1);
      expect(created[0].state).toBe('abandoned');
      expect((await h.svc.get(ctx, 'old')).resumable).toBe(true);
    });
});

describe('the view and the server agree on when "Finish setup" exists', () => {
  it('a reservation left by a crash lapses instead of hiding the button forever (review F4)', async () => {
    const stuck = oldSetup({ resumedBy: 'pending:crashed', resumeLeaseUntil: new Date(Date.now() - 1) });
    expect(isResumable(stuck)).toBe(true);
    expect(isResumable({ ...stuck, resumeLeaseUntil: new Date(Date.now() + 60_000) })).toBe(false);
    const h = harness(stuck);
    await expect(h.svc.resumeSetup(ctx, 'old', actor)).resolves.toMatchObject({ resumeOf: 'old' });
  });

  it('offers it for a stopped setup whose window and token are gone, and stops offering it once used', async () => {
    const h = harness(oldSetup());
    expect((await h.svc.get(ctx, 'old')).resumable).toBe(true);
    await h.svc.resumeSetup(ctx, 'old', actor);
    const closed = await h.svc.get(ctx, 'old');
    expect(closed).toMatchObject({ resumable: false, state: 'abandoned' });
    expect(closed.resumedBy).toMatch(/^new/);
  });

  it('never reports a half-written hand-over as finished, and holds the button while it is live', async () => {
    const live = oldSetup({ resumedBy: 'pending:abc', resumeLeaseUntil: new Date(Date.now() + 60_000) });
    expect(isResumable(live)).toBe(false);
    const h = harness(live);
    expect(await h.svc.get(ctx, 'old')).toMatchObject({ resumable: false, resumedBy: null });
  });
});

describe('no dead end after the window closes', () => {
  it('gives EVERY live state an exit that needs neither the window nor a token (plan W4(e))', () => {
    const rules = Object.values(EXPRESS_TRANSITIONS) as Array<{ from: readonly string[]; to: readonly string[]; keepsState?: true; needs?: readonly string[] }>;
    for (const state of ['not-started', 'awaiting-admin-consent', 'awaiting-subscription-admin', 'granting', 'partial', 'cancellation-requested', 'recovery-required']) {
      const exits = rules.filter(rule => !rule.keepsState && rule.from.includes(state) && !rule.needs?.length && rule.to.some(t => t !== state));
      expect({ state, exits: exits.length > 0 }).toEqual({ state, exits: true });
    }
  });

  it('gives partial and recovery-required an owner exit that is neither "stop" nor dependent on the window or token', () => {
    for (const state of ['partial', 'recovery-required'] as const) {
      const exits = (Object.entries(EXPRESS_TRANSITIONS) as Array<[ExpressTransitionName, { from: readonly string[]; to: readonly string[]; keepsState?: true; needs?: readonly string[]; by: string }]>)
        .filter(([name, rule]) => name !== 'cancel-requested' && rule.by === 'owner' && !rule.keepsState && rule.from.includes(state)
          && !rule.needs?.length && rule.to.some(t => t !== state));
      expect({ state, exits: exits.map(([name]) => name) }).toEqual({ state, exits: ['resumed-elsewhere'] });
    }
  });
});
