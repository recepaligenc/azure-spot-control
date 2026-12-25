import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../test-utils';
import { SaasAccounts } from './SaasAccounts';
import { handle, resetMockState, setRole, setScenario } from '@idlezero/web-mock';
import type { MtAccount } from '../api';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';

// E2E: drive the wizard through the REAL @idlezero/web-mock handlers (the same code the running prototype uses).
// This proves the full flow works on mock data AND that the mutation boundary holds — `complete` only updates the
// mock store; there is no live cloud call anywhere in the path (no `az`/SDK; renderWithMock wires global.fetch to
// the in-memory mock). The kept E2E test (global §1.6/§2) exercises the actual entry point.

afterEach(() => vi.clearAllMocks());
beforeEach(() => window.history.replaceState({}, '', '/accounts'));

const AWS_ID = '123456789012';
// The wizard opens on the Step-0 credential-model choice; the WIF (secret-less) flow is behind that card. Idempotent.
async function chooseWif(dialog: HTMLElement) {
  const card = within(dialog).queryByRole('button', { name: /Workload Identity Federation/i });
  if (card) await userEvent.click(card);
}
async function pickAws(dialog: HTMLElement) {
  await chooseWif(dialog);
  await userEvent.click(within(dialog).getByRole('radio', { name: 'AWS' }));
  await userEvent.type(within(dialog).getByLabelText('AWS account id'), AWS_ID);
}

/**
 * These walk the GRADUATED onboarding (WIF/AWS/GCP) end to end against the real mock API. Since 2026-09-25 its entry
 * card is selectable only in the PROTOTYPE build — production cannot register the account it creates (finding
 * `wif-route-recommended-but-cannot-register`) — so THOSE tests run under `yarn test:mock`, not by being
 * deleted. The Service Principal and RBAC tests below are gated on nothing: that route works on a real build and
 * must keep its real-profile coverage (round-5 review caught the whole-file gate dropping it).
 */
const IS_MOCK = typeof __MOCK__ !== 'undefined' && __MOCK__;

describe('SaasAccounts wizard — E2E on the real mock API', () => {
  it.each(['forbidden', 'transient'] as const)('the Express simulation preserves %s cost waiting across renewal and independent checks', category => {
    resetMockState(); setRole('admin'); setScenario('healthy');
    const scope = '/subscriptions/cccccccc-1111-2222-3333-444444444444/resourceGroups/rg-dev';
    const grant = (target: { name: string } | { accountId: string }) => {
      const start = handle('POST', '/mt/express/start', target);
      expect(start.status).toBe(201); // the API's @HttpCode(CREATED)
      const id = (start.body as ExpressConnectAttemptV1).attemptId;
      expect(handle('POST', `/mt/express/${id}/discover`, {}).status).toBe(200);
      const preview = handle('POST', `/mt/express/${id}/scope`, { scope }).body as ExpressConnectAttemptV1;
      const done = handle('POST', `/mt/express/${id}/grant`, { previewDigest: preview.preview!.digest });
      expect(done.status).toBe(200);
      return done.body as ExpressConnectAttemptV1;
    };
    const initial = grant({ name: 'Renewal cooldown fixture' });
    expect(handle('POST', `/mt/accounts/${initial.accountId}/recheck`, {}).status).toBe(200);
    // Explicitly seed the in-memory provider outcome; this is not live Azure evidence.
    const stored = (handle('GET', '/mt/accounts', null).body as MtAccount[]).find(row => row.id === initial.accountId)!;
    const retryAt = new Date(Date.now() + 600_000).toISOString();
    Object.assign(stored, { lastCostError: 'Recorded cost outcome', lastCostErrorCategory: category, lastCostRetryAt: retryAt });
    const renewed = grant({ accountId: initial.accountId });
    expect(renewed.accountId).toBe(initial.accountId);
    expect(stored).toMatchObject({ healthStatus: 'unchecked', lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null,
      lastCostError: 'Recorded cost outcome', lastCostErrorCategory: category, lastCostRetryAt: retryAt });
    const checked = handle('POST', `/mt/accounts/${initial.accountId}/recheck`, {}).body as MtAccount;
    expect(checked.lastTokenOkAt).toBeTruthy(); expect(checked.lastRoleOkAt).toBeTruthy();
    expect(checked).toMatchObject({ lastCostOkAt: null, lastCostError: 'Recorded cost outcome', lastCostErrorCategory: category, lastCostRetryAt: retryAt });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(retryAt) + 1);
    try {
      expect((handle('GET', '/mt/accounts', null).body as MtAccount[]).find(row => row.id === initial.accountId)?.lastCostOkAt).toBeNull();
      const fresh = handle('POST', `/mt/accounts/${initial.accountId}/recheck`, {}).body as MtAccount;
      expect(fresh.lastCostOkAt).toBeTruthy();
      expect(fresh).toMatchObject({ lastCostError: null, lastCostErrorCategory: null, lastCostRetryAt: null });
    } finally { clock.mockRestore(); }
  });
  it('connects a simulated Microsoft session through explicit permissions, then renames, verifies and removes only its automation account', async () => {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'healthy');
    // The fixture already has a simulated Microsoft session; this is not a real provider login test.
    await userEvent.click(await screen.findByRole('button', { name: /Manage Microsoft connection/ }));
    const name = await screen.findByLabelText('Azure connection name');
    await userEvent.clear(name); await userEvent.type(name, 'Wizard mock Azure');
    await userEvent.click(screen.getByRole('textbox', { name: 'Resource group' }));
    await userEvent.click(await screen.findByRole('option', { name: 'rg-dev' }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to permissions' }));
    const grant = await screen.findByRole('button', { name: 'Confirm and grant Azure access' });
    const calls = () => vi.mocked(fetch).mock.calls.map(([url, init]) => ({ path: String(url), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined }));
    expect(calls().filter(call => /\/grant$/.test(call.path))).toHaveLength(0);
    expect(calls().filter(call => /\/recheck$/.test(call.path))).toHaveLength(0);
    expect(screen.queryByRole('link', { name: 'Continue to Microsoft' })).toBeNull();
    expect(screen.queryByLabelText('Machine access scope')).toBeNull();
    expect(screen.getByRole('button', { name: 'Change resource scope' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/including resources outside rg-dev/)).toBeVisible();
    await userEvent.click(grant);
    await userEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('heading', { name: 'Your Azure connection is ready' })).toBeVisible();
    const grants = calls().filter(call => /\/grant$/.test(call.path));
    expect(grants).toHaveLength(1);
    expect(grants[0].body).toEqual({ previewDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(calls().filter(call => /\/recheck$/.test(call.path))).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Open connection' }));
    expect(await screen.findByRole('heading', { name: 'Wizard mock Azure' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Rename connection' }));
    const rename = screen.getByLabelText('Connection name');
    await userEvent.clear(rename); await userEvent.type(rename, 'Renamed wizard Azure');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByRole('heading', { name: 'Renamed wizard Azure' })).toBeVisible();
    const patches = calls().filter(call => call.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ name: 'Renamed wizard Azure' });
    await userEvent.click(screen.getByRole('button', { name: 'Verify access' }));
    expect(await screen.findByText('The check finished. Review the current access results.')).toBeVisible();
    expect(screen.getByText('Access verified')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Remove from this app' }));
    expect(screen.getByText(/These shared permissions can support other accounts/)).toBeVisible();
    const remove = screen.getByRole('button', { name: 'Remove Renamed wizard Azure' });
    expect(remove).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Type “Renamed wizard Azure” to confirm'), 'Renamed wizard Azure');
    await userEvent.click(remove);
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(within(table).queryByText('Renamed wizard Azure')).toBeNull();
    // The session is a separate record; removing automation must leave its own saved name available.
    expect(within(table).getByText('Wizard mock Azure')).toBeVisible();
    expect(calls().filter(call => call.method === 'DELETE')).toHaveLength(1);
    expect(calls().filter(call => /permission-check|offboard|\/account-grant/.test(call.path))).toHaveLength(0);
  });

  it('the actual Express mock rejects stale previews and non-admin mutations, and a grant remains unchecked until recheck', async () => {
    resetMockState(); setRole('admin'); setScenario('healthy');
    const start = handle('POST', '/mt/express/start', { name: 'Digest boundary' });
    expect(start.status).toBe(201); // the API's @HttpCode(CREATED)
    const id = (start.body as ExpressConnectAttemptV1).attemptId;
    const discover = handle('POST', `/mt/express/${id}/discover`, {});
    expect(discover.body).toMatchObject({ grantPermissionStatus: 'ready' });
    const scope = '/subscriptions/cccccccc-1111-2222-3333-444444444444/resourceGroups/rg-dev';
    const first = handle('POST', `/mt/express/${id}/scope`, { scope }).body as ExpressConnectAttemptV1;
    const oldDigest = first.preview!.digest;
    handle('POST', `/mt/express/${id}/discover`, {});
    // As the API: discovery clears the review, so no digest can be granted until a scope is reviewed again (400).
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: oldDigest })).toMatchObject({ status: 400, body: { message: 'review the current grant preview before granting' } });
    // The digest binds CONTENT (manifest, roles, actions, providers, scope), not time: another scope is another digest…
    const other = handle('POST', `/mt/express/${id}/scope`, { scope: scope.replace(/rg-dev$/, 'rg-test') }).body as ExpressConnectAttemptV1;
    expect(other.preview!.digest).not.toBe(oldDigest);
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: oldDigest }).status).toBe(400);
    // …and reviewing the same scope again reproduces the same digest, which the grant then accepts.
    const current = handle('POST', `/mt/express/${id}/scope`, { scope }).body as ExpressConnectAttemptV1;
    expect(current.preview!.digest).toBe(oldDigest);
    setRole('operator');
    expect(handle('POST', '/mt/express/start', { name: 'Forbidden' }).status).toBe(403);
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: current.preview!.digest }).status).toBe(403);
    setRole('admin');
    const granted = handle('POST', `/mt/express/${id}/grant`, { previewDigest: current.preview!.digest }).body as ExpressConnectAttemptV1;
    const rows = handle('GET', '/mt/accounts', null).body as MtAccount[];
    expect(rows.find(row => row.id === granted.accountId)).toMatchObject({ healthStatus: 'unchecked', lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null });
    setRole('operator');
    expect(handle('PATCH', `/mt/accounts/${granted.accountId}`, { name: 'Denied rename' }).status).toBe(403);
    expect(handle('POST', `/mt/accounts/${granted.accountId}/recheck`, {}).status).toBe(403);
    expect(handle('DELETE', `/mt/accounts/${granted.accountId}`, null).status).toBe(403);
    setRole('admin');
    expect(handle('PATCH', `/mt/accounts/${granted.accountId}`, { name: 'Allowed name', scopeRg: 'rg-test' }).status).toBe(400);
    expect(handle('GET', '/mt/accounts', null).body).toEqual(expect.arrayContaining([expect.objectContaining({ id: granted.accountId, name: 'Digest boundary', scopeRg: 'rg-dev' })]));
  });
  it.runIf(IS_MOCK)('connects an AWS account end-to-end and cascades it into the list (verified)', async () => {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'healthy');
    // seed list renders
    expect(await screen.findByText('acme-prod')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickAws(dialog);

    // Step 1 → 2 (real createBind + plan)
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    expect((await within(dialog).findAllByText(/spot-devboxes-operator/)).length).toBeGreaterThan(0);
    // the real role JSON is DNS-free (A7) + denies IAM admin (A5)
    expect(within(dialog).getByText(/any DNS \/ zone/i)).toBeTruthy();

    // Step 2 → 3
    await userEvent.click(within(dialog).getByRole('button', { name: /^Apply →$/ }));
    expect(within(dialog).getByText('No long-lived secrets for us')).toBeTruthy();
    expect(within(dialog).getByText(/stopped box still bills disk \+ public IP/i)).toBeTruthy();

    // Register (real complete → registers into the mock store, verified)
    await userEvent.click(within(dialog).getByRole('button', { name: /Register applied install/i }));

    // CASCADE: the modal closes and the new (verified) account shows up in the list (named by the account id).
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(AWS_ID)).toBeTruthy();
  });

  it.runIf(IS_MOCK)('the error scenario yields a partial install (needs-attention) — no silent downgrade', async () => {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'error');
    expect(await screen.findByText('acme-prod')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickAws(dialog);
    // the fixed internal grant request IS power (tier UI retired) — the partial gap stays the power permission
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Register applied install/i }));
    // partial → stays open, needs-attention, registered AT THE REQUESTED tier (power), with an explicit accept
    expect(await within(dialog).findByText(/needs attention/i)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Accept power tier/i })).toBeTruthy();
  });

  it.runIf(IS_MOCK)('Azure end-to-end hands off the admin-consent link and NEVER completes server-side (consent boundary)', async () => {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'healthy');
    expect(await screen.findByText('acme-prod')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await chooseWif(dialog); // into the WIF flow (Azure is the default cloud there)
    // Azure is the default cloud; fill the subscription + tenant GUIDs
    const GUID = '11111111-1111-1111-1111-111111111111';
    await userEvent.type(within(dialog).getByLabelText('Subscription id'), GUID);
    await userEvent.type(within(dialog).getByLabelText('Tenant id (GUID)'), GUID);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    // the consent link is present; there is NO register button (Azure completes via the callback, GATE-D)
    const consent = await within(dialog).findByRole('link', { name: /Open admin-consent link/i });
    expect(consent.getAttribute('href')).toMatch(/adminconsent/);
    expect(within(dialog).queryByRole('button', { name: /Register applied install/i })).toBeNull();
  });

  it('SP end-to-end on the real mock: registers a service principal (secret → Vault), verifies, cascades into the list', async () => {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'healthy');
    expect(await screen.findByText('acme-prod')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /Service Principal/i }));
    const GUID = '11111111-1111-1111-1111-111111111111';
    // One field per step (design/wizard-v2): Name · Subscription · Tenant+Client (one screen) · Credential.
    const next = () => userEvent.click(within(dialog).getByRole('button', { name: /Next →/ }));
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'sp-e2e-box');
    await next();
    await userEvent.type(within(dialog).getByLabelText('Subscription id (GUID)'), GUID);
    await next();
    // Tenant + Client id share ONE screen (both from App registration → Overview)
    await userEvent.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), GUID);
    await userEvent.type(within(dialog).getByLabelText(/Application \(client\) ID/), GUID);
    await next();
    await userEvent.type(within(dialog).getByLabelText('Client secret'), 'the-secret-value');
    // Secret expiry is a Mantine DateInput — type DD/MM/YYYY (the Azure format) + blur to commit the parse.
    const expiryInput = within(dialog).getByLabelText('Secret expiry');
    await userEvent.click(expiryInput);
    await userEvent.type(expiryInput, '01/07/2028');
    await userEvent.tab();
    await next(); // → step 5 (Resource group — wizard-v2 Round-3: the scope is its OWN step)
    await userEvent.type(within(dialog).getByLabelText('Resource group name'), 'rg-e2e-boxes');
    await next(); // → step 6 (Grant & register)
    await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
    // honest result view: registered but access not verified (the real mock returns degraded until a recheck)
    expect(await within(dialog).findByText(/access not yet verified/i)).toBeTruthy();
    // Verify access — 3 checks. The mock's FIRST role probe is BLOCKED (RBAC lag / grant not made yet): sign-in green,
    // role red + the timed amber auto-retry state — exactly the production arc after a fresh grant.
    await userEvent.click(within(dialog).getByRole('button', { name: /Verify access/i }));
    expect(await within(dialog).findByText(/✓ Signs in/)).toBeTruthy();
    expect(await within(dialog).findByText(/✗ Reads VM inventory in resource group “rg-e2e-boxes”/)).toBeTruthy();
    expect(await within(dialog).findByText(/RBAC can lag a few minutes/i)).toBeTruthy();
    // the SECOND probe (the auto-retry's call, done manually here) flips the role usable → green with the box count
    await userEvent.click(within(dialog).getByRole('button', { name: /Verify access/i }));
    expect(await within(dialog).findByText(/✓ Reads VM inventory in resource group “rg-e2e-boxes”/)).toBeTruthy();
    // Done → the modal closes and the new SP account cascades into the list
    await userEvent.click(within(dialog).getByRole('button', { name: /^Done$/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('sp-e2e-box')).toBeTruthy();
  });

  it('RBAC at the mock too: a non-admin cannot start an onboarding (server-side 403, UI hides the control)', async () => {
    renderWithMock(<SaasAccounts role="auditor" />, 'auditor', 'healthy');
    expect(await screen.findByText('acme-prod')).toBeTruthy();
    // the live control is hidden/disabled for a non-admin
    expect(screen.getByRole('button', { name: 'Other connection methods' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'Manage' })).toBeNull();
  });
});
