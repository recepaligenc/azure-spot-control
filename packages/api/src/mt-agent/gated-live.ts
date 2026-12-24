/**
 * M9.1 — the GATE-D throwing stubs (design §6). These wrap the actions that MUTATE a real customer VM or mint a
 * LIVE cloud-attested credential — un-verifiable in this workspace (no `az`/`aws`/`gcloud`, per the
 * `no-azure-vm-mutations` memory). They EXIST so the seam is named + typed, but they FAIL LOUDLY rather than
 * silently no-op: a build behind GATE-B must never accidentally perform a live install / live mint. The owner
 * runs these against their cloud (GATE-D) after sign-off; the test suite asserts they throw.
 */

export class GateDError extends Error {
  constructor(action: string) {
    super(
      `GATE-D: "${action}" mutates a live customer VM / mints a live cloud-attested credential and is owner-run ` +
        `only — it cannot execute in this workspace (no cloud creds). Run it against your cloud after sign-off.`,
    );
    this.name = 'GateDError';
  }
}

/** ⛔ GATE-D — install the verified agent binary into a customer VM (cloud-init on create / VM Extension). */
export function installAgentIntoLiveVm(): never {
  throw new GateDError('install agent into live VM');
}

/** ⛔ GATE-D — mint a LIVE cloud-attested per-box credential (IMDS attested-data / instance-identity doc / TPM). */
export function issueLiveAttestedCredential(): never {
  throw new GateDError('issue live cloud-attested per-box credential');
}

/** ⛔ GATE-D — issue a live mTLS client certificate bound to the cloud instance identity. */
export function issueLiveMtlsCert(): never {
  throw new GateDError('issue live mTLS client certificate');
}
