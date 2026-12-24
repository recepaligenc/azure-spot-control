/**
 * The region-eligibility rule (LIVE-F2-1: A1 + SUB). The positive case is the sanitized shape of the LIVE answer
 * recorded in `process/review-logs/2026-10-23-policy-precheck/activity-log-failed-1620-1650.json`; every negative
 * case is a neighbouring Azure refusal that must NOT be read as "this region is not accepting new customers".
 */
import { regionRefusalSignal } from './region-eligibility';

const MARKER_LINK = 'https://aka.ms/locationineligible';
const LIVE_MESSAGE =
  "Resource 'spot-vnet' was disallowed by Azure: The selected region is currently not accepting new customers: https://aka.ms/locationineligible.";

describe('regionRefusalSignal', () => {
  it('recognises the LIVE refusal (403 + RequestDisallowedByAzure + marker)', () => {
    expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: LIVE_MESSAGE })).toBe('region-not-accepting');
  });

  it('accepts an absent status (the SDK error may not carry one)', () => {
    expect(regionRefusalSignal({ code: 'RequestDisallowedByAzure', message: LIVE_MESSAGE })).toBe('region-not-accepting');
  });

  describe('marker is case-insensitive and either marker alone is enough', () => {
    it('matches the uppercase link', () => {
      expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: `Denied: ${MARKER_LINK.toUpperCase()}` })).toBe(
        'region-not-accepting',
      );
    });
    it('matches the phrase in mixed case', () => {
      expect(
        regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: 'The region is Currently NOT Accepting New Customers.' }),
      ).toBe('region-not-accepting');
    });
    it('matches the link without the phrase', () => {
      expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: `See ${MARKER_LINK}` })).toBe('region-not-accepting');
    });
  });

  describe('customer policy refusals are NOT the region signal', () => {
    it.each([
      ['tag policy', "Resource 'vm1' was disallowed by policy. Policy identifiers: '[{\"policyAssignment\":{\"name\":\"Require tag costCenter\"}}]'."],
      ['size policy', "Resource 'vm1' was disallowed by policy. Policy identifiers: '[{\"policyAssignment\":{\"name\":\"Allowed VM SKUs\"}}]'. Size Standard_E96s_v5 is not allowed."],
      ['public-IP policy', "Resource 'vm1-ip' was disallowed by policy. Policy identifiers: '[{\"policyAssignment\":{\"name\":\"Not allowed public IP addresses\"}}]'."],
    ])('RequestDisallowedByPolicy (%s) → null', (_name, message) => {
      expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByPolicy', message })).toBeNull();
    });

    it('RequestDisallowedByPolicy that happens to quote the marker is still null (code decides)', () => {
      expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByPolicy', message: LIVE_MESSAGE })).toBeNull();
    });
  });

  it('RequestDisallowedByAzure with a different message → null', () => {
    expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: "Resource 'x' was disallowed by Azure: quota exceeded." })).toBeNull();
  });

  it('AuthorizationFailed 403 → null (a permission problem, not eligibility)', () => {
    expect(
      regionRefusalSignal({
        status: 403,
        code: 'AuthorizationFailed',
        message: "The client does not have authorization to perform action 'Microsoft.Network/virtualNetworks/write'.",
      }),
    ).toBeNull();
  });

  it.each(['RegionDoesNotAllowProvisioning', 'LocationNotAvailableForResourceType', 'SkuNotAvailable'])(
    'neighbouring code %s → null even with the marker text',
    (code) => {
      expect(regionRefusalSignal({ status: 403, code, message: LIVE_MESSAGE })).toBeNull();
      expect(regionRefusalSignal({ code, message: 'The requested size is not available in this location.' })).toBeNull();
    },
  );

  it.each([409, 400, 404, 500, '403', 403.5, null, NaN])('status %p with the right code and marker → null', (status) => {
    expect(regionRefusalSignal({ status, code: 'RequestDisallowedByAzure', message: LIVE_MESSAGE })).toBeNull();
  });

  it.each(['requestdisallowedbyazure', 'REQUESTDISALLOWEDBYAZURE', 'requestDisallowedByAzure', ' RequestDisallowedByAzure', 'RequestDisallowedByAzure '])(
    'code %p (not the exact string) → null',
    (code) => {
      expect(regionRefusalSignal({ status: 403, code, message: LIVE_MESSAGE })).toBeNull();
    },
  );

  it.each([[42], [{ text: LIVE_MESSAGE }], [undefined], [null], [[LIVE_MESSAGE]], [true]])('non-string message %p → null', (message) => {
    expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message })).toBeNull();
  });

  it('empty input → null', () => {
    expect(regionRefusalSignal({})).toBeNull();
  });

  it('non-string code → null', () => {
    expect(regionRefusalSignal({ status: 403, code: 403, message: LIVE_MESSAGE })).toBeNull();
    expect(regionRefusalSignal({ status: 403, code: undefined, message: LIVE_MESSAGE })).toBeNull();
  });

  describe('hostile inputs never throw (toString is never called on a non-string)', () => {
    const boom = (): never => {
      throw new Error('toString must not be called');
    };

    it('a code object whose toString throws → null', () => {
      expect(regionRefusalSignal({ status: 403, code: { toString: boom }, message: LIVE_MESSAGE })).toBeNull();
    });

    it('a message object whose toString throws → null', () => {
      expect(regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: { toString: boom } })).toBeNull();
    });

    it('a status object whose toString throws → null', () => {
      expect(regionRefusalSignal({ status: { toString: boom }, code: 'RequestDisallowedByAzure', message: LIVE_MESSAGE })).toBeNull();
    });

    it('an input whose code getter throws propagates nothing the function itself causes', () => {
      // A getter that throws is the CALLER's object misbehaving at the destructuring site; the contract covered here is
      // that the function does not itself invoke toString/valueOf on values. A throwing getter is surfaced, not swallowed.
      const input = {
        status: 403,
        get code(): unknown {
          throw new Error('getter boom');
        },
        message: LIVE_MESSAGE,
      };
      expect(() => regionRefusalSignal(input)).toThrow('getter boom');
    });
  });

  it('returns only the signal literal, never any part of the message', () => {
    const result = regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: LIVE_MESSAGE });
    expect(result).toBe('region-not-accepting');
    expect(String(result)).not.toContain('spot-vnet');
  });

  // Review round 1, R1-04 (plan v7 AC6): a hostile message still yields ONLY the literal — nothing of the text.
  it('a message carrying markup, an id and a URL beside the marker yields only the literal signal', () => {
    const hostile = '<img src=x onerror=alert(1)> /subscriptions/0000/resourceGroups/rg https://evil.example/x '
      + 'The selected region is currently not accepting new customers: https://aka.ms/locationineligible.';
    const out = regionRefusalSignal({ status: 403, code: 'RequestDisallowedByAzure', message: hostile });
    expect(out).toBe('region-not-accepting');
    expect(JSON.stringify(out)).toBe('"region-not-accepting"');
  });

  // Review round 2, R2-01: the either-marker rule, pinned — a reworded message keeping ONE marker still matches, and
  // one keeping neither does not.
  it('a reworded message keeping only the link, or only the phrase, still yields the signal; keeping neither, null', () => {
    const base = { status: 403, code: 'RequestDisallowedByAzure' };
    expect(regionRefusalSignal({ ...base, message: 'Region closed for new subscriptions, see https://aka.ms/locationineligible' })).toBe('region-not-accepting');
    expect(regionRefusalSignal({ ...base, message: 'This region is currently not accepting new customers.' })).toBe('region-not-accepting');
    expect(regionRefusalSignal({ ...base, message: 'This region is closed to new subscriptions for now.' })).toBeNull();
  });
});
