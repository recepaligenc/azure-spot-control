/**
 * Spec for AwsIdentityModel (design §3.4 / §5) over a MOCKED STS port. Covers the secret-less AssumeRole mint, the
 * A1 confused-deputy defense (the ExternalId is mandatory; a denial → auth_failed with ZERO downstream effect),
 * the A6 credential cache (one AssumeRole per account per ~hour), and the §5.3 no-secret-leak posture.
 */
import { AwsIdentityModel, AwsIdentityError } from './aws-identity';
import type { AccountRefV1, ProviderCredentialV1 } from '../provider-seam';
import { type AssumeRoleOutput, type StsCommand, type StsPort } from './aws-sdk-ports';

const ACCT: AccountRefV1 = {
  provider: 'aws',
  accountScopeId: '123456789012',
  orgScopeId: 'org-1',
  accountRecordId: 'a-1',
  region: 'us-east-1',
  assumeRoleArn: 'arn:aws:iam::123456789012:role/spot-gatekeeper',
  externalId: 'ext-nonce-1',
};

class FakeSts implements StsPort {
  calls: StsCommand[] = [];
  constructor(private readonly handler: () => AssumeRoleOutput) {}
  async send(cmd: StsCommand): Promise<AssumeRoleOutput> {
    this.calls.push(cmd);
    return this.handler();
  }
}

const creds = (expiration: Date): AssumeRoleOutput => ({
  Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-xyz', SessionToken: 'token-abc', Expiration: expiration },
});
const awsError = (name: string) => Object.assign(new Error(name), { name });

describe('AwsIdentityModel.credentialFor — secret-less STS AssumeRole mint (design §3.4)', () => {
  it('mints a discriminated AWS credential carrying USABLE STS material (never a phantom marker, codex F2)', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    const sts = new FakeSts(() => creds(new Date(now + 3600_000)));
    const model = new AwsIdentityModel(sts, () => now);
    const cred = (await model.credentialFor(ACCT)) as Extract<ProviderCredentialV1, { provider: 'aws' }>;
    expect(cred.provider).toBe('aws');
    expect(cred.accessKeyId).toBe('ASIAEXAMPLE');
    expect(cred.secretAccessKey).toBe('secret-xyz');
    expect(cred.sessionToken).toBe('token-abc');
    expect(cred.expiresAt).toBe(new Date(now + 3600_000).toISOString());
  });

  it('A1: passes the per-customer ExternalId on the AssumeRole (the confused-deputy defense)', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    const sts = new FakeSts(() => creds(new Date(now + 3600_000)));
    await new AwsIdentityModel(sts, () => now).credentialFor(ACCT);
    expect(sts.calls[0].input.ExternalId).toBe('ext-nonce-1');
    expect(sts.calls[0].input.RoleArn).toBe(ACCT.assumeRoleArn);
    expect(sts.calls[0].input.DurationSeconds).toBeLessThanOrEqual(3600);
  });

  it('A1: REFUSES to mint without an ExternalId (auth_failed) and makes ZERO STS calls (no confused deputy)', async () => {
    const sts = new FakeSts(() => creds(new Date()));
    const model = new AwsIdentityModel(sts, () => Date.now());
    await expect(model.credentialFor({ ...ACCT, externalId: undefined })).rejects.toBeInstanceOf(AwsIdentityError);
    await expect(model.credentialFor({ ...ACCT, assumeRoleArn: undefined })).rejects.toBeInstanceOf(AwsIdentityError);
    expect(sts.calls).toHaveLength(0); // never attempts the assume without the nonce
  });

  it('A1/A4: REFUSES when the role ARN account ≠ the labeled account scope (zero STS call — no misrouted mint)', async () => {
    const sts = new FakeSts(() => creds(new Date()));
    const model = new AwsIdentityModel(sts, () => Date.now());
    // a record claiming account A but carrying a role ARN owned by account B → refuse BEFORE any STS round-trip.
    const misrouted: AccountRefV1 = { ...ACCT, assumeRoleArn: 'arn:aws:iam::999999999999:role/spot-gatekeeper' };
    await expect(model.credentialFor(misrouted)).rejects.toBeInstanceOf(AwsIdentityError);
    expect(sts.calls).toHaveLength(0); // never assumed a role for a different account than the seam thinks
  });

  it('A4: REFUSES a non-IAM-role assumeRoleArn (a malformed/forged ARN) — zero STS call', async () => {
    const sts = new FakeSts(() => creds(new Date()));
    const model = new AwsIdentityModel(sts, () => Date.now());
    await expect(
      model.credentialFor({ ...ACCT, assumeRoleArn: 'arn:aws:sts::123456789012:assumed-role/x/y' }),
    ).rejects.toBeInstanceOf(AwsIdentityError);
    expect(sts.calls).toHaveLength(0);
  });

  it('A1: an STS denial (wrong ExternalId) → auth_failed; the error message NEVER echoes the raw STS detail (§5.3)', async () => {
    const sts = new FakeSts(() => {
      throw awsError('AccessDenied');
    });
    const model = new AwsIdentityModel(sts, () => Date.now());
    await expect(model.credentialFor(ACCT)).rejects.toMatchObject({ category: 'forbidden' });
    await expect(model.credentialFor(ACCT)).rejects.toThrow(/AssumeRole failed/); // safe message, not raw STS text
  });

  it('refuses an empty Credentials response (auth_failed) — never returns an unusable credential', async () => {
    const sts = new FakeSts(() => ({ Credentials: {} }));
    await expect(new AwsIdentityModel(sts, () => Date.now()).credentialFor(ACCT)).rejects.toBeInstanceOf(
      AwsIdentityError,
    );
  });

  it('rejects a non-AWS account (wrong_provider) — the AWS model only mints for AWS', async () => {
    const sts = new FakeSts(() => creds(new Date()));
    await expect(
      new AwsIdentityModel(sts, () => Date.now()).credentialFor({ ...ACCT, provider: 'gcp' }),
    ).rejects.toBeInstanceOf(AwsIdentityError);
  });
});

describe('AwsIdentityModel — A6 credential cache (one AssumeRole per account per ~hour, DoS bound)', () => {
  it('reuses a cached, live credential without a second AssumeRole within its TTL', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    let clock = now;
    const sts = new FakeSts(() => creds(new Date(now + 3600_000)));
    const model = new AwsIdentityModel(sts, () => clock);
    await model.credentialFor(ACCT);
    clock = now + 10 * 60_000; // +10 min — still well inside the TTL
    await model.credentialFor(ACCT);
    expect(sts.calls).toHaveLength(1); // a burst of wakes issues ONE assume, not one per call
  });

  it('re-mints once the cached credential nears expiry (past the refresh skew)', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    let clock = now;
    const sts = new FakeSts(() => creds(new Date(clock + 3600_000)));
    const model = new AwsIdentityModel(sts, () => clock);
    await model.credentialFor(ACCT);
    clock = now + 58 * 60_000; // +58 min — within the 5-min refresh skew of the 60-min expiry
    await model.credentialFor(ACCT);
    expect(sts.calls).toHaveLength(2); // re-minted, never serving a dead credential to an in-flight call
  });

  it('caches per (assumeRoleArn, externalId) — a DIFFERENT account never reuses another\'s session', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    const sts = new FakeSts(() => creds(new Date(now + 3600_000)));
    const model = new AwsIdentityModel(sts, () => now);
    await model.credentialFor(ACCT);
    await model.credentialFor({ ...ACCT, accountScopeId: '999999999999', assumeRoleArn: 'arn:aws:iam::999999999999:role/x', externalId: 'ext-2' });
    expect(sts.calls).toHaveLength(2); // two distinct accounts → two distinct assumes
  });
});

describe('AwsIdentityModel — DI / wiring guard', () => {
  it('throws not-wired when no STS client is injected (mocked seam; live = GATE-D)', async () => {
    await expect(new AwsIdentityModel().credentialFor(ACCT)).rejects.toThrow(/not wired/i);
  });
});

describe('AwsIdentityModel.checkSession — "try to mint, catch", non-throwing health probe (BLOCKER §2.2)', () => {
  it('returns { ok: true } when AssumeRole succeeds', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    const sts = new FakeSts(() => creds(new Date(now + 3600_000)));
    expect(await new AwsIdentityModel(sts, () => now).checkSession(ACCT)).toEqual({ ok: true });
  });

  it('returns { ok: false, reason } WITHOUT throwing on an STS denial — and never the credential', async () => {
    const sts = new FakeSts(() => {
      throw awsError('AccessDenied');
    });
    const res = await new AwsIdentityModel(sts, () => Date.now()).checkSession(ACCT);
    expect(res.ok).toBe(false);
    expect(typeof res.reason).toBe('string');
    expect(res).not.toHaveProperty('secretAccessKey');
  });

  it('a cache hit means no fresh AssumeRole (A6 DoS bound preserved through the probe)', async () => {
    const now = Date.parse('2026-06-29T12:00:00Z');
    const sts = new FakeSts(() => creds(new Date(now + 3600_000)));
    const model = new AwsIdentityModel(sts, () => now);
    await model.credentialFor(ACCT); // primes the cache
    await model.checkSession(ACCT); // should reuse the cached cred, not re-assume
    expect(sts.calls).toHaveLength(1);
  });
});
