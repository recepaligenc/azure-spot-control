/**
 * Spec for the REAL AwsEventBridge adapter body (design §3.2). Covers the normalization happy paths, caller
 * correlation (codex F4), AND the A4/A5 negative-security cases (forged/SSRF/pollution/cross-account) — each
 * asserting NO side effect (a malformed event is marked, not applied; zero outbound fetch; no prototype pollution).
 */
import { AwsEventAdapter } from './aws-event-adapter';
import { AWS_CALLER_CUSTOMER, AWS_CALLER_TOOL, awsCallerKind } from './aws-caller';

const ACCT = '123456789012';
const REGION = 'us-east-1';
const IID = 'i-0abc123def456';
const ARN = `arn:aws:ec2:${REGION}:${ACCT}:instance/${IID}`;

const stateChange = (over: Record<string, unknown> = {}) => ({
  id: 'eb-evt-1',
  account: ACCT,
  region: REGION,
  time: '2026-06-29T12:00:00Z',
  source: 'aws.ec2',
  'detail-type': 'EC2 Instance State-change Notification',
  detail: { 'instance-id': IID, state: 'stopped' },
  ...over,
});

describe('AwsEventAdapter — normalize a raw EventBridge delivery into N normalized events (design §3.2)', () => {
  const adapter = new AwsEventAdapter('spot-gatekeeper-role');

  it('recomposes the canonical instance ARN from the TRUSTED envelope (account/region) + instance-id', () => {
    const out = adapter.normalizeBatch([stateChange()]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      providerEventId: 'eb-evt-1',
      vmAzureId: ARN, // v1 field name holds the recomposed AWS instance ARN (design §1)
      subscriptionId: ACCT, // v1 field name holds the 12-digit AWS account
      operation: 'ec2:state/stopped',
      status: 'Succeeded',
      eventTime: '2026-06-29T12:00:00Z',
    });
    expect(out[0].malformed).toBeUndefined();
  });

  // v2 CONTRACT (M5.3, design F1): the AWS adapter populates BOTH the cloud-agnostic `boxResourceId`/`accountScopeId`
  // (the instance ARN / 12-digit account) AND the v1 Azure-named aliases `vmAzureId`/`subscriptionId` (the SAME
  // values), so the shared M5 pipeline routes an AWS delivery without an Azure-name leak while staying back-compat.
  it('populates BOTH the v2 cloud-agnostic fields AND the v1 aliases (instance ARN / AWS account)', () => {
    const ev = adapter.normalizeBatch([stateChange()])[0];
    expect(ev.boxResourceId).toBe(ARN);
    expect(ev.accountScopeId).toBe(ACCT);
    expect(ev.vmAzureId).toBe(ARN); // v1 alias holds the recomposed instance ARN
    expect(ev.subscriptionId).toBe(ACCT); // v1 alias holds the 12-digit account
  });

  it('accepts a SINGLE object body (EventBridge delivers one object, not an array) AND an array', () => {
    expect(adapter.normalizeBatch(stateChange())).toHaveLength(1); // single object
    expect(adapter.normalizeBatch([stateChange(), stateChange({ id: 'eb-2' })])).toHaveLength(2); // array
  });

  it('stamps the spot-interruption reason for an Interruption Warning (positive preemption evidence)', () => {
    const out = adapter.normalizeBatch([
      stateChange({ 'detail-type': 'EC2 Spot Instance Interruption Warning', detail: { 'instance-id': IID } }),
    ]);
    expect(out[0].resourceHealthReason).toBe('spot-interruption-warning');
  });

  it('stamps the rebalance reason for a Rebalance Recommendation (advisory — NOT preemption)', () => {
    const out = adapter.normalizeBatch([
      stateChange({ 'detail-type': 'EC2 Instance Rebalance Recommendation', detail: { 'instance-id': IID } }),
    ]);
    expect(out[0].resourceHealthReason).toBe('rebalance-recommendation');
  });

  it('correlates a CloudTrail caller event to the state-change by instance-id (codex F4 — WHO stopped it)', () => {
    const cloudtrail = {
      id: 'ct-1',
      account: ACCT,
      region: REGION,
      time: '2026-06-29T12:00:01Z',
      'detail-type': 'AWS API Call via CloudTrail',
      detail: {
        eventName: 'StopInstances',
        userIdentity: { arn: 'arn:aws:sts::123456789012:assumed-role/spot-gatekeeper-role/sess-1' },
        requestParameters: { instancesSet: { items: [{ instanceId: IID }] } },
      },
    };
    const out = adapter.normalizeBatch([stateChange(), cloudtrail]);
    // the caller event is NOT itself a lifecycle fact (filtered out); the state-change carries the resolved caller.
    expect(out).toHaveLength(1);
    expect(out[0].callerAppId).toBe(AWS_CALLER_TOOL); // our assumed-role session → tool marker
    expect(awsCallerKind(out[0].callerAppId)).toBe('tool-sp');
  });

  it('attributes a NON-tool principal as the customer marker (a console/CLI stop)', () => {
    const cloudtrail = {
      id: 'ct-2',
      account: ACCT,
      region: REGION,
      time: '2026-06-29T12:00:01Z', // within the correlation window of the state-change
      'detail-type': 'AWS API Call via CloudTrail',
      detail: {
        eventName: 'StopInstances',
        userIdentity: { arn: 'arn:aws:iam::123456789012:user/alice' },
        requestParameters: { instancesSet: { items: [{ instanceId: IID }] } },
      },
    };
    const out = adapter.normalizeBatch([stateChange(), cloudtrail]);
    expect(out[0].callerAppId).toBe(AWS_CALLER_CUSTOMER);
    expect(awsCallerKind(out[0].callerAppId)).toBe('customer');
  });

  it('leaves the caller UNATTRIBUTED (null) when no CloudTrail event correlates (fail-closed — codex F4)', () => {
    const out = adapter.normalizeBatch([stateChange()]); // state-change only, no CloudTrail
    expect(out[0].callerAppId).toBeNull();
    expect(awsCallerKind(out[0].callerAppId)).toBe('unknown'); // → classifier degrades to unknown-platform-deallocate
  });

  // ── caller-correlation hardening (codex review — A2 cross-account / failed-call / wrong-API / stale) ──────────
  const ctStop = (over: Record<string, unknown> = {}, detailOver: Record<string, unknown> = {}) => ({
    id: 'ct-x',
    account: ACCT,
    region: REGION,
    time: '2026-06-29T12:00:01Z',
    'detail-type': 'AWS API Call via CloudTrail',
    detail: {
      eventName: 'StopInstances',
      userIdentity: { arn: 'arn:aws:iam::123456789012:user/alice' },
      requestParameters: { instancesSet: { items: [{ instanceId: IID }] } },
      ...detailOver,
    },
    ...over,
  });

  it('A2: a CloudTrail caller event from a DIFFERENT account does NOT attribute the state-change (cross-account)', () => {
    // the caller event names OUR instance-id but rides a different account envelope — a hostile same-batch entry.
    const foreign = ctStop({ account: '999999999999' });
    const out = adapter.normalizeBatch([stateChange(), foreign]);
    expect(out[0].callerAppId).toBeNull(); // never attributed across accounts → fail-closed
    expect(awsCallerKind(out[0].callerAppId)).toBe('unknown');
  });

  it('A2: a CloudTrail caller event from a DIFFERENT region does NOT attribute the state-change', () => {
    const foreign = ctStop({ region: 'eu-west-1' });
    const out = adapter.normalizeBatch([stateChange(), foreign]);
    expect(out[0].callerAppId).toBeNull();
  });

  it('does NOT attribute a FAILED CloudTrail call (errorCode present — the call never moved the box)', () => {
    const failed = ctStop({}, { errorCode: 'Client.UnauthorizedOperation' });
    const out = adapter.normalizeBatch([stateChange(), failed]);
    expect(out[0].callerAppId).toBeNull(); // a denied StopInstances must not attribute a later stop
  });

  it('does NOT attribute a non-power CloudTrail eventName (e.g. CreateTags / DescribeInstances)', () => {
    const tagCall = ctStop({}, { eventName: 'CreateTags' });
    const out = adapter.normalizeBatch([stateChange(), tagCall]);
    expect(out[0].callerAppId).toBeNull(); // only Stop/Start/Terminate attribute a transition
  });

  it('does NOT attribute a STALE caller event outside the correlation window (wrong transition)', () => {
    const stale = ctStop({ time: '2026-06-29T11:00:00Z' }); // ~1h before the state-change → outside the window
    const out = adapter.normalizeBatch([stateChange(), stale]);
    expect(out[0].callerAppId).toBeNull();
  });

  it('does NOT mistake a customer principal whose NAME merely CONTAINS the tool marker as tool-sp (no substring forge)', () => {
    // a console user named so its ARN contains 'spot-gatekeeper-role' as a substring — must classify CUSTOMER, not tool.
    const crafted = ctStop({}, {
      userIdentity: { arn: 'arn:aws:iam::123456789012:user/spot-gatekeeper-role-evil' },
    });
    const out = adapter.normalizeBatch([stateChange(), crafted]);
    expect(out[0].callerAppId).toBe(AWS_CALLER_CUSTOMER); // anchored role-name match, not containment
    expect(awsCallerKind(out[0].callerAppId)).toBe('customer');
  });

  it('attributes tool-sp ONLY for an exact assumed-role role-name segment (our genuine session)', () => {
    const genuine = ctStop({}, {
      userIdentity: { arn: 'arn:aws:sts::123456789012:assumed-role/spot-gatekeeper-role/session-7' },
    });
    const out = adapter.normalizeBatch([stateChange(), genuine]);
    expect(out[0].callerAppId).toBe(AWS_CALLER_TOOL);
    expect(awsCallerKind(out[0].callerAppId)).toBe('tool-sp');
  });

  it('does NOT match a spoofed assumed-role ARN with an extra path segment (anchored grammar)', () => {
    const spoof = ctStop({}, {
      userIdentity: { arn: 'arn:aws:sts::123456789012:assumed-role/spot-gatekeeper-role/session/extra' },
    });
    const out = adapter.normalizeBatch([stateChange(), spoof]);
    expect(out[0].callerAppId).toBe(AWS_CALLER_CUSTOMER); // malformed assumed-role shape → not our tool session
  });

  it('FAILS CLOSED to unknown (null), never customer, when the tool role marker is not configured', () => {
    // an adapter with NO tool marker cannot tell our own session from a customer's → must NOT emit a false customer
    // (which the classifier would turn into a false `externally-stopped`); attribution is unknown (codex MEDIUM).
    const noMarker = new AwsEventAdapter(null);
    const ct = ctStop({}, { userIdentity: { arn: 'arn:aws:iam::123456789012:user/alice' } });
    const out = noMarker.normalizeBatch([stateChange(), ct]);
    expect(out[0].callerAppId).toBeNull();
    expect(awsCallerKind(out[0].callerAppId)).toBe('unknown');
  });

  it('extractValidationCode is always null (EventBridge needs no body-echo handshake — design §3.2)', () => {
    expect(adapter.extractValidationCode([stateChange()])).toBeNull();
    expect(adapter.extractValidationCode(null)).toBeNull();
  });

  // ── A5 — SSRF / injection / pollution via payload (each asserts NO side effect) ──────────────────────────────
  it('A5: marks a traversal/injection instance-id malformed (the grammar gate), never builds a usable id', () => {
    const out = adapter.normalizeBatch([
      stateChange({ detail: { 'instance-id': '../../x', state: 'stopped' } }),
      stateChange({ id: 'b', detail: { 'instance-id': 'not-an-id', state: 'stopped' } }),
    ]);
    expect(out.every((e) => e.malformed)).toBe(true);
    expect(out.every((e) => e.vmAzureId === '')).toBe(true); // no usable id ever produced
  });

  it('A5: NEVER follows a URL field in the payload (zero outbound fetch — SSRF) and ignores extra url keys', () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch' as never);
    const out = adapter.normalizeBatch([
      stateChange({ detail: { 'instance-id': IID, state: 'stopped', url: 'http://169.254.169.254/latest/meta-data' } }),
    ]);
    expect(out[0].vmAzureId).toBe(ARN); // built from envelope, not the url field
    expect(fetchSpy).not.toHaveBeenCalled(); // no SSRF fetch
    fetchSpy.mockRestore();
  });

  it('A5: does NOT pollute the prototype on a __proto__-laden payload (T6 pollution)', () => {
    const out = adapter.normalizeBatch([
      stateChange({ detail: { 'instance-id': IID, state: 'stopped', __proto__: { polluted: true } } as never }),
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(out).toHaveLength(1);
  });

  it('A2/A4: marks malformed when account/region are absent or malformed (cross-account envelope cannot form an id)', () => {
    const out = adapter.normalizeBatch([
      stateChange({ account: 'not-12-digits', detail: { 'instance-id': IID, state: 'stopped' } }),
      stateChange({ id: 'b', region: 'bad', detail: { 'instance-id': IID, state: 'stopped' } }),
    ]);
    expect(out.every((e) => e.malformed)).toBe(true);
  });

  it('never throws on a hostile body (null / garbage / wrong-typed fields) — returns marked/empty, not a crash', () => {
    expect(() => adapter.normalizeBatch(null)).not.toThrow();
    expect(adapter.normalizeBatch(null)).toEqual([]);
    expect(adapter.normalizeBatch(42 as never)).toEqual([]);
    const out = adapter.normalizeBatch([{ id: 123, account: {}, detail: 'nope' } as never]);
    expect(out[0].malformed).toBe(true);
  });

  it('an event missing the provider id is malformed (validated, not silently passed)', () => {
    const out = adapter.normalizeBatch([stateChange({ id: '' })]);
    expect(out[0].malformed).toBe(true);
  });
});
