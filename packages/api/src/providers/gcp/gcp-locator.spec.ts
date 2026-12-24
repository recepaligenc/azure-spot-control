/**
 * GCP locator grammar + label-key translation (PURE). Proves the §3.1 full-resource-name grammar, the REST
 * self-link normalization (design §1), and the BIDIRECTIONAL label↔tag translation that feeds the pure org gate.
 * These are the load-bearing checks for G4 (SSRF/injection: the grammar is the ONLY parser) and the §1 codex-HIGH
 * label-key fix (managedBy ≠ managed_by; an inverse lookup, not a lower-case).
 */
import { TAG } from '../../azure/vm-tags';
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import {
  isWellFormedGcpInstanceName,
  parseGcpInstanceName,
  toFullResourceName,
  gcpLabelsToCanonicalTags,
  canonicalTagsToGcpLabels,
} from './gcp-locator';

const GOOD = '//compute.googleapis.com/projects/acme-prod/zones/us-central1-a/instances/dev-box-1';
const SELF_LINK = 'https://www.googleapis.com/compute/v1/projects/acme-prod/zones/us-central1-a/instances/dev-box-1';

describe('gcp-locator — full-resource-name grammar', () => {
  it('accepts a well-formed canonical GCP instance full-resource-name', () => {
    expect(isWellFormedGcpInstanceName(GOOD)).toBe(true);
  });

  it('parses {project,zone,name} and DERIVES region by dropping the zone letter', () => {
    const c = parseGcpInstanceName(GOOD);
    expect(c).toEqual({
      project: 'acme-prod',
      zone: 'us-central1-a',
      region: 'us-central1',
      name: 'dev-box-1',
      resourceId: GOOD,
    });
  });

  it('NORMALIZES a REST self-link to the canonical full-resource-name (the two forms are not interchangeable)', () => {
    expect(toFullResourceName(SELF_LINK)).toBe(GOOD);
    expect(isWellFormedGcpInstanceName(SELF_LINK)).toBe(true);
    expect(parseGcpInstanceName(SELF_LINK)?.resourceId).toBe(GOOD); // stored as the canonical form, not the self-link
  });

  // ── G4: the grammar is the ONLY parser — a traversal/injection/free-form id is rejected, never parsed ──
  it.each([
    ['path traversal', '//compute.googleapis.com/projects/../../etc/zones/z/instances/n'],
    ['bare traversal word', '../../etc/passwd'],
    ['an arbitrary URL (no fetch)', 'http://169.254.169.254/latest/meta-data'],
    ['empty', ''],
    ['wrong authority', '//storage.googleapis.com/projects/p/zones/us-central1-a/instances/n'],
    ['missing zone letter', '//compute.googleapis.com/projects/p/zones/us-central1/instances/n'],
    ['uppercase injected', '//compute.googleapis.com/projects/P/zones/us-central1-a/instances/N'],
  ])('rejects %s as malformed (G4 — no parse, no fetch)', (_label, bad) => {
    expect(isWellFormedGcpInstanceName(bad)).toBe(false);
    expect(parseGcpInstanceName(bad)).toBeNull();
  });

  it('rejects a non-string id without throwing (hostile-safe)', () => {
    expect(isWellFormedGcpInstanceName(42 as unknown)).toBe(false);
    expect(isWellFormedGcpInstanceName(null as unknown)).toBe(false);
    expect(parseGcpInstanceName({ resourceName: 'x' } as unknown)).toBeNull();
  });

  it('rejects an over-long id (DoS bound)', () => {
    const huge = `//compute.googleapis.com/projects/p/zones/us-central1-a/instances/${'a'.repeat(600)}`;
    expect(isWellFormedGcpInstanceName(huge)).toBe(false);
  });
});

describe('gcp-locator — label ↔ tag key translation (design §1 codex HIGH)', () => {
  it('INVERSE-MAPS GCP labels back to canonical camelCase tag keys (managed_by→managedBy, not a lower-case)', () => {
    const tags = gcpLabelsToCanonicalTags({ managed_by: 'spot-gatekeeper', spot_org: 'n0123456789abcdef01234567' });
    expect(tags[TAG.managedBy]).toBe('spot-gatekeeper');
    expect(tags[TAG.spotOrg]).toBe('n0123456789abcdef01234567');
    expect(tags).not.toHaveProperty('managed_by'); // the GCP key is gone — only the canonical key remains
  });

  it('feeds the translated labels straight into the EXISTING pure vmBelongsToOrgAccount — gate MATCHES', () => {
    const nonce = 'n0123456789abcdef01234567';
    const tags = gcpLabelsToCanonicalTags({ managed_by: 'spot-gatekeeper', spot_org: nonce });
    const r = vmBelongsToOrgAccount({ name: 'dev-box-1', tags }, nonce);
    expect(r).toEqual({ ok: true, reason: 'ok' });
  });

  it('without translation the SAME labels would FAIL the gate (proves the inverse map is load-bearing)', () => {
    const nonce = 'n0123456789abcdef01234567';
    // Feeding the raw GCP label keys (managed_by) to a gate that keys on managedBy → not-managed (fails closed).
    const r = vmBelongsToOrgAccount({ name: 'dev-box-1', tags: { managed_by: 'spot-gatekeeper', spot_org: nonce } }, nonce);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not-managed');
  });

  it('round-trips canonical tags → GCP labels → canonical tags (bidirectional, key-faithful)', () => {
    const nonce = 'n0123456789abcdef01234567';
    const labels = canonicalTagsToGcpLabels({ [TAG.managedBy]: 'spot-gatekeeper', [TAG.spotOrg]: nonce });
    expect(labels).toEqual({ managed_by: 'spot-gatekeeper', spot_org: nonce });
    const back = gcpLabelsToCanonicalTags(labels);
    expect(back[TAG.managedBy]).toBe('spot-gatekeeper');
    expect(back[TAG.spotOrg]).toBe(nonce);
  });

  it('drops __proto__/constructor keys on read (G4 prototype-pollution guard)', () => {
    const malicious = JSON.parse('{"managed_by":"spot-gatekeeper","__proto__":{"polluted":true}}');
    const tags = gcpLabelsToCanonicalTags(malicious);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(tags[TAG.managedBy]).toBe('spot-gatekeeper');
  });

  it('passes a non-gate GCP label through verbatim (only the mapped keys are translated)', () => {
    const tags = gcpLabelsToCanonicalTags({ env: 'dev', managed_by: 'spot-gatekeeper' });
    expect(tags.env).toBe('dev');
    expect(tags[TAG.managedBy]).toBe('spot-gatekeeper');
  });

  it('translates the override-intent keys to VALID GCP label keys (manualOverride → manual_override) round-trip', () => {
    const labels = canonicalTagsToGcpLabels({ manualOverride: 'run', manualOverrideUntil: '' });
    expect(labels).toEqual({ manual_override: 'run', manual_override_until: '' });
    const back = gcpLabelsToCanonicalTags(labels);
    expect(back.manualOverride).toBe('run');
    expect(back.manualOverrideUntil).toBe('');
  });

  it('throws (never emits an invalid label) when a tag key has no GCP-valid form (e.g. unmapped camelCase)', () => {
    expect(() => canonicalTagsToGcpLabels({ someCamelKey: 'x' })).toThrow(/cannot be expressed as a GCP label key/);
  });
});
