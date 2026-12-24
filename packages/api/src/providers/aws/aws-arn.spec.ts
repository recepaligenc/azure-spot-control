/**
 * Pure-domain spec for the AWS instance-ARN ↔ locator parse/round-trip (design §1 codex F3) + the T6 grammar gate.
 * No I/O — a parse bug reproduces with a string, no AWS (§3.7 reproduce-by-test).
 */
import { INSTANCE_ARN, arnToLocator, isWellFormedInstanceArn, locatorToArn } from './aws-arn';

const ARN = 'arn:aws:ec2:us-east-1:123456789012:instance/i-0abc123def456';

describe('aws-arn — parse an EC2 instance ARN into the canonical VmLocator (the native call takes the instance-id)', () => {
  it('parses {region, instance-id} out of a well-formed ARN and keeps the opaque ARN as resourceId', () => {
    const loc = arnToLocator(ARN);
    expect(loc).not.toBeNull();
    expect(loc!.region).toBe('us-east-1');
    expect(loc!.name).toBe('i-0abc123def456'); // EC2 takes the instance-id, NOT the ARN
    expect(loc!.resourceId).toBe(ARN); // the dedupe/UI key stays the opaque ARN
  });

  it('round-trips ARN → locator → ARN losslessly (the structured-locator contract, codex F3)', () => {
    const loc = arnToLocator(ARN)!;
    const back = locatorToArn('123456789012', loc.region!, loc.name);
    expect(back).toBe(ARN);
  });

  it('returns null for a non-ARN id (free-form / traversal / arbitrary URL) — never a guess', () => {
    expect(arnToLocator('../../etc/passwd')).toBeNull();
    expect(arnToLocator('just-a-word')).toBeNull();
    expect(arnToLocator('https://evil/i-0abc')).toBeNull();
    expect(arnToLocator('arn:aws:s3:::bucket/key')).toBeNull(); // a non-EC2 ARN
    expect(arnToLocator('')).toBeNull();
    expect(arnToLocator(null)).toBeNull();
    expect(arnToLocator({ resourceId: ARN } as never)).toBeNull(); // an object is not a string
  });

  it('the grammar gate accepts a real instance ARN and rejects malformed account/region/instance-id', () => {
    expect(isWellFormedInstanceArn(ARN)).toBe(true);
    expect(INSTANCE_ARN.test('arn:aws:ec2:us-east-1:12345:instance/i-0abc')).toBe(false); // account not 12 digits
    expect(INSTANCE_ARN.test('arn:aws:ec2:us-east-1:123456789012:instance/x-0abc')).toBe(false); // bad id prefix
    expect(INSTANCE_ARN.test('arn:aws:ec2::123456789012:instance/i-0abc')).toBe(false); // empty region
  });

  it('locatorToArn refuses to compose an ARN from malformed parts (no guessed id escapes the gate)', () => {
    expect(locatorToArn('12345', 'us-east-1', 'i-0abc')).toBeNull(); // bad account
    expect(locatorToArn('123456789012', 'badregion', 'i-0abc')).toBeNull(); // bad region
    expect(locatorToArn('123456789012', 'us-east-1', '../../x')).toBeNull(); // bad instance-id (injection)
  });
});
