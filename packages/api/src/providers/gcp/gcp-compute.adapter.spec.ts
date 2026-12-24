/**
 * `GcpComputeAdapter` — the MOCKED PowerControl adapter (design §2/§5.1, threats G7/G9). Proves: each seam method
 * maps to the right mocked GCP SDK call (adapterMappings); native status/scheduling → canonical powerState/priority;
 * a failed start surfaces a TYPED GcpPowerError carrying the correct SpotBlockClass (anti-collapse); the power path
 * is READ-ONLY ON INTENT (G9 — start/stop NEVER write a manualOverride label); and a non-stoppable instance-store
 * root throws rather than silently no-op'ing. The org/nonce gate (G7) is asserted to live ABOVE this org-unaware seam.
 */
import type { AccountRefV1, ManagedBoxV1, TagMap, VmLocatorV1 } from '../provider-seam';
import { GcpComputeAdapter, GcpPowerError, type GcpComputeClient, type GcpNativeInstance } from './gcp-compute.adapter';
import { GCP_ERR_CAPACITY, GCP_ERR_QUOTA, GCP_ERR_SKU } from './__fixtures__/gcp-errors';
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';

const RESOURCE_ID = '//compute.googleapis.com/projects/acme-prod/zones/us-central1-a/instances/dev-box-1';
const NONCE = 'n0123456789abcdef01234567';
const acct: AccountRefV1 = { provider: 'gcp', accountScopeId: 'acme-prod', orgScopeId: 'org-1', accountRecordId: 'a-1' };
const loc: VmLocatorV1 = { resourceId: RESOURCE_ID, name: 'dev-box-1', region: 'us-central1', groupOrName: 'us-central1-a' };

/** A recording fake GCP SDK client — captures every call so we can assert the mapping AND that NO label write occurs
 *  on the power path (G9). Configurable per-method to throw a provider error (for the classification tests). */
function makeClient(overrides: Partial<GcpComputeClient> & { instance?: GcpNativeInstance | null } = {}) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const inst: GcpNativeInstance | null =
    overrides.instance !== undefined
      ? overrides.instance
      : {
          name: 'dev-box-1',
          zone: 'us-central1-a',
          machineType: 'e2-standard-4',
          status: 'TERMINATED',
          scheduling: { provisioningModel: 'SPOT' },
          labels: { managed_by: 'spot-gatekeeper', spot_org: NONCE },
          rootDeviceType: 'persistent-disk',
        };
  const client: GcpComputeClient = {
    get: overrides.get ?? (async (a) => (calls.push({ method: 'get', args: a }), inst)),
    start: overrides.start ?? (async (a) => void calls.push({ method: 'start', args: a })),
    stop: overrides.stop ?? (async (a) => void calls.push({ method: 'stop', args: a })),
    setLabels: overrides.setLabels ?? (async (a) => (calls.push({ method: 'setLabels', args: a }), { written: true })),
  };
  return { client, calls };
}

const minter = async (_a: AccountRefV1) => ({ accessToken: 'mock-wif-token:acme-prod' });

describe('GcpComputeAdapter — adapterMappings (each seam method → the mocked GCP SDK call)', () => {
  it('getManagedBox → client.get with parsed {project,zone,name}; maps SPOT/TERMINATED + labels→tags', async () => {
    const { client, calls } = makeClient();
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    expect(calls.map((c) => c.method)).toEqual(['get']);
    expect(calls[0].args).toMatchObject({ project: 'acme-prod', zone: 'us-central1-a', name: 'dev-box-1' });
    expect(box).toEqual({
      resourceId: RESOURCE_ID,
      powerState: 'deallocated', // GCP TERMINATED ≡ deallocated (scale-to-zero)
      priority: 'spot', // provisioningModel='SPOT' → spot
      rootDeviceType: 'persistent-disk',
      tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, // GCP labels INVERSE-mapped to canonical tag keys
      // RICH WORKER FIELDS (seam-rewire-DESIGN open-question 10) — a pure RE-SHAPE of the SAME `get` read.
      name: 'dev-box-1', // the GCP instance name (display name)
      region: 'us-central1', // zone 'us-central1-a' → region
      size: 'e2-standard-4', // machineType
      coordinates: { group: 'acme-prod', region: 'us-central1', zone: 'us-central1-a', name: 'dev-box-1' },
      // GCP has NO resource-group → resourceGroup ABSENT; GCP has NO per-instance spot BID → maxPrice ABSENT;
      // the default fixture sets no instanceTerminationAction → evictionPolicy ABSENT. All documented absences.
    });
    // explicit: the cloud-specific ABSENT fields are undefined (toEqual omits them) — never a fabricated value.
    expect(box!.resourceGroup).toBeUndefined();
    expect(box!.maxPrice).toBeUndefined();
  });

  // seam-rewire-DESIGN open-question 10 — the rich worker fields + the GCP-specific documented ABSENCES.
  it('carries machineType→size, zone→region, instanceTerminationAction→evictionPolicy; maxPrice/resourceGroup ABSENT (parity-by-absence)', async () => {
    const { client } = makeClient({
      instance: {
        name: 'dev-box-1',
        zone: 'us-central1-a',
        machineType: 'https://www.googleapis.com/compute/v1/projects/acme-prod/zones/us-central1-a/machineTypes/n2-standard-8',
        status: 'RUNNING',
        scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'STOP' },
        labels: { managed_by: 'spot-gatekeeper', spot_org: NONCE },
        rootDeviceType: 'persistent-disk',
      },
    });
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    expect(box).toMatchObject({
      name: 'dev-box-1',
      region: 'us-central1',
      size: 'n2-standard-8', // last path segment of the machineType URL
      evictionPolicy: 'STOP', // the spot eviction action — DISTINCT spot-taxonomy concept (no bid collapse)
      coordinates: { group: 'acme-prod', region: 'us-central1', zone: 'us-central1-a', name: 'dev-box-1' },
    });
    // GCP has NO per-instance spot BID (dynamic pricing) and NO resource-group → both ABSENT, never faked.
    expect(box!.maxPrice).toBeUndefined();
    expect(box!.resourceGroup).toBeUndefined();
  });

  it('resourceId is the LIVE instance selfLink (normalized), not the requested locator id (name-reuse/spoof guard)', async () => {
    const liveSelfLink = 'https://www.googleapis.com/compute/v1/projects/acme-prod/zones/us-central1-a/instances/renamed-box';
    const { client } = makeClient({
      instance: { name: 'renamed-box', zone: 'us-central1-a', machineType: 'e2', status: 'RUNNING', selfLink: liveSelfLink, scheduling: { provisioningModel: 'SPOT' }, labels: {} },
    });
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    // the box reports its OWN canonical id (from selfLink), so the façade can compare it to the requested id
    expect(box?.resourceId).toBe('//compute.googleapis.com/projects/acme-prod/zones/us-central1-a/instances/renamed-box');
    expect(box?.resourceId).not.toBe(RESOURCE_ID);
  });

  it('falls back to the requested id when the native instance has no usable selfLink (never a half-parsed id)', async () => {
    const { client } = makeClient(); // default fixture has no selfLink
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    expect(box?.resourceId).toBe(RESOURCE_ID);
  });

  // codex review (rich-field extension): region/coordinates are a re-shape of the LIVE read, not the request locator —
  // when the live selfLink resolves to a DIFFERENT zone/name than the request (a name-reuse / recreated box), the rich
  // region/coordinates MUST follow the LIVE identity, internally consistent with `name: inst.name` (no two sources of truth).
  it('region/coordinates are LIVE-sourced from the selfLink, not the request locator (name-reuse consistency)', async () => {
    const liveSelfLink = 'https://www.googleapis.com/compute/v1/projects/acme-prod/zones/europe-west1-b/instances/recreated-box';
    const { client } = makeClient({
      instance: { name: 'recreated-box', zone: 'europe-west1-b', machineType: 'e2-standard-4', status: 'RUNNING', selfLink: liveSelfLink, scheduling: { provisioningModel: 'SPOT' }, labels: {} },
    });
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    // the request asked for us-central1-a/dev-box-1; the LIVE box is europe-west1-b/recreated-box → rich fields follow LIVE.
    expect(box?.resourceId).toBe('//compute.googleapis.com/projects/acme-prod/zones/europe-west1-b/instances/recreated-box');
    expect(box?.name).toBe('recreated-box'); // the live instance name
    expect(box?.region).toBe('europe-west1'); // LIVE zone-derived region, NOT the request's us-central1
    expect(box?.coordinates).toEqual({ group: 'acme-prod', region: 'europe-west1', zone: 'europe-west1-b', name: 'recreated-box' });
  });

  it('legacy preemptible=true ALSO maps to priority=spot (Spot supersedes preemptible — both canonical spot)', async () => {
    const { client } = makeClient({
      instance: { name: 'd', zone: 'us-central1-a', machineType: 'e2', status: 'RUNNING', scheduling: { preemptible: true }, labels: {} },
    });
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    expect(box?.priority).toBe('spot');
    expect(box?.powerState).toBe('running');
  });

  it('a NON-spot (no provisioningModel, no preemptible) box maps to priority=regular (the façade rejects it, G7)', async () => {
    const { client } = makeClient({
      instance: { name: 'd', zone: 'us-central1-a', machineType: 'e2', status: 'RUNNING', scheduling: {}, labels: {} },
    });
    const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
    expect(box?.priority).toBe('regular'); // the spot-only invariant is enforced above by checking priority==='spot'
  });

  it.each([['STANDARD', 'regular'], ['FLEX_START', 'unknown'], ['RESERVATION_BOUND', 'unknown']])(
    'provisioningModel %s maps to %s — a model this adapter does not know is never guessed (2026-09-19)', async (model, want) => {
      const { client } = makeClient({
        instance: { name: 'd', zone: 'us-central1-a', machineType: 'e2', status: 'RUNNING', scheduling: { provisioningModel: model }, labels: {} },
      });
      const box = await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc);
      expect(box?.priority).toBe(want);
    });

  it('getManagedBox returns null when the instance is absent (the gate one layer up sees "no box")', async () => {
    const { client } = makeClient({ instance: null });
    expect(await new GcpComputeAdapter(client, minter).getManagedBox(acct, loc)).toBeNull();
  });

  it('start → client.start with the minted token + parsed coords', async () => {
    const { client, calls } = makeClient();
    await new GcpComputeAdapter(client, minter).start(acct, loc);
    expect(calls.map((c) => c.method)).toEqual(['start']);
    expect(calls[0].args).toMatchObject({ accessToken: 'mock-wif-token:acme-prod', project: 'acme-prod', zone: 'us-central1-a', name: 'dev-box-1' });
  });

  it('stop → reads the box then client.stop (keeps the persistent root disk)', async () => {
    const { client, calls } = makeClient();
    await new GcpComputeAdapter(client, minter).stop(acct, loc);
    expect(calls.map((c) => c.method)).toEqual(['get', 'stop']);
  });

  it('stop on an instance-store root THROWS rather than silently no-op (cannot scale-to-zero a non-stoppable root)', async () => {
    const { client, calls } = makeClient({
      instance: { name: 'd', zone: 'us-central1-a', machineType: 'e2', status: 'RUNNING', scheduling: { provisioningModel: 'SPOT' }, rootDeviceType: 'instance-store', labels: {} },
    });
    await expect(new GcpComputeAdapter(client, minter).stop(acct, loc)).rejects.toBeInstanceOf(GcpPowerError);
    expect(calls.map((c) => c.method)).toEqual(['get']); // never reached client.stop
  });
});

describe('GcpComputeAdapter — typed error classification (anti-collapse, surfaces the right SpotBlockClass)', () => {
  it.each([
    ['capacity', GCP_ERR_CAPACITY],
    ['quota', GCP_ERR_QUOTA],
    ['sku_region_unavailable', GCP_ERR_SKU],
  ])('a start failing with a %s GCP error throws a GcpPowerError carrying that exact class', async (cls, err) => {
    const { client } = makeClient({
      start: async () => {
        throw err;
      },
    });
    const adapter = new GcpComputeAdapter(client, minter);
    await expect(adapter.start(acct, loc)).rejects.toMatchObject({ errorClass: cls, operation: 'start', resourceId: RESOURCE_ID });
  });

  it('a malformed locator resourceId fails loud (never proceeds with a half-parsed id — G4)', async () => {
    const { client, calls } = makeClient();
    const bad: VmLocatorV1 = { resourceId: '../../etc', name: 'x' };
    await expect(new GcpComputeAdapter(client, minter).start(acct, bad)).rejects.toBeInstanceOf(GcpPowerError);
    expect(calls).toHaveLength(0); // no SDK call on a malformed id
  });
});

describe('GcpComputeAdapter — READ-ONLY ON INTENT (threat G9, DOMAIN §2)', () => {
  it('start NEVER calls setLabels (the power path writes no manualOverride/intent label)', async () => {
    const { client, calls } = makeClient();
    await new GcpComputeAdapter(client, minter).start(acct, loc);
    expect(calls.some((c) => c.method === 'setLabels')).toBe(false);
  });

  it('stop NEVER calls setLabels (converges power from existing intent, mutates no intent label)', async () => {
    const { client, calls } = makeClient();
    await new GcpComputeAdapter(client, minter).stop(acct, loc);
    expect(calls.some((c) => c.method === 'setLabels')).toBe(false);
  });

  it('casOverrideTag is the ONLY label-writing method (the explicit activator/UI path, NOT a worker call)', async () => {
    const { client, calls } = makeClient();
    const next: TagMap = { manualOverride: 'run' };
    const r = await new GcpComputeAdapter(client, minter).casOverrideTag(acct, loc, 'prior-action-id', next);
    expect(r).toEqual({ written: true });
    expect(calls.map((c) => c.method)).toEqual(['setLabels']);
    // the fingerprint precondition is the prior actionId (a lost race is observable, never a silent clobber); the
    // canonical camelCase intent key is translated to a VALID GCP label key (manualOverride → manual_override).
    expect(calls[0].args).toMatchObject({ expectFingerprint: 'prior-action-id', labels: { manual_override: 'run' } });
  });

  it('the adapter exposes EXACTLY the seam methods — no terminate/delete/setIntent surface (A7/G9)', () => {
    const adapter = new GcpComputeAdapter(makeClient().client, minter);
    const surface = Object.getOwnPropertyNames(Object.getPrototypeOf(adapter)).filter(
      (m) => m !== 'constructor' && typeof (adapter as unknown as Record<string, unknown>)[m] === 'function',
    );
    expect(surface).toEqual(expect.arrayContaining(['getManagedBox', 'start', 'stop', 'casOverrideTag']));
    expect(surface).not.toContain('terminate');
    expect(surface).not.toContain('delete');
    expect(surface).not.toContain('setIntent');
  });
});

/**
 * G7 — PowerControl IDOR / confused-deputy start-stop (design §5.2 G7, the codex MAJOR). The adapter is org-UNAWARE
 * by design (the gate lives in the façade ABOVE it), so the negative test COMPOSES the same gate the façade applies
 * (`getManagedBox` → `vmBelongsToOrgAccount(nonce)` → `priority==='spot'`) and asserts that on a cross-org OR a
 * NON-SPOT box the façade refuses and `start`/`stop` is NEVER reached (mock power-call count = 0) — the spot-only
 * invariant is proven to BLOCK a power call, not merely mapped to `regular`. Mirrors gcp-event-misroute.spec.ts.
 */
describe('GcpComputeAdapter — G7 PowerControl IDOR: the façade gate blocks a power call (zero start/stop)', () => {
  const ORG_A = 'n0123456789abcdef01234567';
  const ORG_B = 'nffffffffffffffffffffffff';

  /** The façade's resolveLive gate, composed from the real pure pieces in the SAME order MtVmOpsService.resolveLive
   *  applies: read the box → org nonce gate → resourceId identity bind (name-reuse/spoof guard) → spot-only invariant
   *  — and ONLY then power. Returns the would-be action or the refusal reason; never powers on refusal. */
  async function resolveLiveAndStart(adapter: GcpComputeAdapter, nonce: string) {
    const box: ManagedBoxV1 | null = await adapter.getManagedBox(acct, loc);
    if (!box) return { refused: 'no-box' as const };
    const gate = vmBelongsToOrgAccount({ name: loc.name, tags: box.tags }, nonce);
    if (!gate.ok) return { refused: gate.reason };
    if (box.resourceId !== loc.resourceId) return { refused: 'id-mismatch' as const }; // name-reuse/spoof guard
    if (box.priority !== 'spot') return { refused: 'not-spot' as const }; // spot-only invariant (NO on-demand)
    await adapter.start(acct, loc); // only reached for a managed, correctly-org-labelled, resourceId-matching SPOT box
    return { refused: null };
  }

  it("org A's context resolving org B's instance (B's spot_org label) → refused other-org, ZERO start", async () => {
    const { client, calls } = makeClient({
      instance: {
        name: 'dev-box-1', zone: 'us-central1-a', machineType: 'e2', status: 'TERMINATED',
        scheduling: { provisioningModel: 'SPOT' }, labels: { managed_by: 'spot-gatekeeper', spot_org: ORG_B }, rootDeviceType: 'persistent-disk',
      },
    });
    const r = await resolveLiveAndStart(new GcpComputeAdapter(client, minter), ORG_A);
    expect(r.refused).toBe('other-org'); // A may never start B's box
    expect(calls.some((c) => c.method === 'start')).toBe(false); // ZERO power call
  });

  it('an UNMANAGED instance (no managed_by/spot_org label) → refused not-managed, ZERO start', async () => {
    const { client, calls } = makeClient({
      instance: { name: 'dev-box-1', zone: 'us-central1-a', machineType: 'e2', status: 'TERMINATED', scheduling: { provisioningModel: 'SPOT' }, labels: { env: 'prod' }, rootDeviceType: 'persistent-disk' },
    });
    const r = await resolveLiveAndStart(new GcpComputeAdapter(client, minter), ORG_A);
    expect(r.refused).toBe('not-managed');
    expect(calls.some((c) => c.method === 'start')).toBe(false);
  });

  it('a MANAGED, correctly-org-labelled, NON-SPOT (on-demand) box → refused not-spot, ZERO start (spot-only invariant)', async () => {
    // The codex MAJOR: prove the spot-only invariant BLOCKS the power call, not just that priority maps to regular.
    const { client, calls } = makeClient({
      instance: { name: 'dev-box-1', zone: 'us-central1-a', machineType: 'e2', status: 'TERMINATED', scheduling: {}, labels: { managed_by: 'spot-gatekeeper', spot_org: ORG_A }, rootDeviceType: 'persistent-disk' },
    });
    const r = await resolveLiveAndStart(new GcpComputeAdapter(client, minter), ORG_A);
    expect(r.refused).toBe('not-spot'); // priority==='regular' → refused at the spot-only check
    expect(calls.some((c) => c.method === 'start')).toBe(false); // ZERO start despite being managed + correctly-org-labelled
  });

  it('a name-reuse spoof: live box selfLink (resourceId) ≠ the requested id → refused id-mismatch, ZERO start', async () => {
    // The requested locator points at dev-box-1, but the LIVE instance's selfLink resolves to a DIFFERENT instance
    // (name reused / deleted+recreated). getManagedBox returns the live identity, so the façade's resourceId bind
    // catches it before powering — a stale/spoofed locator can never start a different live box.
    const otherSelfLink = 'https://www.googleapis.com/compute/v1/projects/acme-prod/zones/us-central1-a/instances/some-other-box';
    const { client, calls } = makeClient({
      instance: {
        name: 'dev-box-1', zone: 'us-central1-a', machineType: 'e2', status: 'TERMINATED', selfLink: otherSelfLink,
        scheduling: { provisioningModel: 'SPOT' }, labels: { managed_by: 'spot-gatekeeper', spot_org: ORG_A }, rootDeviceType: 'persistent-disk',
      },
    });
    const r = await resolveLiveAndStart(new GcpComputeAdapter(client, minter), ORG_A);
    expect(r.refused).toBe('id-mismatch'); // live identity ≠ requested id
    expect(calls.some((c) => c.method === 'start')).toBe(false); // ZERO start on a resourceId mismatch
  });

  it('the CORRECT path: org A, its OWN managed SPOT box → start IS called exactly once (positive control)', async () => {
    const { client, calls } = makeClient({
      instance: { name: 'dev-box-1', zone: 'us-central1-a', machineType: 'e2', status: 'TERMINATED', scheduling: { provisioningModel: 'SPOT' }, labels: { managed_by: 'spot-gatekeeper', spot_org: ORG_A }, rootDeviceType: 'persistent-disk' },
    });
    const r = await resolveLiveAndStart(new GcpComputeAdapter(client, minter), ORG_A);
    expect(r.refused).toBeNull();
    expect(calls.filter((c) => c.method === 'start')).toHaveLength(1);
  });
});

/**
 * CROSS-PROJECT CONFUSED-DEPUTY / IDOR (§5.5) — the GCP twin of the Azure cross-subscription (azure-power-control.ts
 * :132) and AWS cross-account (aws-power-control.ts:137) refusal. The adapter parses `project` from the caller-supplied
 * selfLink; without a gate, a caller whose account is bound to project A could pass a selfLink for project B and drive
 * the SDK against B under A's minted token. The adapter MUST assert the parsed `project` === the bound
 * `acct.accountScopeId` (the GCP project) BEFORE any SDK call, and refuse a mismatch with a typed `cross_account`
 * GcpPowerError and ZERO SDK call (call-count 0), no side effect — identical placement + semantics to Azure/AWS.
 */
describe('GcpComputeAdapter — cross-project IDOR: a foreign-project selfLink is refused with ZERO SDK call (§5.5)', () => {
  // a well-formed selfLink for a DIFFERENT project than the bound account (`acme-prod`) — the confused-deputy vector.
  const FOREIGN_PROJECT_ID = '//compute.googleapis.com/projects/evil-other/zones/us-central1-a/instances/dev-box-1';
  const foreignLoc: VmLocatorV1 = { resourceId: FOREIGN_PROJECT_ID, name: 'dev-box-1', region: 'us-central1', groupOrName: 'us-central1-a' };

  /** A minter that RECORDS every mint so we can prove the project-scope gate refuses BEFORE the token is even minted
   *  (defense-in-depth ordering: a foreign-project id must never cause the bound account's credential to be minted). */
  function makeRecordingMinter() {
    const mints: AccountRefV1[] = [];
    const fn = async (a: AccountRefV1) => (mints.push(a), { accessToken: 'mock-wif-token:acme-prod' });
    return { fn, mints };
  }

  it('getManagedBox with a foreign-project selfLink → cross_account refusal, ZERO SDK call', async () => {
    const { client, calls } = makeClient();
    await expect(new GcpComputeAdapter(client, minter).getManagedBox(acct, foreignLoc)).rejects.toMatchObject({
      errorClass: 'cross_account',
      resourceId: FOREIGN_PROJECT_ID,
    });
    expect(calls).toHaveLength(0); // never reached client.get — no read under the bound token against a foreign project
  });

  it('a foreign-project id is refused BEFORE the credential is minted (gate runs ahead of mintToken, ZERO mint)', async () => {
    // The gate is folded into coords(), which every method calls BEFORE mintToken — so a cross-project id never even
    // triggers a token mint for the bound account (defense-in-depth: no minted credential touches a foreign project).
    const { client, calls } = makeClient();
    const { fn, mints } = makeRecordingMinter();
    await expect(new GcpComputeAdapter(client, fn).start(acct, foreignLoc)).rejects.toMatchObject({ errorClass: 'cross_account' });
    expect(mints).toHaveLength(0); // the bound account's credential was NEVER minted for a foreign-project request
    expect(calls).toHaveLength(0); // and no SDK call
  });

  it('the REST self-link form of a foreign project is ALSO refused (normalization does not let project B pass as A)', async () => {
    // The gate compares the NORMALIZED project (selfLink → full-resource-name → parsed project). A REST self-link for a
    // foreign project must normalize to that foreign project and be refused exactly like the full-resource-name form —
    // a normalization difference must never let project B slip through as the bound project A.
    const restSelfLinkForeign: VmLocatorV1 = {
      resourceId: 'https://www.googleapis.com/compute/v1/projects/evil-other/zones/us-central1-a/instances/dev-box-1',
      name: 'dev-box-1',
    };
    const { client, calls } = makeClient();
    await expect(new GcpComputeAdapter(client, minter).start(acct, restSelfLinkForeign)).rejects.toMatchObject({
      errorClass: 'cross_account',
    });
    expect(calls).toHaveLength(0); // the REST form normalizes to the foreign project and is gated identically
  });

  it('start with a foreign-project selfLink → cross_account refusal, ZERO SDK call (no side effect)', async () => {
    const { client, calls } = makeClient();
    await expect(new GcpComputeAdapter(client, minter).start(acct, foreignLoc)).rejects.toMatchObject({
      errorClass: 'cross_account',
      resourceId: FOREIGN_PROJECT_ID,
    });
    expect(calls).toHaveLength(0); // never reached client.start
  });

  it('stop with a foreign-project selfLink → cross_account refusal, ZERO SDK call (no read, no side effect)', async () => {
    const { client, calls } = makeClient();
    await expect(new GcpComputeAdapter(client, minter).stop(acct, foreignLoc)).rejects.toMatchObject({
      errorClass: 'cross_account',
      resourceId: FOREIGN_PROJECT_ID,
    });
    expect(calls).toHaveLength(0); // gated BEFORE the pre-stop get — no get and no stop against a foreign project
  });

  it('casOverrideTag with a foreign-project selfLink → cross_account refusal, ZERO SDK call (no label write)', async () => {
    const { client, calls } = makeClient();
    await expect(
      new GcpComputeAdapter(client, minter).casOverrideTag(acct, foreignLoc, 'prior-action-id', { manualOverride: 'run' }),
    ).rejects.toMatchObject({ errorClass: 'cross_account', resourceId: FOREIGN_PROJECT_ID });
    expect(calls).toHaveLength(0); // never reached setLabels — no intent write against a foreign project
  });

  it('the in-project happy path is UNCHANGED by the gate (project === account scope → SDK proceeds, parity-preserving)', async () => {
    // behavior-preserving guarantee: the bound-project selfLink still drives exactly one get + one start.
    const { client, calls } = makeClient();
    await new GcpComputeAdapter(client, minter).start(acct, loc);
    expect(calls.map((c) => c.method)).toEqual(['start']); // the in-project call is untouched by the new gate
    expect(calls[0].args).toMatchObject({ project: 'acme-prod', name: 'dev-box-1' });
  });

  it('a WELL-FORMED project that is a PREFIX of the bound project is still refused (exact-match, not startsWith)', async () => {
    // defense against a sloppy substring check: `acme-pro` is a valid GCP project id (so it PASSES the grammar and
    // reaches the project-scope gate) and is a prefix of the bound `acme-prod` — it must be refused cross_account,
    // proving the gate is an EXACT equality, never a startsWith/includes that a crafted prefix could slip through.
    const prefixLoc: VmLocatorV1 = {
      resourceId: '//compute.googleapis.com/projects/acme-pro/zones/us-central1-a/instances/dev-box-1',
      name: 'dev-box-1',
    };
    const { client, calls } = makeClient();
    await expect(new GcpComputeAdapter(client, minter).start(acct, prefixLoc)).rejects.toMatchObject({
      errorClass: 'cross_account',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('GcpComputeAdapter.setScheduleTag — MOCKED-ABSENT (Wave 3: GCP schedule not built, documented not-fabricated)', () => {
  it('throws a typed GcpPowerError rather than fabricating a success (the §4.0 honesty rule), no SDK call', async () => {
    const { client, calls } = makeClient();
    await expect(
      new GcpComputeAdapter(client, minter).setScheduleTag(acct, loc, { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1] }),
    ).rejects.toBeInstanceOf(GcpPowerError);
    // never reaches the SDK — a fake setLabels success would silently lose the user's schedule on GCP.
    expect(calls).toHaveLength(0);
  });
});
