/**
 * GCP Pub/Sub-wrapped Cloud-Audit-Log event fixtures (design §3.1 / §5.1). The real shape: a Pub/Sub PUSH envelope
 * `{ message: { data: <base64(LogEntry JSON)>, messageId, attributes }, subscription }`, where the LogEntry carries
 * `insertId`, `timestamp`, `protoPayload.{methodName,resourceName,authenticationInfo.principalEmail,status}`.
 * MOCKED — these drive the adapter's unit tests with no live GCP.
 */

export const GOOD_VM = '//compute.googleapis.com/projects/acme-prod/zones/us-central1-a/instances/dev-box-1';
export const TOOL_SA = 'spot-gatekeeper@acme-prod.iam.gserviceaccount.com';
export const HUMAN = 'alice@acme.example.com';
export const PUSH_SUBSCRIPTION = 'projects/acme-prod/subscriptions/spot-events-sub';

interface AuditLogParts {
  insertId?: string;
  methodName?: string;
  resourceName?: string;
  principalEmail?: string;
  timestamp?: string;
  statusMessage?: string;
}

/** Build a base64-encoded Cloud-Audit-Log LogEntry from parts. */
function encodeLogEntry(p: AuditLogParts): string {
  const entry = {
    insertId: p.insertId ?? 'log-insert-id-0001',
    logName: 'projects/acme-prod/logs/cloudaudit.googleapis.com%2Fsystem_event',
    timestamp: p.timestamp ?? '2026-06-29T12:00:00Z',
    resource: { type: 'gce_instance', labels: { instance_id: '123', zone: 'us-central1-a' } },
    protoPayload: {
      '@type': 'type.googleapis.com/google.cloud.audit.AuditLog',
      methodName: p.methodName ?? 'compute.instances.preempted',
      resourceName: p.resourceName ?? GOOD_VM,
      authenticationInfo: p.principalEmail !== undefined ? { principalEmail: p.principalEmail } : {},
      status: p.statusMessage ? { message: p.statusMessage } : {},
    },
  };
  return Buffer.from(JSON.stringify(entry), 'utf8').toString('base64');
}

/** Wrap an audit-log entry in a Pub/Sub push envelope. `messageId` is the TRANSPORT id (changes on redelivery). */
export function pubsubPush(p: AuditLogParts, messageId = 'pubsub-msg-aaa', subscription = PUSH_SUBSCRIPTION) {
  return { message: { data: encodeLogEntry(p), messageId, attributes: {} }, subscription };
}

/** A positive spot preemption (compute.instances.preempted). */
export const EVT_PREEMPTED = pubsubPush({ methodName: 'compute.instances.preempted', resourceName: GOOD_VM });

/** A stop performed BY the tool's own SA → tool-stopped. */
export const EVT_TOOL_STOP = pubsubPush({ methodName: 'compute.instances.stop', principalEmail: TOOL_SA });

/** A stop performed by a human/gcloud → externally-stopped. */
export const EVT_EXTERNAL_STOP = pubsubPush({ methodName: 'compute.instances.stop', principalEmail: HUMAN });

/** A start success → started (recovery). */
export const EVT_START = pubsubPush({ methodName: 'compute.instances.start', principalEmail: TOOL_SA });

/** A delete → deleted. */
export const EVT_DELETE = pubsubPush({ methodName: 'compute.instances.delete', principalEmail: HUMAN });

/** A host error → host-failure (NOT an eviction). */
export const EVT_HOST_ERROR = pubsubPush({ methodName: 'compute.instances.hostError' });

/** A system stop with NO caller and NO preemption method → unknown-platform-deallocate (needs-review, not evicted). */
export const EVT_AMBIGUOUS_STOP = pubsubPush({ methodName: 'compute.instances.stop', principalEmail: undefined });

/** Same insertId redelivered (Pub/Sub at-least-once) — different messageId, SAME insertId → must dedupe to one. */
export const EVT_REDELIVERED = pubsubPush(
  { methodName: 'compute.instances.preempted', resourceName: GOOD_VM, insertId: 'log-insert-id-0001' },
  'pubsub-msg-REDELIVERED', // different transport id
);

// ── Hostile / malformed bodies (G4) ──────────────────────────────────────────────────────────────────────────
export const EVT_TRAVERSAL_RESOURCE = pubsubPush({ resourceName: '../../etc/passwd' }); // bad grammar → malformed
export const EVT_SSRF_URL = pubsubPush({ resourceName: 'http://169.254.169.254/latest/meta-data' }); // never fetched
export const EVT_MISSING_INSERT_ID = pubsubPush({ insertId: '', resourceName: GOOD_VM }); // no dedupe seed → malformed

/** A raw JSON with a __proto__ key in the decoded log entry — must not pollute the prototype. */
export const EVT_PROTO_POLLUTION = (() => {
  const poisoned = JSON.stringify({
    insertId: 'x',
    timestamp: '2026-06-29T12:00:00Z',
    __proto__: { polluted: true },
    protoPayload: { methodName: 'compute.instances.preempted', resourceName: GOOD_VM },
  });
  return { message: { data: Buffer.from(poisoned, 'utf8').toString('base64'), messageId: 'm' }, subscription: PUSH_SUBSCRIPTION };
})();

export const EVT_GARBAGE_NOT_BASE64 = { message: { data: 'not%%%base64%%%json', messageId: 'm' }, subscription: PUSH_SUBSCRIPTION };
export const EVT_NO_MESSAGE = { subscription: PUSH_SUBSCRIPTION };
