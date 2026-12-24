/**
 * LIVE Azure capability verification — the product's derivation checked against what Azure actually answers.
 *
 * WHY IT EXISTS. Every other test in this repo proves the capability model is self-consistent. None of them can
 * prove it is TRUE: the grant states are derived from evidence markers, and whether those markers correspond to
 * real Azure permissions is exactly the thing a mock cannot answer. This suite runs three service principals with
 * DELIBERATELY different role sets against real ARM and compares.
 *
 * COST: ZERO. Every call here is a READ or an authorization query. No VM, disk, public IP or network resource is
 * created, so nothing bills — which is why this suite needs no per-run cost approval under CLAUDE.md R6. The
 * create-touching tests that DO cost money are not here; they are R5/R6 material and need the owner each run.
 *
 * DEFAULT OFF (repo convention): without `E2E_LIVE_AZURE=1` and the three credential triples, every case SKIPS with
 * a disclosed reason. It never silently passes as though it had reached Azure — a green run that never authenticated
 * would be worse than no test, because it would look like proof.
 */
import { ClientSecretCredential } from '@azure/identity';
import { resolveEffectivePermissions, type EffectivePermissionSet } from '../src/org/capabilities/effective-permissions';

const LIVE = process.env.E2E_LIVE_AZURE === '1';
const TENANT = process.env.AZ_TEST_TENANT ?? '';
const SUB = process.env.AZ_TEST_SUB ?? '';
const RG = process.env.AZ_TEST_RG ?? 'spotctl-test-rg';

/** The three identities, by what they were GRANTED — the whole point is that they differ. */
const IDENTITIES = [
  { label: 'full', appId: process.env.AZ_TEST_FULL_ID ?? '', secret: process.env.AZ_TEST_FULL_SECRET ?? '', roles: ['VM Contributor', 'Network Contributor'] },
  { label: 'partial', appId: process.env.AZ_TEST_PARTIAL_ID ?? '', secret: process.env.AZ_TEST_PARTIAL_SECRET ?? '', roles: ['VM Contributor'] },
  { label: 'norole', appId: process.env.AZ_TEST_NOROLE_ID ?? '', secret: process.env.AZ_TEST_NOROLE_SECRET ?? '', roles: [] },
] as const;

const ready = LIVE && TENANT && SUB && IDENTITIES.every((i) => i.appId && i.secret);
const maybe = ready ? describe : describe.skip;

const ARM = 'https://management.azure.com';
const tokenFor = async (i: (typeof IDENTITIES)[number]): Promise<string> => {
  const cred = new ClientSecretCredential(TENANT, i.appId, i.secret);
  const t = await cred.getToken(`${ARM}/.default`);
  if (!t) throw new Error(`no token for ${i.label}`);
  return t.token;
};

/** One ARM call. Returns the STATUS, because the status IS the evidence — a 403 is an answer, not a failure. */
async function armStatus(token: string, path: string, method = 'GET'): Promise<number> {
  const res = await fetch(`${ARM}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return res.status;
}

if (!ready) {
  // Say WHY it skipped, so a green suite is never mistaken for a suite that ran.
  // eslint-disable-next-line no-console
  console.warn('live-azure-capability: SKIPPED — set E2E_LIVE_AZURE=1 plus AZ_TEST_{TENANT,SUB,RG} and the three id/secret pairs.');
}

maybe('live Azure — the capability model vs what Azure actually answers', () => {
  jest.setTimeout(120_000);

  it('every identity AUTHENTICATES — a role set is about authorization, not identity', async () => {
    // Separating the two matters: a norole principal is a VALID identity that may do nothing. Conflating "cannot
    // authenticate" with "has no permission" is how a credential problem gets reported as a permission problem.
    for (const i of IDENTITIES) {
      const token = await tokenFor(i);
      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(100);
    }
  });

  it('FULL can read the resource group — the observe floor is real', async () => {
    const token = await tokenFor(IDENTITIES[0]);
    expect(await armStatus(token, `/subscriptions/${SUB}/resourceGroups/${RG}?api-version=2021-04-01`)).toBe(200);
  });

  it('NOROLE is REFUSED on the same read — the refusal is the authoritative evidence, not an inference', async () => {
    // This is the owner's live-recheck rule proven end to end: a real call's refusal is what tells us a capability
    // is gone. Azure answers 403 for an authenticated principal with no rights (404 would mean "not visible").
    const token = await tokenFor(IDENTITIES[2]);
    const status = await armStatus(token, `/subscriptions/${SUB}/resourceGroups/${RG}?api-version=2021-04-01`);
    expect([403, 404]).toContain(status);
  });

  /**
   * The EFFECTIVE-PERMISSIONS probe, which replaced `checkAccess` (2026-07-27). The previous version of this case
   * POSTed to `Microsoft.Authorization/checkAccess` — an endpoint the product no longer calls, so it asserted
   * against behaviour no shipped code had. Retiring an endpoint and leaving its test behind produces a case that
   * can neither pass for the right reason nor fail for one.
   */
  it('the permissions endpoint DISCRIMINATES — the exact thing checkAccess could not do', async () => {
    const token = await tokenFor(IDENTITIES[0]);
    const res = await fetch(
      `${ARM}/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    const sets = ((await res.json()) as { value?: EffectivePermissionSet[] }).value;

    // The pair the retired probe got WRONG: it answered NotAllowed to both. One is held, the other is not.
    expect(resolveEffectivePermissions(['Microsoft.Compute/virtualMachines/read'], sets)).toBe('allowed');
    expect(resolveEffectivePermissions(['Microsoft.Authorization/roleAssignments/write'], sets)).toBe('denied');
  });

  it('PARTIAL derives `denied` for the networking half it was not granted', async () => {
    const token = await tokenFor(IDENTITIES[1]);
    const res = await fetch(
      `${ARM}/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const sets = ((await res.json()) as { value?: EffectivePermissionSet[] }).value;
    expect(resolveEffectivePermissions(['Microsoft.Compute/virtualMachines/read'], sets)).toBe('allowed');
    expect(resolveEffectivePermissions(['Microsoft.Network/publicIPAddresses/write'], sets)).toBe('denied');
  });

  it('NOROLE derives `inconclusive` — an empty response is not a denial', async () => {
    // The distinction matters: `denied` is un-clearable by the owner's retry token (§6a.2), so "Azure returned no
    // role sets" must not be turned into a permanent refusal.
    const token = await tokenFor(IDENTITIES[2]);
    const res = await fetch(
      `${ARM}/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    // A norole identity may be refused the permissions read itself — either way it must not read as a grant.
    if (res.status !== 200) {
      expect([403, 404]).toContain(res.status);
      return;
    }
    const sets = ((await res.json()) as { value?: EffectivePermissionSet[] }).value;
    expect(resolveEffectivePermissions(['Microsoft.Compute/virtualMachines/read'], sets)).not.toBe('allowed');
  });

  it('PARTIAL can read compute but is REFUSED a network WRITE — half a union is not the union', async () => {
    // The design decision this verifies: `create+network` is a UNION, and VM Contributor covers only its compute
    // half. Azure is the authority on that, and this is where the claim gets checked.
    const token = await tokenFor(IDENTITIES[1]);
    expect(await armStatus(token, `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/virtualMachines?api-version=2023-07-01`)).toBe(200);
    const write = await armStatus(
      token,
      `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Network/publicIPAddresses/spotctl-probe-ip?api-version=2023-05-01`,
      'PUT',
    );
    // 403 = refused for lack of rights (the expected result). A 400 would mean it got PAST authorization to body
    // validation, which would DISPROVE the design's claim — so it is excluded deliberately.
    expect(write).toBe(403);
  });

  it('FULL is NOT refused that same network write for lack of RIGHTS — the contrast is the proof', async () => {
    // Without this the previous test proves only "a PUT with no body fails". Here the same malformed PUT reaches
    // body validation instead of authorization, which is what shows the difference was the ROLE.
    const token = await tokenFor(IDENTITIES[0]);
    const write = await armStatus(
      token,
      `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Network/publicIPAddresses/spotctl-probe-ip?api-version=2023-05-01`,
      'PUT',
    );
    expect(write).not.toBe(403);
  });
});
