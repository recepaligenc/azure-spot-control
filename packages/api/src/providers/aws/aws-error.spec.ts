/**
 * Pure-domain spec for the AWS error taxonomy mapper (design §4.2). PROVES the 5 DISTINCT spot signals stay
 * DISTINCT (DOMAIN §4 anti-collapse): capacity ≠ quota ≠ spot_price_too_low ≠ sku_region_unavailable ≠ the
 * non-spot bucket. No I/O — a misclassification reproduces from one error fixture (§3.7).
 */
import { classifyAwsError } from './aws-error';

const awsErr = (name: string, extra: Record<string, unknown> = {}) => ({ name, message: '', ...extra });

describe('aws-error — map a raw AWS SDK error to the canonical taxonomy, keeping the 5 spot classes DISTINCT', () => {
  it('maps InsufficientInstanceCapacity → capacity (transient — wait/retry or another AZ)', () => {
    expect(classifyAwsError(awsErr('InsufficientInstanceCapacity'))).toBe('capacity');
    expect(classifyAwsError(awsErr('SpotMaxPriceUnavailable'))).toBe('capacity');
  });

  it('maps MaxSpotInstanceCountExceeded / VcpuLimitExceeded → quota (operator must ACT — raise the quota)', () => {
    expect(classifyAwsError(awsErr('MaxSpotInstanceCountExceeded'))).toBe('quota');
    expect(classifyAwsError(awsErr('VcpuLimitExceeded'))).toBe('quota');
    expect(classifyAwsError(awsErr('InstanceLimitExceeded'))).toBe('quota');
  });

  it('maps SpotMaxPriceTooLow → spot_price_too_low (raise the bid — a retry will NOT help)', () => {
    expect(classifyAwsError(awsErr('SpotMaxPriceTooLow'))).toBe('spot_price_too_low');
    expect(classifyAwsError(awsErr('X', { message: 'Your Spot request price is below the minimum' }))).toBe(
      'spot_price_too_low',
    );
  });

  it('maps Unsupported / instance-type-not-offered → sku_region_unavailable (change type or region)', () => {
    expect(classifyAwsError(awsErr('Unsupported'))).toBe('sku_region_unavailable');
    expect(
      classifyAwsError(awsErr('X', { message: 'The requested instance type is not supported in your requested Availability Zone' })),
    ).toBe('sku_region_unavailable');
  });

  it('NEVER collapses the four distinct spot classes into one another (each → its own code)', () => {
    const codes = [
      classifyAwsError(awsErr('InsufficientInstanceCapacity')),
      classifyAwsError(awsErr('MaxSpotInstanceCountExceeded')),
      classifyAwsError(awsErr('SpotMaxPriceTooLow')),
      classifyAwsError(awsErr('Unsupported')),
    ];
    expect(new Set(codes).size).toBe(4); // all four are distinct, never merged
    expect(codes).toEqual(['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable']);
  });

  it('maps UnauthorizedOperation / AccessDenied → forbidden (authenticated but not allowed) — NOT a spot class', () => {
    expect(classifyAwsError(awsErr('UnauthorizedOperation'))).toBe('forbidden');
    expect(classifyAwsError(awsErr('AccessDeniedException'))).toBe('forbidden');
    expect(classifyAwsError(awsErr('X', { $metadata: { httpStatusCode: 403 } }))).toBe('forbidden');
  });

  it('maps ExpiredToken / signature failures → auth_failed (the AssumeRole session died) — NOT a spot class', () => {
    expect(classifyAwsError(awsErr('ExpiredToken'))).toBe('auth_failed');
    expect(classifyAwsError(awsErr('SignatureDoesNotMatch'))).toBe('auth_failed');
    expect(classifyAwsError(awsErr('AuthFailure'))).toBe('auth_failed');
  });

  it('maps throttle/timeout/DNS → network (transient; honor backoff) — never a fake spot class', () => {
    expect(classifyAwsError(awsErr('RequestLimitExceeded'))).toBe('network');
    expect(classifyAwsError(awsErr('ThrottlingException'))).toBe('network');
    expect(classifyAwsError(awsErr('ETIMEDOUT'))).toBe('network');
    expect(classifyAwsError(awsErr('ENOTFOUND'))).toBe('network'); // a DNS miss is network, NOT not_found
  });

  it('maps InvalidInstanceID.NotFound → not_found (the IDOR-scoped read result, A3)', () => {
    expect(classifyAwsError(awsErr('InvalidInstanceID.NotFound'))).toBe('not_found');
    expect(classifyAwsError(awsErr('X', { $metadata: { httpStatusCode: 404 } }))).toBe('not_found');
  });

  it('falls through to unknown on an unrecognized error (surfaced, never silently a spot class)', () => {
    expect(classifyAwsError(awsErr('SomeBrandNewError'))).toBe('unknown');
    expect(classifyAwsError(null)).toBe('unknown');
    expect(classifyAwsError(undefined)).toBe('unknown');
    expect(classifyAwsError({})).toBe('unknown');
  });

  it('reads the AWS code from `name`, `Code`, or `code` (SDK v3 / legacy shapes)', () => {
    expect(classifyAwsError({ Code: 'InsufficientInstanceCapacity' })).toBe('capacity');
    expect(classifyAwsError({ code: 'MaxSpotInstanceCountExceeded' })).toBe('quota');
  });
});
