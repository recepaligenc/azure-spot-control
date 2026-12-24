import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { CONNECT_LIMITS, CONNECT_LIMIT_PARENTS, connectLimitViolations } from './connect-time-limits';
import { CODE_STATE_TTL_MS } from './express-code-exchange';
import { CONSENT_STATE_TTL_MS } from './express-consent';
import { OAUTH_STATE_TTL_MS } from './express-oauth-state.repo';
import { HANDOFF_TTL_MS } from './express-handoff';
import { SIGNIN_STATE_TTL_MS } from './express-signin';
import { ExpressConnectService, expressActorBinding } from './express-connect.service';
import type { OrgContext } from '../org.service';

/**
 * W1 of MS-CONNECT-REMEDIATION (PLAN.md, 2026-10-04): the connect flow's time limits agree, and an administrator
 * link can never outlive the setup it opens.
 */
describe('connect time limits agree with each other', () => {
  it('has no child limit longer than its parent', () => {
    expect(connectLimitViolations()).toEqual([]);
  });

  it('reports the 2026-10-04 defect shape: a link that expires before the window it should open', () => {
    // Counterexample, not the shipped values: the check must fail when a child outlives its parent.
    expect(connectLimitViolations({ ...CONNECT_LIMITS, handoffLinkMs: 30 * 60_000 }))
      .toEqual([expect.stringContaining('expressSetupWindowMs')]);
    expect(connectLimitViolations({ ...CONNECT_LIMITS, oauthStateRowMs: Number.NaN })).not.toEqual([]);
  });

  it('names every limit in at least one relation', () => {
    const named = new Set(CONNECT_LIMIT_PARENTS.flatMap(([child, parent]) => [child, parent]));
    expect([...named].sort()).toEqual(Object.keys(CONNECT_LIMITS).sort());
  });

  it('is the single source every consumer reads', () => {
    expect(CODE_STATE_TTL_MS).toBe(CONNECT_LIMITS.expressCodeLegMs);
    expect(CONSENT_STATE_TTL_MS).toBe(CONNECT_LIMITS.expressConsentLegMs);
    expect(OAUTH_STATE_TTL_MS).toBe(CONNECT_LIMITS.oauthStateRowMs);
    expect(HANDOFF_TTL_MS).toBe(CONNECT_LIMITS.handoffLinkMs);
    expect(SIGNIN_STATE_TTL_MS).toBe(CONNECT_LIMITS.expressLegacySigninLegMs);
    // Consumers whose limit is not exported: no hand-written duration may remain beside the shared one.
    for (const [file, name] of [
      ['express-attempt.repo.ts', 'expressSetupWindowMs'],
      ['express-handoff.repo.ts', 'guestSessionMs'],
      ['express-handoff.controller.ts', 'guestSessionMs'],
      ['azure-interactive-connect.service.ts', 'interactivePendingMs'],
      ['azure-interactive-connect.service.ts', 'interactiveRetentionMs'],
    ] as const) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      expect(source).toContain(`CONNECT_LIMITS.${name}`);
      expect(source).not.toMatch(/60 \* 60 \* 1000|20\s*\*\s*60_000|600_000|8 \* 3600_000/);
    }
  });
});

const ctx = { orgId: 'oeng', userId: 'user1' } as OrgContext;
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ATTEMPT = 'att-handoff';

function harness(over: { expiresAt: Date; state?: string }) {
  const app = { userId: 'user1', session: 'session1', kind: 'app' as const };
  const stored: Record<string, unknown> = {
    _id: ATTEMPT, orgId: 'oeng', schemaVersion: 2, generation: 1, state: over.state ?? 'granting',
    expiresAt: over.expiresAt, actor: { ...app, session: expressActorBinding(ctx, app) }, initiatingUserId: 'user1',
    consentedTenantId: TENANT, handoffId: over.state === 'awaiting-subscription-admin' ? 'hf1' : null, operation: null,
    accountId: null, pendingAccount: { name: 'acme' }, azureToken: null, codeRequest: null, scope: null,
    startedAt: new Date(Date.now() - 3 * 3_600_000), updatedAt: new Date(), evidence: null, failureReason: null, pendingExchange: null,
  };
  const patches: Array<Record<string, unknown>> = [];
  const attempts = {
    get: jest.fn(async () => ({ ...stored })),
    clearTokens: jest.fn(async () => undefined),
    patchLive: jest.fn(async (_c: unknown, _id: string, expected: string, patch: Record<string, unknown>) => {
      if (stored.state !== expected) return null;
      patches.push(patch); Object.assign(stored, patch); return { ...stored };
    }),
  };
  const linkExpiry = new Date(Date.now() + CONNECT_LIMITS.handoffLinkMs).toISOString();
  const handoffs = {
    issue: jest.fn(async () => ({ rawToken: 'raw-link-token', expiresAt: linkExpiry })),
    revokeGuestSessions: jest.fn(async () => undefined),
    consume: jest.fn(async () => ({ ok: true })),
    createGuestSession: jest.fn(async () => 'guest-session'),
  };
  const orgs = { resolveContext: jest.fn(async () => ({ role: 'org-admin', ipAllowlist: [] })) };
  const crypto = { ready: true, encrypt: jest.fn((v: string) => `enc:${v}`), decrypt: jest.fn((v: string) => v) };
  const oauthStates = { issue: jest.fn(async () => undefined) };
  const svc = new ExpressConnectService(
    attempts as never, handoffs as never, {} as never, oauthStates as never, {} as never, {} as never,
    undefined as never, undefined as never, crypto as never, undefined, undefined, undefined, undefined, orgs as never,
  );
  return { svc, stored, patches, handoffs, attempts, linkExpiry };
}

describe('an administrator link and the setup it opens share one clock (H2)', () => {
  beforeAll(() => {
    Object.assign(process.env, {
      EXPRESS_CLIENT_ID: '11111111-2222-3333-4444-555555555555', EXPRESS_APP_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
      EXPRESS_CLIENT_SECRET: 'secret', EXPRESS_CODE_REDIRECT_URI: 'https://app.example/code',
      EXPRESS_CONSENT_REDIRECT_URI: 'https://app.example/consent', EXPRESS_HANDOFF_CODE_REDIRECT_URI: 'https://app.example/handoff',
    });
  });

  it('holds the setup open until the link expires, without holding any token', async () => {
    const h = harness({ expiresAt: new Date(Date.now() + 5 * 60_000) });
    await h.svc.handoff(ctx, ATTEMPT);
    expect(h.attempts.clearTokens).toHaveBeenCalled();
    const write = h.patches.find(p => p.state === 'awaiting-subscription-admin');
    expect(write?.expiresAt).toEqual(new Date(h.linkExpiry));
  });

  it('refuses a link for an expired setup BEFORE spending the one-time link or sending anyone to Microsoft', async () => {
    const h = harness({ expiresAt: new Date(Date.now() - 60_000), state: 'awaiting-subscription-admin' });
    await expect(h.svc.redeemHandoff(ctx, ATTEMPT, 'raw-link-token')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.handoffs.consume).not.toHaveBeenCalled();
    expect(h.handoffs.createGuestSession).not.toHaveBeenCalled();
    expect(h.patches).toEqual([]);
  });

  it('gives the second administrator a fresh working window in the same write that issues their sign-in', async () => {
    const opened = new Date(Date.now() + 20 * 3_600_000);
    const h = harness({ expiresAt: opened, state: 'awaiting-subscription-admin' });
    const before = Date.now();
    const { attempt } = await h.svc.redeemHandoff(ctx, ATTEMPT, 'raw-link-token');
    expect(attempt.authorizationUrl).toMatch(/^https:\/\/login\.microsoftonline\.com\//);
    const write = h.patches.find(p => p.codeRequest);
    const until = (write?.expiresAt as Date).getTime();
    expect(until).toBeGreaterThanOrEqual(before + CONNECT_LIMITS.expressSetupWindowMs);
    expect(until).toBeLessThanOrEqual(Date.now() + CONNECT_LIMITS.expressSetupWindowMs);
  });
});
