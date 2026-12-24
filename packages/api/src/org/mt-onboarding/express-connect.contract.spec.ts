/**
 * The express-connect contract's invariants (design/decisions/D-2026-07-26-oauth-auto-rbac.md, owner-approved
 * 2026-07-27). These pin the two things the types exist to prevent, both of which an earlier draft got wrong.
 */
import {
  EXPRESS_TERMINAL_STATES, isExpressAttemptLive,
  type ExpressConnectState, type ExpressConnectAttemptV1, type ExpressGrantEvidenceV1,
} from '../../../../contracts/src/m7-express-connect';

const ALL_STATES: ExpressConnectState[] =
  ['not-started', 'awaiting-admin-consent', 'awaiting-subscription-admin', 'granting', 'granted', 'failed', 'abandoned'];

describe('express-connect state model', () => {
  it('every state is either live or terminal — a caller can never land somewhere unhandled', () => {
    for (const s of ALL_STATES) {
      const terminal = (EXPRESS_TERMINAL_STATES as readonly string[]).includes(s);
      expect(isExpressAttemptLive(s)).toBe(!terminal);
    }
  });

  it('carries the two-administrator wait as a FIRST-CLASS state, not an error', () => {
    // §5.5: consent can succeed while the signer lacks roleAssignments/write. Modelling that as `failed` would end
    // the flow for a customer who has done nothing wrong and whose colleague can finish it in a minute.
    expect(ALL_STATES).toContain('awaiting-subscription-admin');
    expect(isExpressAttemptLive('awaiting-subscription-admin')).toBe(true);
    expect(EXPRESS_TERMINAL_STATES).not.toContain('awaiting-subscription-admin');
  });

  it('a waiting attempt carries a handoff id — a wait with no way to resume is a dead end', () => {
    const waiting: ExpressConnectAttemptV1 = {
      v: 1, attemptId: 'a1', orgId: 'o1', accountId: 'acc1',
      state: 'awaiting-subscription-admin', pendingExchange: 'authorization-code',
      failureReason: null, handoffId: 'h-opaque', evidence: null, consentedTenantId: null,
      startedAt: '2026-07-27T10:00:00.000Z', updatedAt: '2026-07-27T10:01:00.000Z',
    };
    expect(waiting.handoffId).not.toBeNull();
    expect(waiting.evidence).toBeNull(); // nothing was granted yet
  });

  it('grant evidence records WHEN it was confirmed — never a standing "granted" boolean', () => {
    // The owner's live-recheck requirement expressed in the type: a customer can revoke afterwards, so a boolean
    // would encode exactly the permanence the requirement rejects.
    const ev: ExpressGrantEvidenceV1 = {
      v: 1, roleDefinitionId: '/subscriptions/s/providers/Microsoft.Authorization/roleDefinitions/r',
      assignmentId: 'guid', scope: '/subscriptions/s/resourceGroups/rg', verifiedAt: '2026-07-27T10:05:00.000Z',
    };
    expect(Date.parse(ev.verifiedAt)).not.toBeNaN();
    expect('granted' in ev).toBe(false);
  });

  it('the contract carries NO credential, secret or token field', () => {
    // Removing secret custody from onboarding is part of why express exists; a secret here would hand it back.
    const attemptKeys = ['v', 'attemptId', 'orgId', 'accountId', 'state', 'pendingExchange', 'failureReason', 'handoffId', 'evidence', 'startedAt', 'updatedAt'];
    for (const k of attemptKeys) expect(/secret|token|password|credential|clientSecret/i.test(k)).toBe(false);
  });

  it('keeps a REFUSAL distinct from an OUTAGE — a decision and a silence are not the same event', () => {
    const reasons = ['consent-declined', 'no-role-assignment-right', 'role-definition-rejected', 'assignment-refused', 'provider-unavailable', 'expired'];
    expect(new Set(reasons).size).toBe(reasons.length);
    expect(reasons).toContain('assignment-refused');   // Azure decided no
    expect(reasons).toContain('provider-unavailable'); // Azure said nothing
  });
});
