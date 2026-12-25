import { ONBOARDING_TIERS, type OnboardingProvider } from '../../../../contracts/src/m7-onboarding';
import {
  expectedActions, isDnsAction, isForbiddenAction, rolePolicyFor,
} from './role-catalog';

const PROVIDERS: OnboardingProvider[] = ['aws', 'gcp', 'azure'];

describe('role-catalog — the golden-pinned least-priv role per cloud × tier (design §4, A5/A7)', () => {
  it('A5 — NO document on ANY cloud × tier contains a forbidden action (terminate/IAM-admin/owner/data-read)', () => {
    for (const provider of PROVIDERS) {
      for (const tier of ONBOARDING_TIERS) {
        const doc = rolePolicyFor(provider, tier, 1);
        for (const stmt of doc.statements) {
          for (const action of stmt.actions) {
            expect(isForbiddenAction(action)).toBe(false);
          }
        }
      }
    }
  });

  it('A7 — NO document on ANY cloud × tier contains a DNS / _acme-challenge / zone permission (M7 is DNS-free)', () => {
    for (const provider of PROVIDERS) {
      for (const tier of ONBOARDING_TIERS) {
        const doc = rolePolicyFor(provider, tier, 1);
        for (const stmt of doc.statements) {
          for (const action of stmt.actions) {
            expect(isDnsAction(action)).toBe(false);
          }
        }
      }
    }
  });

  it('Azure activator adds NOTHING over power and carries NO EventGrid action (2026-07-23: events are install-time IaC; the standing role receives webhook pushes)', () => {
    const power = new Set(expectedActions('azure', 'power'));
    const activator = expectedActions('azure', 'activator');
    expect(new Set(activator)).toEqual(power); // equal by DESIGN, not by accident — pinned so a regression is loud
    for (const a of activator) expect(a).not.toContain('Microsoft.EventGrid/');
  });

  it('is ADDITIVE — power ⊇ readonly, activator ⊇ power (an upgrade adds, never swaps)', () => {
    for (const provider of PROVIDERS) {
      const ro = new Set(expectedActions(provider, 'readonly'));
      const pw = new Set(expectedActions(provider, 'power'));
      const ac = new Set(expectedActions(provider, 'activator'));
      for (const a of ro) expect(pw.has(a)).toBe(true);
      for (const a of pw) expect(ac.has(a)).toBe(true);
    }
  });

  it('readonly grants read+cost but NO start/stop power action (the graduated trust ramp)', () => {
    expect(expectedActions('aws', 'readonly')).toEqual(expect.arrayContaining(['ec2:DescribeInstances', 'ce:GetCostAndUsage']));
    expect(expectedActions('aws', 'readonly')).not.toContain('ec2:StartInstances');
    expect(expectedActions('azure', 'readonly')).not.toContain('Microsoft.Compute/virtualMachines/start/action');
  });

  it('AWS power tag-write is restricted to override-intent keys (claim/release guard A5b — never managedBy/spotOrg)', () => {
    const power = rolePolicyFor('aws', 'power', 1);
    const tagStmt = power.statements.find((s) => s.actions.includes('ec2:CreateTags'));
    expect(tagStmt).toBeDefined();
    expect(tagStmt!.condition).toContain('aws:TagKeys');
    expect(tagStmt!.condition).toContain('spotOrg');
    // the condition restricts to manualOverride* keys — it can NOT touch the isolation tags themselves
    expect(tagStmt!.condition).toContain('manualOverride');
  });

  // ── A4 (GAP-CONN 2026-07-19): the Azure statements derive from the canonical permission model ──────────────
  it('A4 — Azure billed-cost access is pinned at SUBSCRIPTION scope (an RG grant cannot serve subscriptionTotal)', () => {
    // The pre-A4 catalog pinned CostManagement/query/read at rg:<managedRG>, contradicting the wizard and the
    // Cost Management API's subscription-level queries. Golden-pinned so it cannot silently regress either way.
    const ro = rolePolicyFor('azure', 'readonly', 1);
    const costStmt = ro.statements.find((s) => s.actions.includes('Microsoft.CostManagement/query/read'));
    expect(costStmt).toBeDefined();
    expect(costStmt!.scope).toBe('sub:<subscription>');
  });

  it('A4 — every Azure tier statement action appears in the canonical RequiredCapability model (no orphan strings)', async () => {
    const { AZURE_REQUIRED_CAPABILITIES } = await import('../../../../contracts/src/azure-permission-model');
    const modelActions = new Set(AZURE_REQUIRED_CAPABILITIES.flatMap((b) => [...b.actions]));
    for (const tier of ONBOARDING_TIERS) {
      for (const stmt of rolePolicyFor('azure', tier, 1).statements) {
        for (const action of stmt.actions) expect(modelActions.has(action)).toBe(true);
      }
    }
  });

  it('A4 — the model\'s create/network bundles stay OUT of every onboarding tier (delete/write never enter the ladder)', async () => {
    const { requiredCapability } = await import('../../../../contracts/src/azure-permission-model');
    const ladderActions = new Set(expectedActions('azure', 'activator')); // the widest tier
    for (const key of ['create', 'network'] as const) {
      for (const action of requiredCapability(key).actions) expect(ladderActions.has(action)).toBe(false);
    }
  });

  it('Azure power role carries NO Microsoft.Authorization/* (cannot widen its own scope — A5c)', () => {
    const power = rolePolicyFor('azure', 'power', 1);
    for (const s of power.statements) {
      for (const a of s.actions) expect(a).not.toContain('Microsoft.Authorization/');
    }
    // tags/write is scoped to the managed RG only (never subscription scope)
    const tagStmt = power.statements.find((s) => s.actions.includes('Microsoft.Resources/tags/write'));
    expect(tagStmt!.scope).toContain('rg:');
  });

  it('returns a fresh copy (a caller cannot mutate the catalog — golden immutability)', () => {
    const a = rolePolicyFor('aws', 'power', 1);
    a.statements[0].actions.push('ec2:TerminateInstances');
    const b = rolePolicyFor('aws', 'power', 1);
    expect(b.statements[0].actions).not.toContain('ec2:TerminateInstances');
  });

  it('names the marks of the given generation in the conditions, and changes nothing else (OSS-P2-005)', () => {
    const conditions = (provider: OnboardingProvider, generation: 1 | 2) =>
      rolePolicyFor(provider, 'activator', generation).statements.map((s) => s.condition).filter(Boolean);
    const aws = (owned: string) => [owned, `${owned} AND aws:TagKeys IN [manualOverride,manualOverrideUntil,manualOverrideMeta]`, owned];
    expect(conditions('aws', 1)).toEqual(aws('managedBy=spot-gatekeeper AND spotOrg=<nonce>'));
    expect(conditions('aws', 2)).toEqual(aws('managedBy=idlezero AND idlezeroOrg=<nonce>'));
    expect(conditions('azure', 1)).toEqual(['vendor-code emits only manualOverride* keys; managedBy/spotOrg via Azure-Policy deny']);
    expect(conditions('azure', 2)).toEqual(['vendor-code emits only manualOverride* keys; managedBy/idlezeroOrg via Azure-Policy deny']);
    for (const provider of PROVIDERS) {
      const bare = (generation: 1 | 2) => rolePolicyFor(provider, 'activator', generation).statements.map(({ actions, scope }) => ({ actions, scope }));
      expect(bare(2)).toEqual(bare(1));
    }
  });

  it('isForbiddenAction / isDnsAction flag the right strings', () => {
    expect(isForbiddenAction('ec2:TerminateInstances')).toBe(true);
    // Authorization WRITES/escalation stay forbidden (self-escalation guard) ...
    expect(isForbiddenAction('Microsoft.Authorization/roleAssignments/write')).toBe(true);
    expect(isForbiddenAction('Microsoft.Authorization/roleAssignments/delete')).toBe(true);
    expect(isForbiddenAction('Microsoft.Authorization/elevateAccess/action')).toBe(true);
    // ... but the READ is ALLOWED (capability-mgmt §15R F1 — the checkAccess write-verification prerequisite;
    // a read cannot widen scope). This is the deny-list REFINEMENT (was: whole Authorization namespace forbidden).
    expect(isForbiddenAction('Microsoft.Authorization/roleAssignments/read')).toBe(false);
    expect(isForbiddenAction('Microsoft.Authorization/policyDefinitions/read')).toBe(false);
    expect(isForbiddenAction('ec2:DescribeInstances')).toBe(false);
    // CATCH-ALL (impl review): EVERY Authorization write is forbidden, not just the enumerated six, and case-insensitively.
    expect(isForbiddenAction('Microsoft.Authorization/policyAssignments/write')).toBe(true);
    expect(isForbiddenAction('microsoft.authorization/roleAssignments/Write')).toBe(true); // casing must not slip through
    expect(isForbiddenAction('Microsoft.Authorization/*')).toBe(true); // a wildcard is not a /read → forbidden
    expect(isForbiddenAction('Microsoft.Authorization/locks/delete')).toBe(true);
    expect(isDnsAction('route53:ChangeResourceRecordSets')).toBe(true);
    expect(isDnsAction('Microsoft.Network/dnsZones/write')).toBe(true);
    expect(isDnsAction('ec2:StartInstances')).toBe(false);
  });
});
