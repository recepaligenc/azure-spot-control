import { BadRequestException } from '@nestjs/common';
import { ExpressConnectService, expressActorBinding } from './express-connect.service';
import { checkExpressTransition, type ExpressTransitionName } from './express-connect.machine';
import { stateDigest } from './express-oauth-state.repo';
import type { OrgContext } from '../org.service';
import type { ExpressConnectState } from '../../../../contracts/src/m7-express-connect';

/**
 * W2 of MS-CONNECT-REMEDIATION (PLAN.md, 2026-10-04): a lost Microsoft link re-issues the SAME setup's request
 * (owner) and a refused administrator return gets a fresh request (second administrator) — neither becomes a new
 * setup nor a dead end. Security negatives: another session, an expired setup and a wrong state write nothing.
 */
const ctx = { orgId: 'oeng', userId: 'user1' } as OrgContext;
const owner = { userId: 'user1', session: 'session1', kind: 'app' as const };
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function harness(over: Record<string, unknown> = {}, actorOf: { kind: 'app' | 'guest'; userId: string; session: string } = owner) {
  const stored: Record<string, unknown> = {
    _id: 'att', orgId: 'oeng', schemaVersion: 2, generation: 4, state: 'awaiting-admin-consent', expiresAt: new Date(Date.now() + 30 * 60_000),
    actor: { ...actorOf, session: expressActorBinding(ctx, actorOf) }, initiatingUserId: 'user1', pendingExchange: 'authorization-code',
    codeRequest: { state: stateDigest('lost'), verifier: 'enc:v', nonce: 'n', expectedTenantId: TENANT, purpose: 'arm', generation: 4, issuedAtMs: Date.now() - 60_000, consumedAt: null },
    consent: null, consentedTenantId: null, accountId: null, pendingAccount: { name: 'acme' }, operation: null, handoffId: null,
    azureToken: null, scope: null, evidence: null, failureReason: null, startedAt: new Date(), updatedAt: new Date(), ...over,
  };
  const writes: Array<Record<string, unknown>> = [];
  const attempts = {
    get: jest.fn(async () => ({ ...stored })),
    patchLive: jest.fn(async (_c: unknown, _id: string, expected: ExpressConnectState, patch: Record<string, unknown>, fence?: { generation?: number; transition?: ExpressTransitionName }) => {
      if (stored.state !== expected || (fence?.generation !== undefined && fence.generation !== stored.generation)) return null;
      if (fence?.transition) { const r = checkExpressTransition(fence.transition, expected, (patch.state ?? expected) as ExpressConnectState); if (r) throw new Error(r); }
      writes.push(patch); Object.assign(stored, patch); return { ...stored };
    }),
  };
  const oauthStates = { issue: jest.fn(async () => undefined) };
  const crypto = { ready: true, encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v };
  const orgs = { resolveContext: jest.fn(async () => ({ role: 'org-admin', ipAllowlist: [] })) };
  const svc = new ExpressConnectService(
    attempts as never, {} as never, {} as never, oauthStates as never, {} as never, {} as never,
    undefined as never, undefined as never, crypto as never, undefined, undefined, undefined, undefined, orgs as never,
  );
  return { svc, stored, writes, oauthStates };
}

beforeAll(() => {
  Object.assign(process.env, {
    EXPRESS_CLIENT_ID: '11111111-2222-3333-4444-555555555555', EXPRESS_APP_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
    EXPRESS_CLIENT_SECRET: 'secret', EXPRESS_CODE_REDIRECT_URI: 'https://app.example/code', EXPRESS_CONSENT_REDIRECT_URI: 'https://app.example/consent',
    EXPRESS_HANDOFF_CODE_REDIRECT_URI: 'https://app.example/handoff',
  });
});

describe('owner: a lost Microsoft link continues the same setup', () => {
  it('re-issues a fresh sign-in for the same setup and directory, retiring the lost one', async () => {
    const h = harness();
    const view = await h.svc.reissueAuthorization(ctx, 'att', owner);
    expect(view.attemptId).toBe('att');
    const url = new URL(view.authorizationUrl!);
    expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    const request = h.stored.codeRequest as { state: string };
    expect(request.state).toBe(stateDigest(url.searchParams.get('state')!));
    expect(request.state).not.toBe(stateDigest('lost'));
  });

  it('re-issues only the approval when the sign-in already succeeded', async () => {
    const h = harness({ pendingExchange: 'admin-consent', consentedTenantId: TENANT, codeRequest: null,
      azureToken: { accessEnc: 'enc:a', refreshEnc: null, expiresAt: new Date(Date.now() + 3_600_000), scope: 'arm' },
      consent: { state: stateDigest('old-consent'), expectedTenantId: TENANT, issuedAtMs: Date.now() - 60_000, consumedAt: null } });
    const view = await h.svc.reissueAuthorization(ctx, 'att', owner) as { consentUrl?: string; authorizationUrl?: string };
    expect(view.authorizationUrl).toBeUndefined();
    const url = new URL(view.consentUrl!);
    expect(url.pathname).toContain(`/${TENANT}/v2.0/adminconsent`);
    expect((h.stored.consent as { state: string }).state).toBe(stateDigest(url.searchParams.get('state')!));
    expect(h.oauthStates.issue).toHaveBeenCalledWith(expect.objectContaining({ kind: 'consent', attemptId: 'att' }));
  });

  it('re-issues the sign-in, not the approval, when the setup no longer holds Azure access (review F6)', async () => {
    const h = harness({ pendingExchange: 'admin-consent', consentedTenantId: TENANT, codeRequest: null, azureToken: null,
      consent: { state: stateDigest('old-consent'), expectedTenantId: TENANT, issuedAtMs: Date.now() - 60_000, consumedAt: null } });
    const view = await h.svc.reissueAuthorization(ctx, 'att', owner) as { consentUrl?: string; authorizationUrl?: string };
    expect(view.consentUrl).toBeUndefined();
    expect(new URL(view.authorizationUrl!).pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    // The old approval request is retired, so it cannot move a token-less setup to granting (review N4).
    expect(h.stored.consent).toBeNull();
  });

  it.each([
    ['another browser session', {}, { ...owner, session: 'session2' }],
    ['another user', {}, { ...owner, userId: 'user2' }],
    ['an expired setup', { expiresAt: new Date(Date.now() - 1) }, owner],
    ['a setup that is not waiting for Microsoft', { state: 'granting' }, owner],
  ] as Array<[string, Record<string, unknown>, typeof owner]>)('refuses %s and writes nothing', async (_why, over, caller) => {
    const h = harness(over);
    await expect(h.svc.reissueAuthorization(ctx, 'att', caller)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.writes).toEqual([]);
    expect(h.oauthStates.issue).not.toHaveBeenCalled();
  });
});

describe('second administrator: a refused Microsoft return gets a fresh request', () => {
  const guest = { kind: 'guest' as const, userId: 'express-guest', session: 'guest-raw' };
  const waiting = { state: 'awaiting-subscription-admin', consentedTenantId: TENANT, handoffId: 'hf1', codeRequest: null };

  it('issues a new sign-in for the same guest session and directory', async () => {
    const h = harness(waiting, guest);
    const view = await h.svc.reissueGuestAuthorization(ctx, 'att', 'guest-raw');
    const url = new URL(view.authorizationUrl!);
    expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example/handoff');
  });

  it('refuses another guest session and a setup that moved on, writing nothing', async () => {
    const other = harness(waiting, guest);
    await expect(other.svc.reissueGuestAuthorization(ctx, 'att', 'someone-else')).rejects.toBeInstanceOf(BadRequestException);
    const moved = harness({ ...waiting, state: 'granting' }, guest);
    await expect(moved.svc.reissueGuestAuthorization(ctx, 'att', 'guest-raw')).rejects.toBeInstanceOf(BadRequestException);
    expect([...other.writes, ...moved.writes]).toEqual([]);
  });
});
