import {
  issueChallenge,
  reverifyRecordName,
  verifyRecordName,
  decideVerify,
  hmacOf,
  type ChallengeMaterial,
} from './challenge';

// Domain-verification bypass / forge (design §5, threat A1/A-bypass). The TXT proof is nonce-bound, tenant-bound,
// time-limited; the doc stores ONLY an HMAC (no plaintext nonce persists — codex-7); verify HMACs the live-resolved
// value and constant-time-compares. PURE — the resolver result is passed in (injected at the edge, §3.6).

const KEY = 'a-server-side-hmac-key-at-least-32-bytes-long-xx';

describe('issueChallenge — nonce/tenant/time-bound TXT (design §5)', () => {
  it('binds the record name to _spot-verify.<domain> and carries an (orgId,domain)-bound nonce', () => {
    const c = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 1000, ttlMs: 86_400_000, hmacKey: KEY });
    expect(c.recordName).toBe('_spot-verify.acme.dev');
    expect(c.recordValue).toMatch(/^spot-verify=/);
    expect(c.expiresAtMs).toBe(1000 + 86_400_000);
  });

  it('stores ONLY an HMAC of the expected value — the raw nonce is NOT in the persisted material (codex-7)', () => {
    const c = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY });
    expect(c.recordValueHmac).toBeTruthy();
    expect(c.recordValueHmac).not.toContain(c.recordValue); // the HMAC is not the plaintext
    // the persisted material must not carry the raw nonce anywhere
    expect(JSON.stringify({ recordValueHmac: c.recordValueHmac, recordName: c.recordName })).not.toContain(c.recordValue);
  });

  it('mints an UNGUESSABLE nonce — two issues for the same (org,domain) differ', () => {
    const a = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY });
    const b = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY });
    expect(a.recordValue).not.toBe(b.recordValue);
  });

  it('a DIFFERENT org issuing for the same domain produces a DIFFERENT value (tenant-bound — A1)', () => {
    const a = issueChallenge({ orgId: 'oA', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY, fixedNonce: 'N' });
    const b = issueChallenge({ orgId: 'oB', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY, fixedNonce: 'N' });
    expect(a.recordValue).not.toBe(b.recordValue); // even a shared nonce can't cross tenants
  });
});

function mat(overrides: Partial<ChallengeMaterial> = {}): ChallengeMaterial {
  const c = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 1000, ttlMs: 1000, hmacKey: KEY, fixedNonce: 'GOOD' });
  return { recordValueHmac: c.recordValueHmac, expiresAtMs: c.expiresAtMs, ...overrides };
}

describe('decideVerify — the verify DECISION (no I/O; resolver result injected, §3.6)', () => {
  const expectedValue = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 1000, ttlMs: 1000, hmacKey: KEY, fixedNonce: 'GOOD' }).recordValue;

  it('SATISFIED when the live TXT HMACs to the stored hmac (constant-time match)', () => {
    const d = decideVerify({ material: mat(), resolvedTxtValues: [expectedValue], nowMs: 1500, hmacKey: KEY });
    expect(d.outcome).toBe('satisfied');
  });

  it('PENDING (not failed) when the record is simply absent — propagation lag, retry (design §4.2)', () => {
    const d = decideVerify({ material: mat(), resolvedTxtValues: [], nowMs: 1500, hmacKey: KEY });
    expect(d.outcome).toBe('pending');
  });

  it('NEVER satisfied by a WRONG value (another tenant\'s / a guessed nonce) — A1', () => {
    const d = decideVerify({ material: mat(), resolvedTxtValues: ['spot-verify=WRONG'], nowMs: 1500, hmacKey: KEY });
    expect(d.outcome).toBe('pending'); // wrong value present ≠ satisfied; stays pending (retry within TTL)
  });

  it('EXPIRED past the TTL → never accept, must re-issue (design §3.1)', () => {
    const d = decideVerify({ material: mat(), resolvedTxtValues: [expectedValue], nowMs: 9_999_999, hmacKey: KEY });
    expect(d.outcome).toBe('expired');
  });

  it('does not satisfy when the WRONG hmac key is used (key-bound)', () => {
    const d = decideVerify({ material: mat(), resolvedTxtValues: [expectedValue], nowMs: 1500, hmacKey: 'a-totally-different-key-32-bytes-long-xxxxx' });
    expect(d.outcome).toBe('pending');
  });
});

describe('reverify record name — a DISTINCT record from the install-time TXT (design §4.3)', () => {
  it('reverify reads _spot-reverify.<domain>, distinct from _spot-verify.<domain> (a stale install TXT cannot satisfy re-verify)', () => {
    expect(reverifyRecordName('acme.dev')).toBe('_spot-reverify.acme.dev');
    expect(verifyRecordName('acme.dev')).toBe('_spot-verify.acme.dev');
    expect(reverifyRecordName('acme.dev')).not.toBe(verifyRecordName('acme.dev'));
  });

  it('a rotated re-verify nonce binds reverifyEpoch — a value from a PRIOR epoch does not satisfy the new cycle', () => {
    const c1 = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY, reverifyEpoch: 1, fixedNonce: 'N' });
    const c2 = issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 0, ttlMs: 1, hmacKey: KEY, reverifyEpoch: 2, fixedNonce: 'N' });
    expect(c1.recordValue).not.toBe(c2.recordValue);
  });
});

describe('hmacOf — constant-time-comparable, key-bound (no plaintext leak)', () => {
  it('is deterministic for the same (value,key) and differs across keys', () => {
    expect(hmacOf('x', KEY)).toBe(hmacOf('x', KEY));
    expect(hmacOf('x', KEY)).not.toBe(hmacOf('x', 'another-key-at-least-32-bytes-long-xxxxxxxx'));
  });
});

describe('the DNS names of each name generation (OSS-P2-005 wave 4a, W4a-9)', () => {
  const issue = (names: 1 | 2 | undefined, reverifyEpoch = 0) =>
    issueChallenge({ orgId: 'oeng', domain: 'acme.dev', nowMs: 1000, ttlMs: 1000, hmacKey: KEY, fixedNonce: 'GOOD', names, reverifyEpoch });
  const decide = (c: ReturnType<typeof issue>, value: string, nowMs = 1500) =>
    decideVerify({ material: { recordValueHmac: c.recordValueHmac, expiresAtMs: c.expiresAtMs }, resolvedTxtValues: [value], nowMs, hmacKey: KEY }).outcome;

  it('no stored generation means generation 1, with the names customers have already published', () => {
    expect(issue(undefined)).toEqual(issue(1));
    expect(issue(1).recordName).toBe('_spot-verify.acme.dev');
    expect(issue(1).recordValue).toBe(`spot-verify=${hmacOf('oeng:acme.dev:0:GOOD', KEY).slice(0, 43)}`);
  });

  it('generation 2 has its own names', () => {
    expect([issue(2).recordName, issue(2, 1).recordName]).toEqual(['_idlezero-verify.acme.dev', '_idlezero-reverify.acme.dev']);
    expect(issue(2).recordValue).toMatch(/^idlezero-verify=/);
  });

  it.each([1, 2] as const)('generation %s: its own proof is accepted, the install proof is refused as a re-proof, and late is late', (names) => {
    const [install, again] = [issue(names), issue(names, 1)];
    expect(decide(install, install.recordValue)).toBe('satisfied');
    expect(decide(again, again.recordValue)).toBe('satisfied');
    expect(decide(again, install.recordValue)).toBe('pending');
    expect(decide(install, install.recordValue, 9_999)).toBe('expired');
  });

  it('a proof of one generation does not satisfy a challenge of the other', () => {
    expect(decide(issue(2), issue(1).recordValue)).toBe('pending');
    expect(decide(issue(1), issue(2).recordValue)).toBe('pending');
  });
});
