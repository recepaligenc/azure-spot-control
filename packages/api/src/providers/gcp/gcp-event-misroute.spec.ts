/**
 * Threat G2 — cross-org / IDOR via event misroute (design §5.2). A GCP event naming ANOTHER org's (or another
 * project's) instance must NEVER write that org's VM. The GCP adapter's contribution to the M5 defense-in-depth is
 * proven here by COMPOSING the real adapter pieces (no live pipeline): the normalized event's project must equal the
 * source's bound project (else SUB_MISMATCH), and the instance's translated labels must pass the org nonce-gate
 * (else `rejected:not-managed`). Both are asserted to FAIL CLOSED with NO write — the write org is derived from the
 * source binding, NEVER from the payload.
 */
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import { GcpEventAdapter } from './gcp-event-adapter';
import { gcpLabelsToCanonicalTags } from './gcp-locator';
import { gcpSourceBindingMatches, type GcpPushPin } from './gcp-ingest-auth';
import { pubsubPush } from './__fixtures__/gcp-events';

const adapter = new GcpEventAdapter();
const ORG_A_NONCE = 'n0123456789abcdef01234567';
const ORG_B_NONCE = 'nffffffffffffffffffffffff';

// Org A's source is bound to project A's subscription; the write org is derived from THIS binding, not the payload.
const SOURCE_A: GcpPushPin = {
  audience: 'https://vendor.example/ingest/gcp/ep_A',
  pushServiceAccountEmail: 'push-sa@org-a-proj.iam.gserviceaccount.com',
  expectedSubscription: 'projects/org-a-proj/subscriptions/spot-events',
};

const ORG_A_VM = '//compute.googleapis.com/projects/org-a-proj/zones/us-central1-a/instances/a-box';
const ORG_B_VM = '//compute.googleapis.com/projects/org-b-proj/zones/us-central1-a/instances/b-box';

describe('G2 — cross-org event misroute is rejected, nothing written to either org', () => {
  it('a push whose envelope subscription ≠ the source binding → SUB_MISMATCH (write org from binding, not payload)', () => {
    // The body claims org-B's subscription but arrives at org-A's source → the source-binding check fails closed.
    const body = { ...pubsubPush({ resourceName: ORG_A_VM }), subscription: 'projects/org-b-proj/subscriptions/evil' };
    expect(gcpSourceBindingMatches(SOURCE_A, body)).toBe(false);
  });

  it("org A's source carrying org B's instance → the nonce gate (on translated labels) rejects not-managed", () => {
    // The event names org B's VM, but it is being reconciled under org A's account (nonce A). Even if the labels
    // were org B's, A's nonce gate must reject it — A may never write B's VM.
    const [ev] = adapter.normalizeBatch([pubsubPush({ resourceName: ORG_B_VM })]);
    expect(ev.malformed).toBeUndefined();
    expect(ev.subscriptionId).toBe('org-b-proj'); // the payload's project (NOT trusted as the write org)

    // The live re-read under A's creds returns B's labels; A's nonce gate fails closed.
    const bLabels = gcpLabelsToCanonicalTags({ managed_by: 'spot-gatekeeper', spot_org: ORG_B_NONCE });
    const gate = vmBelongsToOrgAccount({ name: 'b-box', tags: bLabels }, ORG_A_NONCE);
    expect(gate).toEqual({ ok: false, reason: 'other-org' }); // A's nonce ≠ B's spot_org → rejected, no write
  });

  it('an UNMANAGED instance (no managed_by/spot_org label) → not-managed, never written', () => {
    const noLabels = gcpLabelsToCanonicalTags({ env: 'prod' });
    expect(vmBelongsToOrgAccount({ name: 'x', tags: noLabels }, ORG_A_NONCE)).toEqual({ ok: false, reason: 'not-managed' });
  });

  it('the CORRECT path: org A reading its OWN, correctly-labelled VM passes the gate (positive control)', () => {
    const aLabels = gcpLabelsToCanonicalTags({ managed_by: 'spot-gatekeeper', spot_org: ORG_A_NONCE });
    expect(vmBelongsToOrgAccount({ name: 'a-box', tags: aLabels }, ORG_A_NONCE)).toEqual({ ok: true, reason: 'ok' });
  });
});
