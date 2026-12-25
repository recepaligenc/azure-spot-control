/**
 * `GcpEventAdapter` + `classifyGcpLifecycle` — the MOCKED GCP EventSource adapter behavior + threats G2/G3/G4.
 * Proves: the Pub/Sub audit-log normalize, the POSITIVE-evidence preemption allowlist (eviction needs
 * compute.instances.preempted — never a bare stop), the §3.1a caller-principal (principalEmail, not an app id)
 * tool-vs-external distinction, the `insertId` dedupe seed (not the Pub/Sub messageId), and the hostile-safe G4
 * guards (traversal/SSRF/__proto__/garbage → malformed, never throws, never fetches, never pollutes).
 */
import { LIFECYCLE_KINDS } from '@idlezero/contracts';
import { GcpEventAdapter, classifyGcpLifecycle, GCP_PREEMPTION_METHODS } from './gcp-event-adapter';
import {
  GOOD_VM,
  TOOL_SA,
  HUMAN,
  EVT_PREEMPTED,
  EVT_TOOL_STOP,
  EVT_EXTERNAL_STOP,
  EVT_START,
  EVT_DELETE,
  EVT_HOST_ERROR,
  EVT_AMBIGUOUS_STOP,
  EVT_REDELIVERED,
  EVT_TRAVERSAL_RESOURCE,
  EVT_SSRF_URL,
  EVT_MISSING_INSERT_ID,
  EVT_PROTO_POLLUTION,
  EVT_GARBAGE_NOT_BASE64,
  EVT_NO_MESSAGE,
} from './__fixtures__/gcp-events';

const adapter = new GcpEventAdapter();

describe('GcpEventAdapter.normalizeBatch — Pub/Sub audit-log → normalized event', () => {
  it('normalizes a compute.instances.preempted push into one well-formed event (insertId as the dedupe seed)', () => {
    const [ev] = adapter.normalizeBatch([EVT_PREEMPTED]);
    expect(ev.malformed).toBeUndefined();
    expect(ev.providerEventId).toBe('log-insert-id-0001'); // the audit-log insertId — NOT the Pub/Sub messageId
    expect(ev.vmAzureId).toBe(GOOD_VM); // the canonical GCP full-resource-name
    expect(ev.subscriptionId).toBe('acme-prod'); // the GCP project parsed from the resource name
    expect(ev.operation).toBe('compute.instances.preempted');
  });

  it('fills callerPrincipal from principalEmail (NOT an Azure app id — §3.1a)', () => {
    const [tool] = adapter.normalizeBatch([EVT_TOOL_STOP]);
    expect(tool.callerPrincipal).toBe(TOOL_SA);
    expect(tool.callerAppId).toBeNull(); // the Azure-only field stays null for GCP
  });

  it('accepts a single push object (not just an array) and returns one event per input entry', () => {
    const out = adapter.normalizeBatch(EVT_PREEMPTED); // single object, not wrapped in an array
    expect(out).toHaveLength(1);
    expect(out[0].operation).toBe('compute.instances.preempted');
  });

  it('extractValidationCode is always null for GCP (no Event-Grid handshake) and NEVER fetches a URL', () => {
    expect(adapter.extractValidationCode(EVT_PREEMPTED)).toBeNull();
    expect(adapter.extractValidationCode([{ validationUrl: 'http://evil/x' }])).toBeNull();
  });

  // ── dedupe seed (design §5.1) ──
  it('a redelivered message (same insertId, DIFFERENT messageId) yields the SAME providerEventId → dedupes to one', () => {
    const [first] = adapter.normalizeBatch([EVT_PREEMPTED]);
    const [again] = adapter.normalizeBatch([EVT_REDELIVERED]);
    expect(again.providerEventId).toBe(first.providerEventId); // stable EVENT id, not the transport id
  });

  // ── G4: hostile-safe normalize ──
  it.each([
    ['traversal resourceName', EVT_TRAVERSAL_RESOURCE],
    ['an SSRF URL resourceName (never fetched)', EVT_SSRF_URL],
    ['a missing insertId (no dedupe seed)', EVT_MISSING_INSERT_ID],
    ['garbage non-base64 data', EVT_GARBAGE_NOT_BASE64],
    ['a push with no message', EVT_NO_MESSAGE],
  ])('marks %s malformed=true (G4 — recorded rejected, never thrown, never applied)', (_label, body) => {
    let out: ReturnType<GcpEventAdapter['normalizeBatch']> = [];
    expect(() => {
      out = adapter.normalizeBatch([body]);
    }).not.toThrow();
    expect(out).toHaveLength(1);
    expect(out[0].malformed).toBe(true);
  });

  it('a __proto__ key in the decoded audit-log does NOT pollute the prototype (G4)', () => {
    adapter.normalizeBatch([EVT_PROTO_POLLUTION]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('a non-array, non-object body returns [] (no crash, nothing to process)', () => {
    expect(adapter.normalizeBatch('garbage')).toEqual([]);
    expect(adapter.normalizeBatch(null)).toEqual([]);
    expect(adapter.normalizeBatch(42)).toEqual([]);
  });
});

describe('classifyGcpLifecycle — POSITIVE-evidence preemption (DOMAIN §4, design §3.1/§3.1a)', () => {
  const normalize = (body: unknown) => adapter.normalizeBatch([body])[0];

  it('the preemption allowlist is exactly [compute.instances.preempted] (the ONLY positive eviction trigger)', () => {
    expect([...GCP_PREEMPTION_METHODS]).toEqual(['compute.instances.preempted']);
  });

  it('compute.instances.preempted → evicted (the one positive spot-preemption path)', () => {
    expect(classifyGcpLifecycle(normalize(EVT_PREEMPTED), TOOL_SA)).toBe('evicted');
  });

  it('a stop BY the tool SA → tool-stopped; a stop by a human → externally-stopped (never collapsed)', () => {
    expect(classifyGcpLifecycle(normalize(EVT_TOOL_STOP), TOOL_SA)).toBe('tool-stopped');
    expect(classifyGcpLifecycle(normalize(EVT_EXTERNAL_STOP), TOOL_SA)).toBe('externally-stopped');
  });

  it('a tool-SA stop seen by an account whose tool SA differs → externally-stopped (principal comparison is exact)', () => {
    // The SAME event, but the bound account's tool SA is a different email → it is NOT our tool → external.
    expect(classifyGcpLifecycle(normalize(EVT_TOOL_STOP), 'other-sa@x.iam.gserviceaccount.com')).toBe('externally-stopped');
  });

  it('an AMBIGUOUS system stop (no caller, no preemption method) → unknown-platform-deallocate, NEVER evicted', () => {
    const kind = classifyGcpLifecycle(normalize(EVT_AMBIGUOUS_STOP), TOOL_SA);
    expect(kind).toBe('unknown-platform-deallocate');
    expect(kind).not.toBe('evicted'); // a bare stop is NEVER guessed as a preemption (positive-evidence rule)
  });

  it('start → started; delete → deleted; hostError → host-failure (each distinct, not folded into evicted)', () => {
    expect(classifyGcpLifecycle(normalize(EVT_START), TOOL_SA)).toBe('started');
    expect(classifyGcpLifecycle(normalize(EVT_DELETE), TOOL_SA)).toBe('deleted');
    expect(classifyGcpLifecycle(normalize(EVT_HOST_ERROR), TOOL_SA)).toBe('host-failure');
  });

  it('a malformed event classifies unknown (never evicted) — no positive evidence survives a malformed parse', () => {
    expect(classifyGcpLifecycle(normalize(EVT_TRAVERSAL_RESOURCE), TOOL_SA)).toBe('unknown');
  });

  it('every kind it produces is a member of the canonical LIFECYCLE_KINDS enum (no drift)', () => {
    const produced = [
      classifyGcpLifecycle(normalize(EVT_PREEMPTED), TOOL_SA),
      classifyGcpLifecycle(normalize(EVT_TOOL_STOP), TOOL_SA),
      classifyGcpLifecycle(normalize(EVT_EXTERNAL_STOP), HUMAN),
      classifyGcpLifecycle(normalize(EVT_AMBIGUOUS_STOP), TOOL_SA),
    ];
    for (const k of produced) expect(LIFECYCLE_KINDS).toContain(k);
  });
});
