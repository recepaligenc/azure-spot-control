/**
 * The express-connect state machine. Each case pins a rule that prevents a specific bad outcome, not just a
 * transition table.
 */
import { applyExpressEvent, type ExpressEvent } from './express-connect.machine';
import type { ExpressConnectState, ExpressGrantEvidenceV1 } from '../../../../contracts/src/m7-express-connect';

const EVIDENCE: ExpressGrantEvidenceV1 = {
  v: 1, roleDefinitionId: '/rd/1', assignmentId: 'guid-1', scope: '/subscriptions/s/resourceGroups/rg',
  verifiedAt: '2026-07-27T10:00:00.000Z',
};
const ALL_STATES: ExpressConnectState[] =
  ['not-started', 'awaiting-admin-consent', 'awaiting-subscription-admin', 'granting', 'granted', 'failed', 'abandoned'];
const ALL_EVENTS: ExpressEvent[] = [
  { kind: 'start' },
  { kind: 'consent-granted', signerCanAssignRoles: true },
  { kind: 'consent-granted', signerCanAssignRoles: false },
  { kind: 'consent-declined' },
  { kind: 'admin-resumed' },
  { kind: 'grant-succeeded', evidence: EVIDENCE },
  { kind: 'grant-failed', reason: 'assignment-refused' },
  { kind: 'abandoned', reason: 'expired' },
];

describe('applyExpressEvent', () => {
  it('is TOTAL — every (state, event) pair either moves or is refused WITH a reason', () => {
    for (const s of ALL_STATES) {
      for (const e of ALL_EVENTS) {
        const t = applyExpressEvent(s, e);
        expect(ALL_STATES).toContain(t.state);
        if (t.state === s && t.refused === null && e.kind !== 'abandoned') {
          throw new Error(`no-op without a reason: ${s} × ${e.kind}`);
        }
      }
    }
  });

  it('the happy path: start → consent (signer can assign) → granting → granted, carrying evidence', () => {
    expect(applyExpressEvent('not-started', { kind: 'start' }).state).toBe('awaiting-admin-consent');
    expect(applyExpressEvent('awaiting-admin-consent', { kind: 'consent-granted', signerCanAssignRoles: true }).state).toBe('granting');
    const done = applyExpressEvent('granting', { kind: 'grant-succeeded', evidence: EVIDENCE });
    expect(done.state).toBe('granted');
    expect(done.evidence).toEqual(EVIDENCE);
  });

  it('the TWO-ADMINISTRATOR fork: consent from a signer who cannot assign WAITS, and asks for a handoff link', () => {
    // The customer has done everything asked of them. Treating this as a failure is the dead end §5.5 forbids.
    const t = applyExpressEvent('awaiting-admin-consent', { kind: 'consent-granted', signerCanAssignRoles: false });
    expect(t.state).toBe('awaiting-subscription-admin');
    expect(t.needsHandoff).toBe(true);
    expect(t.failureReason).toBeNull();
  });

  it('a subscription admin picking up the handoff RESUMES the same attempt — never a silent second identity', () => {
    expect(applyExpressEvent('awaiting-subscription-admin', { kind: 'admin-resumed' }).state).toBe('granting');
  });

  it('records a grant ONLY when one was in flight — evidence must describe work that happened', () => {
    const t = applyExpressEvent('awaiting-admin-consent', { kind: 'grant-succeeded', evidence: EVIDENCE });
    expect(t.state).toBe('awaiting-admin-consent');
    expect(t.evidence).toBeNull();
    expect(t.refused).toMatch(/no grant was in flight/);
  });

  it('a TERMINAL attempt accepts nothing — a second grant would overwrite the first attempt’s evidence', () => {
    for (const terminal of ['granted', 'failed', 'abandoned'] as ExpressConnectState[]) {
      for (const e of ALL_EVENTS) {
        const t = applyExpressEvent(terminal, e);
        expect(t.state).toBe(terminal);
        expect(t.refused).toMatch(/terminal/);
      }
    }
  });

  it('keeps a DECLINE and a REFUSED ASSIGNMENT as different failures — they send an operator to different places', () => {
    expect(applyExpressEvent('awaiting-admin-consent', { kind: 'consent-declined' }).failureReason).toBe('consent-declined');
    expect(applyExpressEvent('granting', { kind: 'grant-failed', reason: 'assignment-refused' }).failureReason).toBe('assignment-refused');
  });

  it('an expired handoff link is `expired`, distinct from a user who simply walked away', () => {
    expect(applyExpressEvent('awaiting-subscription-admin', { kind: 'abandoned', reason: 'expired' }).failureReason).toBe('expired');
    expect(applyExpressEvent('awaiting-subscription-admin', { kind: 'abandoned', reason: 'user-abandoned' }).failureReason).toBeNull();
  });
});
