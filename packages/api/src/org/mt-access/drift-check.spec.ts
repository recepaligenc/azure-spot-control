import { diffRuleSet } from './drift-check';
import { computeIntendedRuleSet } from './lockdown-model';
import type {
  ActivatorSourceV1,
  IntendedRuleSetV1,
  MgmtPolicyV1,
  ObservedNetworkV1,
  ObservedRuleV1,
  RuleSetOwnershipV1,
} from '../../../../contracts/src/m10-access-modes';

// §2 TDD — the PURE drift check `diffRuleSet(observed, intended) → DriftReport`. This is the anti-bypass
// VERIFICATION (§2.2): a POSITIVE per-source-class default-deny proof over the EFFECTIVE rules — it does NOT trust a
// single deny tag, it simulates "a packet to the app port from each non-activator source class" and proves it drops.
// Fail-closed: an unread/forbidden observe is `unknown`, NEVER `conformant`.

const azureActivator: ActivatorSourceV1 = { cloud: 'azure', asgIds: ['/subs/x/asg/activator'] };
const publicMgmt: MgmtPolicyV1 = { mode: 'public', adminCidr: '203.0.113.0/24' };

function intendedAzure(): IntendedRuleSetV1 {
  const r = computeIntendedRuleSet('azure', 'public', azureActivator, [443], publicMgmt, 1);
  if (!r.ok) throw new Error('fixture: expected a buildable rule-set');
  return r.ruleSet;
}

const ownedAzureNsg: RuleSetOwnershipV1 = { cloud: 'azure', nsgScope: 'nic', nsgManaged: true, nsgOrgNonce: 'nonce-1' };

function baseObserved(over: Partial<ObservedNetworkV1> = {}): ObservedNetworkV1 {
  return {
    hasPublicIp: true,
    publicIpCidr: '198.51.100.7/32',
    boxIdentity: { privateIp: '10.0.0.4', nicAsgIds: ['/subs/x/asg/box'], tagsOrSas: [] },
    inbound: [],
    ruleSetOwnership: ownedAzureNsg,
    posture: 'restricted',
    providerDefaultRuleNames: ['AllowVnetInBound', 'AllowAzureLoadBalancerInBound', 'DenyAllInBound'],
    ...over,
  };
}

const APP_DEST = { kind: 'any' as const }; // observe() pre-filtered to rules applying to this box's app surface

function rule(over: Partial<ObservedRuleV1>): ObservedRuleV1 {
  return {
    name: 'r', direction: 'inbound', protocol: 'tcp', port: '443', dest: APP_DEST,
    source: { kind: 'any' }, access: 'Allow', priority: 1000, ...over,
  };
}

describe('diffRuleSet — conformant (the activator is the ONLY path to the app port)', () => {
  it('an effective set with ONLY the activator-ASG allowed on the app port + a source-* deny → conformant', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('conformant');
    expect(report.findings).toEqual([]);
    expect(report.ownershipProven).toBe(true);
  });
});

describe('diffRuleSet — bypass-open (THE dangerous one, the load-bearing §2.2 proof)', () => {
  it('the app port Allowed from 0.0.0.0/0 winning over the deny → bypass-open, finding names the source class, NEVER conformant', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'manual-open', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 250 }), // wins before the 300 deny
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('bypass-open');
    expect(report.findings.some((f) => f.kind === 'app-bypass-allow')).toBe(true);
    expect(report.status).not.toBe('conformant');
  });

  it('a VirtualNetwork service-tag allow that an Internet-deny would MISS still wins → bypass-open (codex HIGH)', () => {
    // the deny-bypass MUST be source `*` (ALL); a Deny scoped to "Internet" would not cover VirtualNetwork.
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'vnet-allow', source: { kind: 'service-tag', value: 'VirtualNetwork' }, access: 'Allow', priority: 250 }),
        // a (wrongly) Internet-only deny — does NOT cover the VirtualNetwork class
        rule({ name: 'internet-deny', source: { kind: 'service-tag', value: 'Internet' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('bypass-open');
    expect(report.findings.some((f) => f.sourceClass === 'VirtualNetwork')).toBe(true);
  });

  it('a default rule (AllowVnetInBound) that over-broadly opens the app port still yields bypass-open, not a free pass (§2.2.1)', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'AllowVnetInBound', source: { kind: 'service-tag', value: 'VirtualNetwork' }, access: 'Allow', priority: 250 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('bypass-open'); // a default that opens the app port is fed into the (b) simulation
  });

  // ── codex BLOCKER: the per-source-class proof must be IDENTITY-bearing, not collapsed by source KIND ──────────────
  it('a DIFFERENT (non-activator) ASG with a winning Allow on the app port → bypass-open, NEVER conformant (class-collapse blocker)', () => {
    // A Deny for some unrelated ASG must NOT mark the whole "asg" class decided and hide a later Allow for an
    // ATTACKER ASG — each concrete ASG identity is its own source class (codex blocker).
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 100 }),
        rule({ name: 'deny-some-other-asg', source: { kind: 'asg', ids: ['/subs/x/asg/UNRELATED'] }, access: 'Deny', priority: 150 }),
        rule({ name: 'allow-attacker-asg', source: { kind: 'asg', ids: ['/subs/x/asg/ATTACKER'] }, access: 'Allow', priority: 200 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('bypass-open');
    expect(report.status).not.toBe('conformant');
    expect(report.findings.some((f) => f.kind === 'app-bypass-allow')).toBe(true);
  });

  it('a winning Allow for a DIFFERENT AWS security-group id → bypass-open, NEVER conformant (sg class-collapse)', () => {
    const awsActivator = computeIntendedRuleSet('aws', 'public', { cloud: 'aws', sgIds: ['sg-activator'] }, [443], publicMgmt, 1);
    if (!awsActivator.ok) throw new Error('fixture');
    const observed = baseObserved({
      ruleSetOwnership: { cloud: 'aws', sgManaged: true, sgOrgNonce: 'nonce-1', attachedInstanceCount: 1 },
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'sg', ids: ['sg-activator'] }, access: 'Allow', priority: 100 }),
        rule({ name: 'deny-unrelated-sg', source: { kind: 'sg', ids: ['sg-unrelated'] }, access: 'Deny', priority: 150 }),
        rule({ name: 'allow-attacker-sg', source: { kind: 'sg', ids: ['sg-attacker'] }, access: 'Allow', priority: 200 }),
      ],
    });
    const report = diffRuleSet(observed, awsActivator.ruleSet, { reason: 'observed', orgNonce: 'nonce-1' });
    expect(report.status).toBe('bypass-open');
    expect(report.status).not.toBe('conformant');
  });

  it('a higher-priority source-* Deny that BLOCKS the activator too → NOT conformant (activator reachability is simulated)', () => {
    // an `any` Deny ABOVE the activator allow means even the activator cannot reach the app port — the lockdown is
    // broken (the app has no legit path); it must NOT report conformant.
    const observed = baseObserved({
      inbound: [
        rule({ name: 'deny-all-app', source: { kind: 'any' }, access: 'Deny', priority: 100 }),
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).not.toBe('conformant');
  });

  it('a non-activator UDP allow on port 443 does NOT count as a TCP app-port bypass (protocol semantics)', () => {
    // the app surface is TCP; a UDP allow on 443 reaches a different protocol and must NOT be conflated with the
    // TCP app port — so it is never `bypass-open` (the dangerous status). It IS still a non-spotctl rule, so it is
    // surfaced as the informational `foreign-rule` (never auto-deleted), proving the protocol distinction.
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', protocol: 'tcp', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', protocol: 'tcp', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
        rule({ name: 'udp-noise', protocol: 'udp', port: '443', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 250 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).not.toBe('bypass-open'); // the UDP/443 allow is a different protocol — not a TCP-app bypass
    expect(report.status).toBe('foreign-rule'); // surfaced as informational, not a bypass
  });

  it('a MULTI-ID activator source ({asg:[A,B]}) observed as the SAME multi-id allow + an any-deny → conformant (no false bypass)', () => {
    // codex round-2: sourceIdentities expands [A,B] into single-id candidate classes; the activator-exclusion must be
    // CONTAINMENT-based, else A and B each look like a non-activator offender → a false bypass-open.
    const multiActivator: ActivatorSourceV1 = { cloud: 'azure', asgIds: ['/asg/A', '/asg/B'] };
    const r = computeIntendedRuleSet('azure', 'public', multiActivator, [443], publicMgmt, 1);
    if (!r.ok) throw new Error('fixture');
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/asg/A', '/asg/B'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, r.ruleSet, { reason: 'observed' });
    expect(report.status).toBe('conformant');
  });

  it('a MULTI-ID activator observed as SPLIT per-id allows ({asg:[A]} and {asg:[B]}) → still reachable, conformant (no false missing-rule)', () => {
    const multiActivator: ActivatorSourceV1 = { cloud: 'azure', asgIds: ['/asg/A', '/asg/B'] };
    const r = computeIntendedRuleSet('azure', 'public', multiActivator, [443], publicMgmt, 1);
    if (!r.ok) throw new Error('fixture');
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-allow-A', source: { kind: 'asg', ids: ['/asg/A'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-allow-B', source: { kind: 'asg', ids: ['/asg/B'] }, access: 'Allow', priority: 210 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, r.ruleSet, { reason: 'observed' });
    expect(report.status).not.toBe('missing-rule');
    expect(report.status).toBe('conformant');
  });

  it('a TCP app-port allow whose protocol is `*` (any-proto) from a non-activator source IS a bypass (covers TCP)', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', protocol: 'tcp', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'anyproto-open', protocol: '*', port: '443', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 100 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('bypass-open'); // protocol `*` covers TCP → it reaches the app port
  });
});

describe('diffRuleSet — missing / over-broad / mgmt-exposed', () => {
  it('no activator-allow present at all → missing-rule (activator-allow-missing)', () => {
    const observed = baseObserved({
      inbound: [rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 })],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('missing-rule');
    expect(report.findings.some((f) => f.kind === 'activator-allow-missing')).toBe(true);
  });

  it('the activator-allow source widened to a DIFFERENT ASG → bypass-open (a non-activator source can reach the app)', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/SOMEONE-ELSE'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    // the "activator-allow by id" limb fails → there is no matching activator allow → app port has no legit path AND a
    // wrong ASG can reach it: the dangerous status wins.
    expect(['bypass-open', 'missing-rule']).toContain(report.status);
    expect(report.status).not.toBe('conformant');
  });

  it('SSH/RDP open to 0.0.0.0/0 → mgmt-exposed finding (when the app port itself is locked)', () => {
    const observed = baseObserved({
      posture: 'exposed',
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
        rule({ name: 'ssh-open', port: '22', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 400 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('mgmt-exposed');
    expect(report.findings.some((f) => f.kind === 'mgmt-open-internet')).toBe(true);
  });

  it('status precedence: a box that is BOTH bypass-open AND mgmt-exposed reports bypass-open (the dangerous one wins)', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'open-app', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 100 }),
        rule({ name: 'ssh-open', port: '22', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 400 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('bypass-open');
  });
});

describe('diffRuleSet — foreign-rule (surfaced, never auto-deleted; default rules exempt)', () => {
  it('a non-spotctl, non-default rule that does NOT open the app port → foreign-rule (informational)', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
        // an operator-added rule on a DIFFERENT (non-app) port — does not bypass-open the app
        rule({ name: 'operator-metrics', port: '9100', source: { kind: 'cidr', value: '10.1.0.0/16' }, access: 'Allow', priority: 500, dest: APP_DEST }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('foreign-rule');
    expect(report.findings.some((f) => f.kind === 'foreign-rule')).toBe(true);
  });

  it('a provider DEFAULT rule (DenyAllInBound) is NOT a foreign-rule (else conformant would be impossible)', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
        rule({ name: 'DenyAllInBound', source: { kind: 'any' }, access: 'Deny', priority: 4096 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('conformant');
  });
});

describe('diffRuleSet — cannot-lock-down (the blast-radius gate, per cloud)', () => {
  it('a SUBNET-scoped Azure NSG (could protect OTHER VMs) → cannot-lock-down:shared-nsg, ownership NOT proven', () => {
    const observed = baseObserved({ ruleSetOwnership: { cloud: 'azure', nsgScope: 'subnet', nsgManaged: true, nsgOrgNonce: 'nonce-1' } });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('cannot-lock-down');
    expect(report.findings.some((f) => f.kind === 'shared-nsg')).toBe(true);
    expect(report.ownershipProven).toBe(false);
  });

  it('an Azure NSG carrying ANOTHER org nonce → cannot-lock-down (cross-org container never mutated)', () => {
    const observed = baseObserved({ ruleSetOwnership: { cloud: 'azure', nsgScope: 'nic', nsgManaged: true, nsgOrgNonce: 'OTHER-ORG' } });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed', orgNonce: 'nonce-1' });
    expect(report.status).toBe('cannot-lock-down');
    expect(report.findings.some((f) => f.kind === 'shared-nsg')).toBe(true);
  });

  it('AWS: attachedInstanceCount null (enumeration unproven) → cannot-lock-down:shared-sg (null ⇒ SHARED, never single-box)', () => {
    const observed = baseObserved({ ruleSetOwnership: { cloud: 'aws', sgManaged: true, sgOrgNonce: 'nonce-1', attachedInstanceCount: null } });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('cannot-lock-down');
    expect(report.findings.some((f) => f.kind === 'shared-sg')).toBe(true);
  });

  it('AWS: attachedInstanceCount 3 (shared SG) → cannot-lock-down:shared-sg', () => {
    const observed = baseObserved({ ruleSetOwnership: { cloud: 'aws', sgManaged: true, sgOrgNonce: 'nonce-1', attachedInstanceCount: 3 } });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('cannot-lock-down');
  });

  it('GCP: targetTagExclusive false (a shared/broad firewall target) → cannot-lock-down:shared-firewall', () => {
    const observed = baseObserved({ ruleSetOwnership: { cloud: 'gcp', labelManaged: true, labelOrgNonce: 'nonce-1', targetTagExclusive: false } });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).toBe('cannot-lock-down');
    expect(report.findings.some((f) => f.kind === 'shared-firewall')).toBe(true);
  });
});

describe('diffRuleSet — fail-closed reasons (NEVER silently conformant — drift false-trust threat)', () => {
  it('an observe-forbidden reason → unknown, NEVER conformant (an unread NSG is not assumed safe)', () => {
    const observed = baseObserved({ posture: 'unknown', inbound: [] });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observe-forbidden' });
    expect(report.status).toBe('unknown');
    expect(report.findings.some((f) => f.kind === 'observe-failed')).toBe(true);
    expect(report.status).not.toBe('conformant');
  });

  it('an observe-unavailable (transient) reason → unknown', () => {
    const report = diffRuleSet(baseObserved({ inbound: [] }), intendedAzure(), { reason: 'observe-unavailable' });
    expect(report.status).toBe('unknown');
  });

  it('reason activator-not-onboarded → cannot-lock-down (no verified activator source)', () => {
    const report = diffRuleSet(baseObserved({ inbound: [] }), intendedAzure(), { reason: 'activator-not-onboarded' });
    expect(report.status).toBe('cannot-lock-down');
    expect(report.findings.some((f) => f.kind === 'activator-not-onboarded')).toBe(true);
  });

  it('reason invalid-app-ports → invalid-app-ports', () => {
    const report = diffRuleSet(baseObserved({ inbound: [] }), intendedAzure(), { reason: 'invalid-app-ports' });
    expect(report.status).toBe('invalid-app-ports');
  });
});

describe('diffRuleSet — public-IP mismatch (design §2.2(c))', () => {
  it('public mode but the box has NO public IP → not conformant (a mismatch finding)', () => {
    const observed = baseObserved({
      hasPublicIp: false, publicIpCidr: null,
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'spotctl-app-deny-bypass-box', source: { kind: 'any' }, access: 'Deny', priority: 300 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.status).not.toBe('conformant');
    expect(report.findings.some((f) => f.kind === 'public-ip-mismatch')).toBe(true);
  });
});

describe('diffRuleSet — raw-detail confinement (codex MAJOR #2 — no cross-org/unmanaged topology leak)', () => {
  it('on a proven single-box+this-org container, findings MAY carry raw ruleName/source detail', () => {
    const observed = baseObserved({
      inbound: [
        rule({ name: 'spotctl-app-activator-allow-box', source: { kind: 'asg', ids: ['/subs/x/asg/activator'] }, access: 'Allow', priority: 200 }),
        rule({ name: 'manual-open', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 100 }),
      ],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.ownershipProven).toBe(true);
    // a bypass finding on a proven container may include the offending rule name + source (operator can act on it)
    const f = report.findings.find((x) => x.kind === 'app-bypass-allow');
    expect(f?.ruleName).toBeDefined();
  });

  it('on an UNPROVEN (shared) container, NO finding carries raw ruleName/observedSource/intendedSource (only category kind)', () => {
    const observed = baseObserved({
      ruleSetOwnership: { cloud: 'azure', nsgScope: 'subnet', nsgManaged: true, nsgOrgNonce: 'nonce-1' },
      inbound: [rule({ name: 'someone-elses-rule', source: { kind: 'cidr', value: '0.0.0.0/0' }, access: 'Allow', priority: 100 })],
    });
    const report = diffRuleSet(observed, intendedAzure(), { reason: 'observed' });
    expect(report.ownershipProven).toBe(false);
    for (const f of report.findings) {
      expect(f.ruleName).toBeUndefined();
      expect(f.observedSource).toBeUndefined();
      expect(f.intendedSource).toBeUndefined();
    }
  });
});
