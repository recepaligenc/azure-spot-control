import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  EXPRESS_STATES, EXPRESS_TRANSITIONS, applyExpressEvent, checkExpressTransition, isTerminalExpressState,
  transitionTarget, type ExpressEvent, type ExpressTransitionName,
} from './express-connect.machine';
import { ExpressAttemptRepo } from './express-attempt.repo';
import type { OrgContext } from '../org.service';
import type { ExpressConnectState } from '../../../../contracts/src/m7-express-connect';

/**
 * W3 of MS-CONNECT-REMEDIATION (PLAN.md, 2026-10-04): the state machine is the only door. Before this, three of
 * the ten states were written only by raw database updates, and the machine's own test listed seven states.
 */
const NAMES = Object.keys(EXPRESS_TRANSITIONS) as ExpressTransitionName[];
const rule = (name: ExpressTransitionName): { from: readonly ExpressConnectState[]; to: readonly ExpressConnectState[]; keepsState?: true } =>
  EXPRESS_TRANSITIONS[name];

describe('the transition table covers every state', () => {
  it('lists all ten contract states exactly once', () => {
    const all: Record<ExpressConnectState, true> = {
      'not-started': true, 'awaiting-admin-consent': true, 'awaiting-subscription-admin': true, granting: true,
      partial: true, 'cancellation-requested': true, 'recovery-required': true, granted: true, failed: true, abandoned: true,
    };
    expect([...EXPRESS_STATES].sort()).toEqual(Object.keys(all).sort());
  });

  it('makes every state reachable and gives every live state a way out', () => {
    for (const state of EXPRESS_STATES) {
      expect(NAMES.some(name => rule(name).to.includes(state))).toBe(true);
      if (isTerminalExpressState(state)) continue;
      const exits = NAMES.filter(name => !rule(name).keepsState && rule(name).from.includes(state) && rule(name).to.some(t => t !== state));
      expect({ state, exits: exits.length > 0 }).toEqual({ state, exits: true });
    }
  });

  it('starts nothing from a terminal state', () => {
    for (const name of NAMES) for (const from of rule(name).from) expect(isTerminalExpressState(from)).toBe(false);
  });

  it('agrees with every move the event machine can make', () => {
    const evidence = { v: 1 as const, roleDefinitionId: '/rd', assignmentId: 'a', scope: '/subscriptions/s', verifiedAt: '2026-10-04T00:00:00Z' };
    const byEvent: Record<ExpressEvent['kind'], ExpressTransitionName> = {
      start: 'authorization-issued', 'consent-granted': 'consent-simulated', 'consent-declined': 'consent-declined',
      'admin-resumed': 'admin-resumed', 'grant-succeeded': 'grant-succeeded', 'grant-failed': 'grant-failed', abandoned: 'cancel-requested',
    };
    const events: ExpressEvent[] = [
      { kind: 'start' }, { kind: 'consent-granted', signerCanAssignRoles: true }, { kind: 'consent-granted', signerCanAssignRoles: false },
      { kind: 'consent-declined' }, { kind: 'admin-resumed' }, { kind: 'grant-succeeded', evidence },
      { kind: 'grant-failed', reason: 'assignment-refused' }, { kind: 'abandoned', reason: 'expired' },
    ];
    for (const state of EXPRESS_STATES) for (const event of events) {
      const t = applyExpressEvent(state, event);
      if (t.refused || t.state === state) continue;
      // grant-failed in the event machine lands in `failed`; the stored grant path lands in partial/recovery.
      if (event.kind === 'grant-failed') continue;
      expect(checkExpressTransition(byEvent[event.kind], state, t.state)).toBeNull();
    }
  });

  it('refuses writes the table does not declare', () => {
    expect(checkExpressTransition('setup-annotated', 'granting', 'granted')).toMatch(/cannot move/);
    expect(checkExpressTransition('grant-failed', 'not-started', 'partial')).toMatch(/cannot start/);
    expect(checkExpressTransition('consent-verified', 'awaiting-admin-consent', 'granted')).toMatch(/cannot move/);
    expect(() => transitionTarget('grant-claimed', 'granted')).toThrow(/no target granted/);
  });
});

describe('the attempt repository enforces the named transition', () => {
  const ctx = { orgId: 'oeng', userId: 'u1' } as OrgContext;
  const write = jest.fn(async () => ({ _id: 'a1', state: 'granting' }));
  const repo = new ExpressAttemptRepo({ for: () => ({ collection: () => ({ findOneAndUpdate: write }) }) } as never);
  beforeEach(() => write.mockClear());

  it('lands a declared write', async () => {
    await expect(repo.patchLive(ctx, 'a1', 'awaiting-admin-consent', { state: 'granting' }, { transition: 'consent-verified' })).resolves.not.toBeNull();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('throws on an undeclared state change and writes nothing', async () => {
    await expect(repo.patchLive(ctx, 'a1', 'granting', { state: 'granted' }, { transition: 'setup-annotated' })).rejects.toThrow(/refused by its transition/);
    await expect(repo.patchLive(ctx, 'a1', 'awaiting-admin-consent', { state: 'granting' }, { transition: 'handoff-issued' })).rejects.toThrow(/cannot start/);
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps the quiet "attempt changed" answer for a frozen attempt', async () => {
    await expect(repo.patchLive(ctx, 'a1', 'granted', { scope: '/x' }, { transition: 'setup-annotated' })).resolves.toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
});

describe('gate: production code names a transition on every attempt write', () => {
  /** Each `patchLive(` call in production source, with its full argument text (balanced parentheses). */
  function calls(source: string): string[] {
    const found: string[] = [];
    for (let i = source.indexOf('.patchLive('); i !== -1; i = source.indexOf('.patchLive(', i + 1)) {
      let depth = 0; let j = i + '.patchLive'.length;
      for (; j < source.length; j++) {
        if (source[j] === '(') depth++;
        else if (source[j] === ')' && --depth === 0) break;
      }
      found.push(source.slice(i, j + 1));
    }
    return found;
  }

  it('finds no write without a transition', () => {
    const files = readdirSync(__dirname).filter(f => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    const offenders: string[] = [];
    let total = 0;
    for (const file of files) {
      for (const call of calls(readFileSync(join(__dirname, file), 'utf8'))) {
        total++;
        if (!/transition\s*:/.test(call)) offenders.push(`${file}: ${call.slice(0, 120)}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(total).toBeGreaterThanOrEqual(14); // the scan must actually see the service's writes
  });

  it('keeps raw state strings out of the background job and the grant repository', () => {
    const literal = new RegExp(`(?<!transitionTarget\\('[a-z-]+', )'(${EXPRESS_STATES.join('|')})'`);
    for (const file of ['express-recovery.service.ts', 'express-grant-operation.repo.ts', 'express-attempt.repo.ts']) {
      // Comments and TypeScript union TYPES are not writes; only value positions are scanned.
      const code = readFileSync(join(__dirname, file), 'utf8').split('\n').filter(line => !/^\s*(\/\/|\*)/.test(line) && !/'[a-z-]+'\s*\|\s*'/.test(line));
      expect(code.filter(line => literal.test(line))).toEqual([]);
    }
  });
});
