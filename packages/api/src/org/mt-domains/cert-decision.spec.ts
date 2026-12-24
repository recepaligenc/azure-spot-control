import { decideCaa, computeSans, renewDueAtMs, isRenewDue, type CaaRecord } from './cert-decision';

// §5.2′ CAA — a MANDATORY pre-issuance gate on EVERY order AND renew (not "where supported"). Tree-walk to the public
// suffix; `issuewild` governs the wildcard SAN; FAIL-CLOSED on SERVFAIL/indeterminate. Plus the apex-SAN rule
// (codex-r5): a wildcard does NOT cover the bare apex, so an apex domain's cert carries {<domain>, *.<domain>}. PURE.

const OUR_CA = 'letsencrypt.org';

describe('decideCaa — explicit permit / forbid / indeterminate (fail-closed)', () => {
  it('PERMITS when an issue record names our CA', () => {
    const caa: CaaRecord[] = [{ name: 'acme.dev', tag: 'issue', value: 'letsencrypt.org' }];
    expect(decideCaa({ chain: { 'acme.dev': caa }, domain: 'acme.dev', wildcard: false, ourCa: OUR_CA, lookupOk: true }).decision).toBe('permitted');
  });

  it('FORBIDS (caa_forbidden) when a CAA set omits our CA', () => {
    const caa: CaaRecord[] = [{ name: 'acme.dev', tag: 'issue', value: 'digicert.com' }];
    const r = decideCaa({ chain: { 'acme.dev': caa }, domain: 'acme.dev', wildcard: false, ourCa: OUR_CA, lookupOk: true });
    expect(r.decision).toBe('forbidden');
    expect(r.category).toBe('caa_forbidden');
  });

  it('PERMITS on a PROVEN ABSENCE of any CAA up the tree (no CAA anywhere)', () => {
    expect(decideCaa({ chain: {}, domain: 'acme.dev', wildcard: false, ourCa: OUR_CA, lookupOk: true }).decision).toBe('permitted');
  });

  it('is INDETERMINATE → NO order (fail-closed) on SERVFAIL/timeout, distinct from forbidden', () => {
    const r = decideCaa({ chain: {}, domain: 'acme.dev', wildcard: false, ourCa: OUR_CA, lookupOk: false });
    expect(r.decision).toBe('indeterminate');
    expect(r.category).toBe('caa_indeterminate'); // NOT caa_forbidden — distinct operator action
  });

  it('tree-walks: the CLOSEST ancestor with a CAA governs (a sub inherits the apex CAA)', () => {
    const chain = { 'acme.dev': [{ name: 'acme.dev', tag: 'issue', value: 'letsencrypt.org' } as CaaRecord] };
    // box.acme.dev has no CAA of its own → walks up to acme.dev which permits
    expect(decideCaa({ chain, domain: 'box.acme.dev', wildcard: false, ourCa: OUR_CA, lookupOk: true }).decision).toBe('permitted');
  });

  it('issuewild governs the WILDCARD SAN: an issuewild forbidding wildcards → no *.<domain> issuance', () => {
    const chain = {
      'acme.dev': [
        { name: 'acme.dev', tag: 'issue', value: 'letsencrypt.org' } as CaaRecord,
        { name: 'acme.dev', tag: 'issuewild', value: ';' } as CaaRecord, // ';' = forbid all wildcard issuance
      ],
    };
    expect(decideCaa({ chain, domain: 'acme.dev', wildcard: true, ourCa: OUR_CA, lookupOk: true }).decision).toBe('forbidden');
    // the same chain still PERMITS the non-wildcard apex SAN (issue permits our CA)
    expect(decideCaa({ chain, domain: 'acme.dev', wildcard: false, ourCa: OUR_CA, lookupOk: true }).decision).toBe('permitted');
  });

  it('falls back to `issue` for the wildcard when no issuewild is present (RFC 8659)', () => {
    const chain = { 'acme.dev': [{ name: 'acme.dev', tag: 'issue', value: 'letsencrypt.org' } as CaaRecord] };
    expect(decideCaa({ chain, domain: 'acme.dev', wildcard: true, ourCa: OUR_CA, lookupOk: true }).decision).toBe('permitted');
  });
});

describe('computeSans — apex carries BOTH <domain> and *.<domain>; subdomain only *.<domain> (codex-r5)', () => {
  it('an APEX-routed domain → {<domain>, *.<domain>} (the wildcard does not cover the bare apex)', () => {
    expect(computeSans('acme.dev', 'apex')).toEqual(['acme.dev', '*.acme.dev']);
  });

  it('a SUBDOMAIN-routed domain → only *.<domain>', () => {
    expect(computeSans('acme.dev', 'subdomain')).toEqual(['*.acme.dev']);
  });
});

describe('renew-due — auto-renew at ⅔ lifetime, with slack (design §4.2)', () => {
  it('renewDueAt is ⅔ of the way between issue and expiry', () => {
    const issued = 0;
    const notAfter = 90 * 24 * 60_000; // 90 days (in this unit) lifetime
    expect(renewDueAtMs(issued, notAfter)).toBe(Math.round((notAfter - issued) * (2 / 3)));
  });

  it('isRenewDue is true at/after the renew-due point and false before', () => {
    const issued = 0;
    const notAfter = 90 * 24 * 60_000;
    const due = renewDueAtMs(issued, notAfter);
    expect(isRenewDue(due - 1, issued, notAfter)).toBe(false);
    expect(isRenewDue(due, issued, notAfter)).toBe(true);
  });
});
