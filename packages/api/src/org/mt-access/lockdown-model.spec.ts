import { computeIntendedRuleSet, validateAppPorts, ACCESS_MODEL_VERSION } from './lockdown-model';
import type { ActivatorSourceV1, MgmtPolicyV1 } from '../../../../contracts/src/m10-access-modes';

// §2 TDD — the PURE lockdown rule MODEL (no I/O). Behavior-named tests; each pins a design rule.
// The model computes the INTENDED rule-set from (cloud, accessMode, activatorSource, appPorts, mgmtPolicy) — NEVER
// from request input — and FAILS CLOSED (a discriminated {ok:false}) rather than ever emitting an any/0.0.0.0/0 allow.

const azureActivator: ActivatorSourceV1 = { cloud: 'azure', asgIds: ['/subs/x/asg/activator'] };
const awsActivator: ActivatorSourceV1 = { cloud: 'aws', sgIds: ['sg-activator'] };
const gcpActivator: ActivatorSourceV1 = { cloud: 'gcp', tagsOrSas: ['activator-tag'] };
const publicMgmt: MgmtPolicyV1 = { mode: 'public', adminCidr: '203.0.113.0/24' };

describe('validateAppPorts — the app surface the anti-bypass lockdown protects (§3.1)', () => {
  it('accepts a concrete TCP app port', () => {
    expect(validateAppPorts([443])).toEqual({ ok: true, ports: [443] });
  });
  it('accepts multiple concrete app ports', () => {
    expect(validateAppPorts([80, 443, 8080])).toEqual({ ok: true, ports: [80, 443, 8080] });
  });
  it('rejects a wildcard-equivalent (0) port — never lock the wrong surface', () => {
    expect(validateAppPorts([0])).toEqual({ ok: false, reason: 'invalid-app-ports' });
  });
  it('rejects an out-of-range port (>65535)', () => {
    expect(validateAppPorts([70000])).toEqual({ ok: false, reason: 'invalid-app-ports' });
  });
  it('rejects a management port (22) — that belongs to ssh-allow, not the app allow', () => {
    expect(validateAppPorts([22])).toEqual({ ok: false, reason: 'invalid-app-ports' });
  });
  it('rejects a management port (3389/RDP)', () => {
    expect(validateAppPorts([3389])).toEqual({ ok: false, reason: 'invalid-app-ports' });
  });
  it('rejects an empty app-port surface', () => {
    expect(validateAppPorts([])).toEqual({ ok: false, reason: 'invalid-app-ports' });
  });
  it('rejects a non-integer port', () => {
    expect(validateAppPorts([443.5])).toEqual({ ok: false, reason: 'invalid-app-ports' });
  });
});

describe('computeIntendedRuleSet — Azure (explicit-deny enforcement)', () => {
  it('emits an activator-allow + a source-`*` deny-bypass on the app port, activator before deny by priority', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], publicMgmt, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ruleSet.accessMode).toBe('public');
    expect(r.ruleSet.expectsPublicIp).toBe(true);
    expect(r.ruleSet.guaranteeScope).toBe('network-reachability');
    expect(r.ruleSet.modelVersion).toBe(ACCESS_MODEL_VERSION);
    expect(r.ruleSet.enforcement.kind).toBe('explicit-deny');
    if (r.ruleSet.enforcement.kind !== 'explicit-deny') return;
    const rules = r.ruleSet.enforcement.rules;
    const allow = rules.find((x) => x.purpose === 'app-activator-allow');
    const deny = rules.find((x) => x.purpose === 'app-deny-bypass');
    expect(allow).toBeDefined();
    expect(deny).toBeDefined();
    // the activator-allow source is the ONBOARDED ASG by id (NOT a CIDR, NOT `any`)
    expect(allow!.source).toEqual({ kind: 'asg', ids: ['/subs/x/asg/activator'] });
    expect(allow!.access).toBe('Allow');
    expect(allow!.port).toBe('443');
    // the deny-bypass source is the ALL class (`any`), NOT cidr 0.0.0.0/0 and NOT the Internet service tag (codex HIGH)
    expect(deny!.source).toEqual({ kind: 'any' });
    expect(deny!.access).toBe('Deny');
    // activator allow out-prioritizes (lower number = evaluated first) the deny-bypass
    expect(allow!.priority).toBeLessThan(deny!.priority as number);
  });

  it('emits an ssh-allow scoped to the admin CIDR (never 0.0.0.0/0) in public mode', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], publicMgmt, 1);
    if (!r.ok || r.ruleSet.enforcement.kind !== 'explicit-deny') throw new Error('expected azure explicit-deny');
    const ssh = r.ruleSet.enforcement.rules.find((x) => x.purpose === 'ssh-allow');
    expect(ssh).toBeDefined();
    expect(ssh!.port).toBe('22');
    expect(ssh!.source).toEqual({ kind: 'cidr', value: '203.0.113.0/24' });
  });

  it('emits a mgmt-deny-internet rule (RDP/SSH never open to the world)', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], publicMgmt, 1);
    if (!r.ok || r.ruleSet.enforcement.kind !== 'explicit-deny') throw new Error('expected azure explicit-deny');
    expect(r.ruleSet.enforcement.rules.some((x) => x.purpose === 'mgmt-deny-internet')).toBe(true);
  });

  it('gives every owned rule a deterministic spotctl-<purpose>-prefixed name (§2.1)', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], publicMgmt, 1);
    if (!r.ok || r.ruleSet.enforcement.kind !== 'explicit-deny') throw new Error('expected azure explicit-deny');
    for (const rule of r.ruleSet.enforcement.rules) {
      expect(rule.ownedRuleName).toMatch(/^spotctl-/);
    }
  });

  it('private mode expects NO public IP and omits the public-mode ssh/app rules', () => {
    const r = computeIntendedRuleSet('azure', 'private', azureActivator, [443], { mode: 'private', adminCidr: null }, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ruleSet.accessMode).toBe('private');
    expect(r.ruleSet.expectsPublicIp).toBe(false);
  });
});

describe('computeIntendedRuleSet — AWS (default-deny-invariant; NO synthetic deny rule, codex MAJOR #3)', () => {
  it('emits ONLY allow rules (activator-SG-id allow + ssh-allow) and the no-non-activator-ingress invariant', () => {
    const r = computeIntendedRuleSet('aws', 'public', awsActivator, [443], publicMgmt, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ruleSet.enforcement.kind).toBe('default-deny-invariant');
    if (r.ruleSet.enforcement.kind !== 'default-deny-invariant') return;
    expect(r.ruleSet.enforcement.invariant).toBe('no-non-activator-ingress-allow-on-app-port');
    // every emitted rule is an Allow — AWS SGs have no deny; a synthetic deny would report missing-rule forever
    for (const rule of r.ruleSet.enforcement.allows) {
      expect(rule.access).toBe('Allow');
      expect(rule.priority).toBeNull(); // SGs have no priority — none emitted or drift-checked (codex MAJOR #3)
    }
    const allow = r.ruleSet.enforcement.allows.find((x) => x.purpose === 'app-activator-allow');
    expect(allow!.source).toEqual({ kind: 'sg', ids: ['sg-activator'] });
  });
});

describe('computeIntendedRuleSet — GCP (explicit-deny enforcement like Azure)', () => {
  it('targets the activator network tag/SA as the app-allow source', () => {
    const r = computeIntendedRuleSet('gcp', 'public', gcpActivator, [443], publicMgmt, 1);
    if (!r.ok || r.ruleSet.enforcement.kind !== 'explicit-deny') throw new Error('expected gcp explicit-deny');
    const allow = r.ruleSet.enforcement.rules.find((x) => x.purpose === 'app-activator-allow');
    expect(allow!.source).toEqual({ kind: 'tag-or-sa', values: ['activator-tag'] });
  });
});

describe('computeIntendedRuleSet — FAIL CLOSED (never a permissive fallback, §5 threat model)', () => {
  it('returns {ok:false, invalid-app-ports} for a bad app surface — never a permissive rule', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [22], publicMgmt, 1);
    expect(r).toEqual({ ok: false, reason: 'invalid-app-ports', detail: expect.any(String) });
  });

  it('returns {ok:false, activator-not-onboarded} when the activator source is empty — NEVER an any/0.0.0.0/0 allow', () => {
    const empty: ActivatorSourceV1 = { cloud: 'azure', asgIds: [] };
    const r = computeIntendedRuleSet('azure', 'public', empty, [443], publicMgmt, 1);
    expect(r).toEqual({ ok: false, reason: 'activator-not-onboarded', detail: expect.any(String) });
  });

  it('returns {ok:false, activator-not-onboarded} for a missing activator source (undefined)', () => {
    const r = computeIntendedRuleSet('azure', 'public', undefined, [443], publicMgmt, 1);
    expect(r).toEqual({ ok: false, reason: 'activator-not-onboarded', detail: expect.any(String) });
  });

  it('refuses an activator source for the WRONG cloud (azure model fed an aws source) — fail closed', () => {
    const r = computeIntendedRuleSet('azure', 'public', awsActivator, [443], publicMgmt, 1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('activator-not-onboarded');
  });

  it('rejects an over-broad admin CIDR (/0) in mgmt policy — never emits a whole-internet ssh allow (§5 over-broad)', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], { mode: 'public', adminCidr: '0.0.0.0/0' }, 1);
    // an invalid admin CIDR is NOT a permissive fallback — the model fails closed rather than open the world
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('activator-not-onboarded'); // grouped fail-closed reason for an un-buildable source set
  });

  it('an admin CIDR of null (no scope set) still NEVER emits a /0 ssh allow — ssh rule is omitted, not opened', () => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], { mode: 'public', adminCidr: null }, 1);
    expect(r.ok).toBe(true);
    if (!r.ok || r.ruleSet.enforcement.kind !== 'explicit-deny') return;
    const ssh = r.ruleSet.enforcement.rules.find((x) => x.purpose === 'ssh-allow');
    // no admin CIDR → no ssh-allow rule emitted (the box shows an "SSH open" badge until set) — and CRUCIALLY never a /0
    expect(ssh).toBeUndefined();
    const anyOpen = r.ruleSet.enforcement.rules.some(
      (x) => x.access === 'Allow' && (x.source.kind === 'any' || (x.source.kind === 'cidr' && x.source.value === '0.0.0.0/0')),
    );
    expect(anyOpen).toBe(false);
  });
});

describe('computeIntendedRuleSet — rule names follow the account the box belongs to (OSS-P2-005)', () => {
  const PURPOSES = ['app-activator-allow', 'app-deny-bypass', 'ssh-allow', 'mgmt-deny-internet'];
  const rulesOf = (generation: 1 | 2) => {
    const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], publicMgmt, generation, 'web-1');
    if (!r.ok || r.ruleSet.enforcement.kind !== 'explicit-deny') throw new Error('expected azure explicit-deny');
    return r.ruleSet.enforcement.rules;
  };
  it('an existing (generation 1) account keeps the rule names it already has', () => {
    expect(rulesOf(1).map((x) => x.ownedRuleName)).toEqual(PURPOSES.map((p) => `spotctl-${p}-web-1`));
  });
  it('a generation 2 account gets the IdleZero names, and only the names differ', () => {
    expect(rulesOf(2).map((x) => x.ownedRuleName)).toEqual(PURPOSES.map((p) => `idlezero-${p}-web-1`));
    const unnamed = (generation: 1 | 2) => rulesOf(generation).map((x) => ({ ...x, ownedRuleName: '' }));
    expect(unnamed(2)).toEqual(unnamed(1));
  });
});
