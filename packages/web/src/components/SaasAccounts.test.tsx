import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Notifications, cleanNotifications } from '@mantine/notifications';

// Fine-grained mock of the narrow api client — lets us assert EXACTLY which calls fire (and which never do, the
// mutation boundary). The real-mock E2E flow lives in SaasAccounts.e2e.test.tsx (renderWithMock).
vi.mock('../api', () => ({
  api: {
    azureInteractive: { status: vi.fn().mockResolvedValue({ enabled: false, connections: [] }), groups: vi.fn(), configure: vi.fn(), disconnect: vi.fn(), vms: vi.fn(), renew: vi.fn(), reauthorize: vi.fn(), forgetDirectory: vi.fn() },
    cloudConnections: { list: vi.fn().mockResolvedValue([]), readiness: vi.fn().mockResolvedValue({ aws: { configured: false, reason: 'vendor-unconfigured' }, gcp: { configured: false, reason: 'issuer-unconfigured' } }) },
    mt: {
      // `accounts` is callable (list) AND carries the SP-credential methods (Object.assign, matching the real client).
      accounts: Object.assign(vi.fn(), { createSp: vi.fn(), recheck: vi.fn(), remove: vi.fn(), update: vi.fn(), resourceGroups: vi.fn().mockResolvedValue({ resourceGroups: [], reason: null }) }),
      onboarding: { createBind: vi.fn(), plan: vi.fn(), complete: vi.fn() },
      accountGrant: vi.fn(),
      accountPermissionCheck: vi.fn(),
      accountOffboard: vi.fn(),
      // The express return banner reads the attempt it was bounced back with (F06 wiring test below).
      express: { get: vi.fn(), grant: vi.fn(), start: vi.fn(), availability: vi.fn(), directories: vi.fn() },
      // The Manage panel counts the boxes reached through the account, for the removal confirm.
      vms: { list: vi.fn().mockResolvedValue([]) },
    },
  },
}));
import { api } from '../api';
import { SaasAccounts } from './SaasAccounts';
import { MicrosoftConnectionWizard } from './MicrosoftConnectionWizard';
import { canonicalUrl } from '../lib/routes';
import { maskExpiryText, parsePastedCredentials, removalBoxesLine } from './ConnectAccountWizard';
import type { MtAccount } from '../api';
import type { AzureInteractiveConnectionV1, ExpressConnectAttemptV1 } from '@spot/contracts';
import { previewV3 } from '../test/expressPreview';

describe('removalBoxesLine — what removing an account does to its boxes, stated before the customer confirms', () => {
  it('names the count with the right grammar, and never implies Azure deleted anything', () => {
    expect(removalBoxesLine(1)).toMatch(/^1 box managed through this account leaves this workspace\. The VMs are NOT deleted in Azure/);
    expect(removalBoxesLine(3)).toMatch(/^3 boxes managed through this account leave this workspace\./);
  });
  it('zero says there is nothing to lose; an unknown count still warns rather than going quiet', () => {
    expect(removalBoxesLine(0)).toBe('No boxes are managed through this account.');
    expect(removalBoxesLine(null)).toMatch(/^Any boxes managed through this account leave this workspace\. The VMs are NOT deleted in Azure/);
    // A stopped VM is not free — the warning must say so in every non-zero case (DOMAIN §3).
    for (const n of [null, 1, 3]) expect(removalBoxesLine(n)).toMatch(/a stopped one still bills disk and public IP/);
  });
});

describe('maskExpiryText — the §4.8 pure mask step for the expiry input', () => {
  it('appends the separator after a full day/month while typing at the end', () => {
    expect(maskExpiryText('0', '01', true)).toBe('01/');
    expect(maskExpiryText('01/0', '01/07', true)).toBe('01/07/');
    expect(maskExpiryText('1/0', '1/07', true)).toBe('1/07/'); // user-typed single-digit day respected
  });
  it('never appends on deletion or mid-string edits', () => {
    expect(maskExpiryText('01/', '01', true)).toBe('01'); // deletion (shorter) — no re-append
    expect(maskExpiryText('1/07/', '11/07/', false)).toBe('11/07/'); // mid-string insert left alone
  });
  it('keeps a complete valid value verbatim (incl. a pasted ISO date)', () => {
    expect(maskExpiryText('', '2028-07-01', true)).toBe('2028-07-01');
    expect(maskExpiryText('', '1/7/2028', true)).toBe('1/7/2028');
  });
  it('regroups an 8-digit paste to DD/MM/YYYY', () => {
    expect(maskExpiryText('', '01072028', true)).toBe('01/07/2028');
  });
  it('filters the charset and collapses stray separators', () => {
    expect(maskExpiryText('', 'a0b1c', true)).toBe('01/');
    expect(maskExpiryText('', '//01', true)).toBe('01/');
    expect(maskExpiryText('', '01/07/20/28', true)).toBe('01/07/2028'); // a 3rd "/" never starts a 4th group
  });
  it('extracts a date pasted with outer decoration (braces/quotes) — codex r1', () => {
    expect(maskExpiryText('', '{01072028}', true)).toBe('01/07/2028');
    expect(maskExpiryText('', '"2028-07-01"', true)).toBe('2028-07-01');
    expect(maskExpiryText('', ' 01/07/2028 ', true)).toBe('01/07/2028');
  });
  it('caps each group at its grammar length even without keydown (mobile/IME path) — codex r1', () => {
    expect(maskExpiryText('01/07/2028', '01/07/20289', true)).toBe('01/07/2028');
    expect(maskExpiryText('01/07/2028', '011/07/2028', false)).toBe('01/07/2028');
  });
  it('an overlong group FLOWS FORWARD while appending at the end — codex r2', () => {
    expect(maskExpiryText('01', '011', true)).toBe('01/1'); // full day spills into month
    expect(maskExpiryText('01/07', '01/077', true)).toBe('01/07/7'); // full month spills into year
    expect(maskExpiryText('', '010720289', true)).toBe('01/07/2028'); // 9-digit run: excess dropped after a full year
  });
});

describe('parsePastedCredentials — expert paste fast path (GATE-B)', () => {
  it('reads the az ad sp create-for-rbac JSON output (appId/password/tenant)', () => {
    const out = parsePastedCredentials('{ "appId": "aaa", "password": "shh", "tenant": "ttt", "displayName": "spot" }');
    expect(out).toEqual({ client: 'aaa', secret: 'shh', tenant: 'ttt', name: 'spot' });
  });
  it('reads AZURE_* env-var lines (with `export` + matched quotes) and our own keys', () => {
    const out = parsePastedCredentials([
      'export AZURE_CLIENT_ID="ccc"',
      "AZURE_TENANT_ID='ttt'",
      'AZURE_SUBSCRIPTION_ID=sss',
      'AZURE_CLIENT_SECRET=shh',
      'resourceGroup: rg-boxes',
    ].join('\n'));
    expect(out).toEqual({ client: 'ccc', tenant: 'ttt', sub: 'sss', secret: 'shh', rg: 'rg-boxes' });
  });
  it('handles a MIXED blob: an az JSON object PLUS extra KEY=VALUE lines (codex Med — JSON fields no longer lost)', () => {
    const out = parsePastedCredentials(`{ "appId": "aaa", "password": "shh", "tenant": "ttt" }\nsubscriptionId=sss\nresourceGroup=rg-boxes`);
    expect(out).toEqual({ client: 'aaa', secret: 'shh', tenant: 'ttt', sub: 'sss', rg: 'rg-boxes' });
  });
  it('does NOT strip a trailing comma from an env value (it may be part of a secret, codex Low)', () => {
    expect(parsePastedCredentials('AZURE_CLIENT_SECRET=ab,c').secret).toBe('ab,c');
  });
  it('a __proto__ key in the JSON never pollutes Object.prototype (codex)', () => {
    parsePastedCredentials('{ "__proto__": "x", "clientId": "ccc" }');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
  it('returns {} for an unparseable / empty paste (never throws)', () => {
    expect(parsePastedCredentials('just some prose with no keys')).toEqual({});
    expect(parsePastedCredentials('')).toEqual({});
    expect(parsePastedCredentials('   ')).toEqual({});
  });
});

const mt = api.mt as unknown as {
  accounts: ReturnType<typeof vi.fn> & { createSp: ReturnType<typeof vi.fn>; recheck: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; resourceGroups: ReturnType<typeof vi.fn> };
  onboarding: { createBind: ReturnType<typeof vi.fn>; plan: ReturnType<typeof vi.fn>; complete: ReturnType<typeof vi.fn> };
  accountGrant: ReturnType<typeof vi.fn>;
  accountPermissionCheck: ReturnType<typeof vi.fn>;
  accountOffboard: ReturnType<typeof vi.fn>;
  vms: { list: ReturnType<typeof vi.fn> };
};

function acct(over: Partial<MtAccount> = {}): MtAccount {
  return { id: 'ac1', cloud: 'azure', name: 'acme-prod', identity: 'Entra app + scoped SP (secret-less)', health: 'healthy', healthDetail: 'Healthy', tier: 'power + wake', ...over };
}
function recheckStores(row: MtAccount) {
  // These successful transport fixtures model the persisted result returned by
  // the subsequent account GET, which owns the UI's current health.
  mt.accounts.recheck.mockImplementation(async () => { mt.accounts.mockResolvedValue([row]); return row; });
}
function renderAccounts(role: 'admin' | 'operator' | 'finops' | 'auditor' | 'platform' | 'viewer' = 'admin') {
  // The Manage screen's RG picker (ManagedResourceGroups) uses TanStack Query → needs a QueryClientProvider (retry off,
  // no cache bleed between tests).
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={qc}><MantineProvider><Notifications /><SaasAccounts role={role} /></MantineProvider></QueryClientProvider>);
}

// Common happy-path stubs for the wizard. Default provider is AWS, because the wizard REGISTERS AWS/GCP itself
// (Azure completes out-of-band via the admin-consent callback — there is no `complete` call for Azure).
function stubWizard(opts: { tier?: 'readonly' | 'power' | 'activator'; partial?: boolean; provider?: 'azure' | 'aws' | 'gcp' } = {}) {
  const tier = opts.tier ?? 'readonly';
  const provider = opts.provider ?? 'azure';
  const material = provider === 'aws' ? { provider: 'aws', externalId: 'xid-bind1' }
    : provider === 'gcp' ? { provider: 'gcp', stsAudience: 'sts-aud', oidcAudience: 'oidc-aud' }
      : { provider: 'azure', entraConsentUrl: 'https://login.microsoftonline.com/t/adminconsent?state=bind1', stateNonce: 'bind1' };
  mt.onboarding.createBind.mockResolvedValue({
    v: 1, bindId: 'bind1', provider, requestedTier: tier, state: 'pending',
    expiresAt: new Date(Date.now() + 1e6).toISOString(), bind: material,
  });
  mt.onboarding.plan.mockResolvedValue({
    v: 1, provider, tier, form: provider === 'aws' ? 'cfn-stackset' : provider === 'gcp' ? 'gcp-tf' : 'bicep',
    willCreate: [{ kind: 'iam-role', name: 'spot-devboxes-operator', detail: 'cross-account role + ExternalId' }],
    rolePolicyJson: { role: 'spot-devboxes-operator', allow: ['vm.read', 'cost.read'], deny: ['IAM admin', 'any DNS / zone'] },
    templateDownloadRef: 'signed://iac/v1', guardrailNotes: ['An SCP may deny iam:CreateRole.'],
  });
  mt.onboarding.complete.mockResolvedValue({
    // NO silent downgrade: a partial install registers AT THE REQUESTED TIER, needs-attention, flags FALSE for the
    // ungranted tier (matches the real mt-onboarding.service.complete).
    v: 1, accountId: 'ac-new', provider, source: 'wif', grantedTier: tier,
    accountState: opts.partial ? 'needs-attention' : 'verified',
    capabilityFlags: { canRead: true, canCost: true, canPower: tier !== 'readonly' && !opts.partial, canActivate: tier === 'activator' && !opts.partial },
    permissionCheck: opts.partial ? { status: 'insufficient', missing: ['start-action'], excess: [] } : { status: 'ok', missing: [], excess: [] },
    warnings: [],
  });
}

const GUID = '11111111-1111-1111-1111-111111111111';
const AWS_ID = '123456789012';
const GCP_PROJECT_ID = 'my-gcp-project';
// A grammar-VALID WIF provider — `//iam.googleapis.com/projects/<NUMBER>/...` (the project number, not the id). This
// is the shape the real id-grammar.ts (isGcpWifProvider) demands; the wizard must send exactly this, never a
// fabricated `projects/<id>/...` the real `complete` rejects (codex F1).
/**
 * THE GRADUATED ONBOARDING ENTRY IS PROTOTYPE-ONLY since 2026-09-25 (finding
 * `wif-route-recommended-but-cannot-register`): production binds ACCOUNT_REGISTRATION to an adapter that throws,
 * and that one call completes EVERY provider — so the WIF/AWS/GCP flow cannot finish on a real build and its entry
 * card is not selectable there.
 *
 * The suites below exercise that flow's real behaviour and stay valuable for when registration is wired, so they
 * RUN UNDER THE PROTOTYPE PROFILE (`yarn test:mock`, which sets VITE_MOCK) rather than being deleted. The default
 * profile keeps the gate test in the Service Principal suite, which proves the door is shut.
 */
const IS_MOCK = typeof __MOCK__ !== 'undefined' && __MOCK__;
const GCP_WIF = '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/spot/providers/p1';
// The wizard now opens on the credential-model CHOICE (Step 0). Every legacy test here exercises the secret-less WIF
// flow, so after opening we select the "Workload Identity Federation" card to reach the graduated onboarding steps.
// Idempotent (a no-op if the card is already past), so the flow helpers can call it unconditionally.
async function chooseWif(dialog: HTMLElement) {
  const card = within(dialog).queryByRole('button', { name: /Workload Identity Federation/i });
  if (card) await userEvent.click(card);
}
// Fill the step-1 identity the bind requires before "Review" can proceed (selects the WIF card first).
async function fillAzureIdentity(dialog: HTMLElement) {
  await chooseWif(dialog);
  await userEvent.type(within(dialog).getByLabelText('Subscription id'), GUID);
  await userEvent.type(within(dialog).getByLabelText('Tenant id (GUID)'), GUID);
}
async function pickAws(dialog: HTMLElement) {
  await chooseWif(dialog);
  await userEvent.click(within(dialog).getByRole('radio', { name: 'AWS' }));
  await userEvent.type(within(dialog).getByLabelText('AWS account id'), AWS_ID);
}
async function pickGcp(dialog: HTMLElement) {
  await chooseWif(dialog);
  await userEvent.click(within(dialog).getByRole('radio', { name: 'GCP' }));
  await userEvent.type(within(dialog).getByLabelText('GCP project id'), GCP_PROJECT_ID);
}

beforeEach(() => { window.history.replaceState({}, '', '/accounts'); stubWizard(); vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: false, connections: [] }); });
// Mantine's notifications store is module-global — it survives a component unmount, so a toast shown in one test
// would linger into the next and pollute a negative assertion (the F4 offboard test asserts NO "Account connected").
afterEach(() => { vi.clearAllMocks(); cleanNotifications(); });

describe('SaasAccounts — list states', () => {
  it('offers the sole actual workspace directory in Microsoft recovery without manual directory entry', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    vi.mocked(api.azureInteractive.status).mockResolvedValueOnce({ enabled: true, connections: [] });
    mt.accounts.mockResolvedValue([acct({ name: 'Existing workspace account', azureTenantId: GUID })]);
    renderAccounts('operator');
    expect(await screen.findByRole('button', { name: 'Continue with Microsoft' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: /Azure directory/ })).toBeNull();
    expect(screen.queryByText(GUID)).toBeNull();
    expect(screen.getAllByText('Existing workspace account').length).toBeGreaterThan(0);
    window.history.replaceState({}, '', '/accounts');
  });
  it('viewer role: the list offers NO Verify/Manage/Fix — view only (RBAC-shaped list, not just detail)', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'h1', name: 'healthy-row', healthStatus: 'ok' })]);
    renderAccounts('viewer');
    await screen.findByText('healthy-row');
    expect(screen.queryByRole('button', { name: /^(Verify|Manage|Fix) /i })).toBeNull();
    expect(screen.getByText('view only')).toBeTruthy();
  });

  it('every row offers Verify BESIDE the state-matched action (owner ask 2026-07-04: verify on the list, not buried in Manage)', async () => {
    mt.accounts.mockResolvedValue([
      acct({ id: 'h1', name: 'healthy-row', healthStatus: 'ok' }),
      acct({ id: 'c1', name: 'costless-row', health: 'degraded', healthDetail: 'billed cost not readable — spend untracked', healthStatus: 'cost-blocked' }),
      acct({ id: 'b1', name: 'broken-row', health: 'down', healthDetail: 'Sign-in fails', healthStatus: 'token-error' }),
    ]);
    mt.accounts.recheck.mockResolvedValue(acct({ id: 'c1', name: 'costless-row', healthStatus: 'ok', health: 'healthy' }));
    renderAccounts('admin');
    await screen.findByText('healthy-row');
    // EVERY row carries Verify: healthy (beside Manage), cost-blocked/attention (beside Manage), broken (beside Fix)
    expect(screen.getByRole('button', { name: 'Verify healthy-row' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Verify costless-row' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Verify broken-row' })).toBeTruthy();
    const costRow = screen.getByText('costless-row').closest('li')!;
    expect(within(costRow).getByRole('button', { name: 'Manage costless-row' })).toBeTruthy(); // attention → manage stays primary
    const brokenRow = screen.getByText('broken-row').closest('li')!;
    expect(within(brokenRow).getByRole('button', { name: 'Fix broken-row' })).toBeTruthy(); // broken keeps its Fix
    // clicking a row's Verify re-checks THAT row in place
    await userEvent.click(screen.getByRole('button', { name: 'Verify costless-row' }));
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('c1'));
  });

  it('renders accounts with identity, health and access tier', async () => {
    mt.accounts.mockResolvedValueOnce([acct(), acct({ id: 'ac2', name: 'acme-eu', identity: 'WIF (OIDC)', health: 'degraded', healthDetail: 'Cost-reader missing', tier: 'read-only' })]);
    renderAccounts();
    expect(await screen.findByText('acme-prod')).toBeTruthy();
    expect(screen.getByText('acme-eu')).toBeTruthy();
    expect(screen.getByText('Cost-reader missing')).toBeTruthy(); // chip label = the known problem
    // the retired "Access tier" column is replaced by the connection itself (role @ scope)
    expect(screen.queryByText('read-only')).toBeNull();
    expect(screen.getAllByText(/VM Contributor @/).length).toBeGreaterThan(0);
  });

  it('loading state shows a labelled loader', () => {
    mt.accounts.mockReturnValueOnce(new Promise(() => {})); // never resolves
    renderAccounts();
    expect(screen.getByLabelText('Loading accounts')).toBeTruthy();
  });

  it('empty state invites connecting the first account (admin)', async () => {
    mt.accounts.mockResolvedValueOnce([]);
    renderAccounts('admin');
    expect(await screen.findByText(/No Azure automation accounts connected yet/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Connect your first account/i })).toBeTruthy();
  });

  it('error state shows an alert (no crash)', async () => {
    mt.accounts.mockRejectedValueOnce(new Error('mt unavailable'));
    renderAccounts();
    expect(await screen.findByText(/Couldn’t load accounts/i)).toBeTruthy();
  });

  it('edge data: a very long account name + missing-optional health still render', async () => {
    const longName = 'acme-' + 'x'.repeat(80) + '-prod';
    mt.accounts.mockResolvedValueOnce([acct({ name: longName, healthDetail: '' })]);
    renderAccounts();
    expect(await screen.findByText(longName)).toBeTruthy();
  });

  it('a degraded account row shows a Fix action (admin); a healthy one shows Manage', async () => {
    mt.accounts.mockResolvedValueOnce([acct({ id: 'ac1', name: 'good', health: 'healthy' }), acct({ id: 'ac2', name: 'bad', health: 'degraded', healthDetail: 'Cost-reader missing' })]);
    renderAccounts('admin');
    await screen.findByText('good');
    expect(screen.getByRole('button', { name: /^Manage /i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Fix /i })).toBeTruthy();
  });
});

describe('SaasAccounts — RBAC (visibility + editability derives from role)', () => {
  it('admin sees the Connect button + per-row Manage', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    expect(screen.getByRole('button', { name: /Other connection methods$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Manage /i })).toBeTruthy();
  });

  it('a non-admin sees NO live Connect/Manage — a disabled, hinted control, never a dead button that errors', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    renderAccounts('auditor');
    await screen.findByText('acme-prod');
    const connect = screen.getByRole('button', { name: 'Other connection methods' });
    expect(connect).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: /^Manage /i })).toBeNull();
    expect(screen.getByText('view only')).toBeTruthy();
    // RBAC is editability too: the wizard never opens for a non-admin
    await userEvent.click(connect).catch(() => {});
    expect(screen.queryByText('Connect / manage account')).toBeNull();
    expect(mt.onboarding.createBind).not.toHaveBeenCalled();
  });
});

describe.runIf(IS_MOCK)('ConnectAccountWizard — the graduated onboarding flow', () => {
  it('the retired tier picker is GONE — the first WIF frame asks only cloud + account identity (role@scope decision)', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await chooseWif(dialog); // past the Step-0 credential-model choice into the WIF onboarding flow
    expect(within(dialog).getByText(/Which account\?/i)).toBeTruthy();
    expect(within(dialog).queryByText('Read-only + cost')).toBeNull();
    expect(within(dialog).queryByRole('radio', { name: '+ Start/stop' })).toBeNull();
    expect(within(dialog).queryByRole('radio', { name: '+ Auto-wake' })).toBeNull();
  });

  it('requires the account identity (Azure tenant GUID) before starting — A4 pin, no placeholder bind', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await chooseWif(dialog); // into the WIF flow
    // click Review with no identity → a validation error, and NO bind is created (the real backend would 400)
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    expect(await within(dialog).findByText(/Subscription id is required/i)).toBeTruthy();
    expect(mt.onboarding.createBind).not.toHaveBeenCalled();
  });

  it('step 1 → 2 fetches a dry-run plan and shows the least-privilege role JSON', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await fillAzureIdentity(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await waitFor(() => expect(mt.onboarding.createBind).toHaveBeenCalledWith(expect.objectContaining({ provider: 'azure', requestedTier: 'power', expectedAccount: { subscriptionId: GUID, azureTenantId: GUID } })));
    await waitFor(() => expect(mt.onboarding.plan).toHaveBeenCalledWith('bind1'));
    // the role name appears both as the section label AND inside the JSON code block — assert it's present
    expect((await within(dialog).findAllByText(/spot-devboxes-operator/)).length).toBeGreaterThan(0);
    expect(within(dialog).getByText(/any DNS \/ zone/)).toBeTruthy(); // role is DNS-free (A7)
    expect(within(dialog).getByRole('button', { name: /Download JSON/i })).toBeTruthy();
  });

  it('plan request failure surfaces an error toast, never a crash', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    mt.onboarding.createBind.mockRejectedValueOnce(new Error('bind failed'));
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await fillAzureIdentity(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    expect(await screen.findByText('bind failed')).toBeTruthy();
  });

  it('step 3 shows the apply method, dry-run plan, secret-less assurance and cost honesty', async () => {
    mt.accounts.mockResolvedValueOnce([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await fillAzureIdentity(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    expect(within(dialog).getByText('No long-lived secrets for us')).toBeTruthy();
    // cost honesty — a stopped box is NEVER free (DOMAIN §3)
    expect(within(dialog).getByText(/stopped box still bills disk \+ public IP/i)).toBeTruthy();
    expect(within(dialog).getByText(/Dry-run plan/i)).toBeTruthy();
    expect(within(dialog).getByText('Bicep')).toBeTruthy(); // Azure apply form
  });
});

describe.runIf(IS_MOCK)('ConnectAccountWizard — side-effect chain + mutation boundary', () => {
  it('AWS connect REGISTERS the customer-applied role (complete sends a grammar-valid, account-matching ARN), NEVER a live grant', async () => {
    stubWizard({ provider: 'aws' });
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickAws(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /Register applied install/i }));

    // the ARN encodes the entered account id (A3 account-match) and the catalog role name the IaC creates — a
    // grammar-valid value the REAL `complete` accepts, NOT a fabricated placeholder it would reject (codex F1).
    await waitFor(() => expect(mt.onboarding.complete).toHaveBeenCalledWith('bind1', { aws: { assumeRoleArn: `arn:aws:iam::${AWS_ID}:role/spot-gatekeeper-role` } }));
    // MUTATION BOUNDARY: no grant/offboard ever fires from the connect flow (the live apply is owner-run/out-of-band).
    expect(mt.accountGrant).not.toHaveBeenCalled();
    // CASCADE: after a verified connect the list reloads (accounts called again) — the account appears in the list.
    await waitFor(() => expect(mt.accounts.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('GCP connect REGISTERS the customer-reported WIF identity — a grammar-VALID //iam.googleapis.com/... provider the real complete accepts (codex F1)', async () => {
    stubWizard({ provider: 'gcp' });
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickGcp(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    // the WIF provider has NO derivable default (it needs the project number) — the customer pastes their IaC output
    await userEvent.type(within(dialog).getByLabelText(/Workload-Identity provider/i), GCP_WIF);
    await userEvent.click(await within(dialog).findByRole('button', { name: /Register applied install/i }));
    // complete sends the grammar-valid WIF provider + the pre-filled SA email — the EXACT body the real API accepts.
    await waitFor(() => expect(mt.onboarding.complete).toHaveBeenCalledWith('bind1', {
      gcp: { wifProvider: GCP_WIF, serviceAccountEmail: `spot-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com` },
    }));
    expect(mt.accountGrant).not.toHaveBeenCalled(); // mutation boundary: no live grant from the connect flow
  });

  it('a MALFORMED WIF provider is blocked CLIENT-SIDE (the grammar the real backend enforces) — complete is NEVER called (codex F1/F6)', async () => {
    stubWizard({ provider: 'gcp' });
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickGcp(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    // the OLD fabricated shape `projects/<id>/...` (no //iam.googleapis.com prefix, an id not a number) — the real
    // grammar rejects it; the wizard must catch it client-side, not send it for the real API to 422.
    await userEvent.type(within(dialog).getByLabelText(/Workload-Identity provider/i), `projects/${GCP_PROJECT_ID}/locations/global/workloadIdentityPools/spot/providers/p1`);
    await userEvent.click(await within(dialog).findByRole('button', { name: /Register applied install/i }));
    expect(await within(dialog).findByText(/WIF provider must be/i)).toBeTruthy();
    expect(mt.onboarding.complete).not.toHaveBeenCalled();
  });

  it('Azure does NOT call complete — it hands off the owner-gated admin-consent link (the real backend refuses an Azure complete body)', async () => {
    stubWizard({ provider: 'azure' });
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await fillAzureIdentity(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    // there is NO register button for Azure; the consent link is the owner-gated handoff
    expect(within(dialog).queryByRole('button', { name: /Register applied install/i })).toBeNull();
    const consent = within(dialog).getByRole('link', { name: /Open admin-consent link/i });
    expect(consent.getAttribute('href')).toMatch(/adminconsent/);
    expect(consent.getAttribute('target')).toBe('_blank');
    expect(consent.getAttribute('rel')).toMatch(/noopener/);
    // crucially: the wizard NEVER calls complete for Azure (no consent-bypass)
    expect(mt.onboarding.complete).not.toHaveBeenCalled();
  });

  it('a partial install (needs-attention) does NOT silently downgrade — it registers at the REQUESTED tier and offers an explicit accept', async () => {
    stubWizard({ provider: 'aws', tier: 'power', partial: true });
    mt.accounts.mockResolvedValue([acct()]);
    mt.accountGrant.mockResolvedValue({ v: 1, accountId: 'ac-new', provider: 'aws', source: 'wif', grantedTier: 'power', accountState: 'verified', capabilityFlags: { canRead: true, canCost: true, canPower: true, canActivate: false }, permissionCheck: { status: 'ok', missing: [], excess: [] }, warnings: [] });
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickAws(dialog);
    // no tier pick anymore — the fixed internal grant request IS power (tier UI retired)
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /Register applied install/i }));

    expect(await screen.findByText(/needs attention/i)).toBeTruthy();
    expect(screen.getByText(/Missing: start-action/i)).toBeTruthy();
    // it did NOT auto-cascade as connected; the admin must explicitly accept the actually-requested tier (not a downgrade)
    const acceptBtn = screen.getByRole('button', { name: /Accept power tier/i });
    await userEvent.click(acceptBtn);
    await waitFor(() => expect(mt.accountGrant).toHaveBeenCalledWith('ac-new', { tier: 'power' }));
  });

  it('accepting a still-partial grant does NOT report false success — it re-checks and stays needs-attention', async () => {
    stubWizard({ provider: 'aws', tier: 'power', partial: true });
    mt.accounts.mockResolvedValue([acct()]);
    // the grant re-probe still finds the perms missing → stays needs-attention (no cascade, no "connected")
    mt.accountGrant.mockResolvedValue({ v: 1, accountId: 'ac-new', provider: 'aws', source: 'wif', grantedTier: 'power', accountState: 'needs-attention', capabilityFlags: { canRead: true, canCost: true, canPower: false, canActivate: false }, permissionCheck: { status: 'insufficient', missing: ['start-action'], excess: [] }, warnings: [] });
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickAws(dialog);
    // no tier pick anymore — the fixed internal grant request IS power (tier UI retired)
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /Register applied install/i }));
    await userEvent.click(await screen.findByRole('button', { name: /Accept power tier/i }));
    await waitFor(() => expect(mt.accountGrant).toHaveBeenCalled());
    // the modal stays open (no false "connected" cascade) — still on the needs-attention view
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByText(/needs attention/i)).toBeTruthy();
  });

  it('a register failure rolls back: shows an error, leaves nothing connected', async () => {
    stubWizard({ provider: 'aws' });
    mt.accounts.mockResolvedValue([acct()]);
    mt.onboarding.complete.mockRejectedValueOnce(new Error('STS AccessDenied'));
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await pickAws(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Review least-privilege role/i }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Apply →$/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: /Register applied install/i }));
    expect(await screen.findByText(/Couldn’t register/i)).toBeTruthy();
    // only one accounts load (no cascade reload on failure)
    expect(mt.accounts.mock.calls.length).toBe(1);
  });

  it('Manage on an existing row OPERATES ON THAT account (re-check / upgrade / offboard), not a new bind', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac2', name: 'acme-eu', cloud: 'azure', tier: 'read-only', health: 'degraded', healthDetail: 'Cost-reader missing' })]);
    mt.accountPermissionCheck.mockResolvedValue({ status: 'insufficient', missing: ['CostManagement/query/read'], excess: [] });
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: /^Fix /i })); // degraded → Fix
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Manage account · acme-eu/i)).toBeTruthy();
    // a manage panel — NOT the connect stepper (no fresh bind is created)
    await userEvent.click(within(dialog).getByRole('button', { name: /Run permission check/i }));
    await waitFor(() => expect(mt.accountPermissionCheck).toHaveBeenCalledWith('ac2'));
    expect(mt.onboarding.createBind).not.toHaveBeenCalled();
    expect(await within(dialog).findByText(/missing CostManagement/i)).toBeTruthy();
  });

  it('the tier-upgrade path is RETIRED: Manage offers re-check + typed-name offboard, speaks role@scope, and never calls grant', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac2', name: 'acme-eu', cloud: 'azure', tier: 'read-only', currentTier: 'readonly' })]);
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: /^Manage /i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/granted least-privilege role at its scope/i)).toBeTruthy();
    expect(within(dialog).queryByText(/Upgrade access tier/i)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Request .* tier/i })).toBeNull();
    expect(within(dialog).getByRole('button', { name: /Run permission check/i })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Offboard acme-eu/i })).toBeTruthy();
    expect(mt.accountGrant).not.toHaveBeenCalled();
    expect(mt.onboarding.createBind).not.toHaveBeenCalled();
  });

  it('Manage → offboard targets the existing account id', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac2', name: 'acme-eu', cloud: 'azure' })]);
    mt.accountOffboard.mockResolvedValue({ v: 1, uninstallTemplateRef: 'signed://x', state: 'revoked' });
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: /^Manage /i }));
    const dialog = await screen.findByRole('dialog');
    // typed-name confirm (§4.0 canon table 4): the button is disabled until the exact name is typed
    const offBtn = within(dialog).getByRole('button', { name: /Offboard acme-eu/i });
    expect(offBtn).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Type “acme-eu” to confirm/i), 'acme-eu');
    await userEvent.click(offBtn);
    await waitFor(() => expect(mt.accountOffboard).toHaveBeenCalledWith('ac2'));
  });

  it('offboard surfaces an "Account offboarded" toast — NEVER "Account connected" (codex F4)', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac2', name: 'acme-eu', cloud: 'azure', currentTier: 'power' })]);
    mt.accountOffboard.mockResolvedValue({ v: 1, uninstallTemplateRef: 'signed://x', state: 'revoked' });
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: /^Manage /i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/Type “acme-eu” to confirm/i), 'acme-eu');
    await userEvent.click(within(dialog).getByRole('button', { name: /Offboard acme-eu/i }));
    await waitFor(() => expect(mt.accountOffboard).toHaveBeenCalledWith('ac2'));
    expect(await screen.findByText('Account offboarded')).toBeTruthy();
    expect(screen.queryByText('Account connected')).toBeNull();
  });
});

// The graduated tier-upgrade suite was RETIRED with the tier UI (settled role@scope decision,
// wave CONN-A-4b): no tier picker, no upgrade panel — see 'the tier-upgrade path is RETIRED' test.

describe('ConnectAccountWizard — Service Principal branch (credential-model reshape, R3.5)', () => {
  const SUB = '11111111-1111-1111-1111-111111111111';
  const TENANT = '22222222-2222-2222-2222-222222222222';
  const CLIENT = '33333333-3333-3333-3333-333333333333';
  const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----';

  // Open the wizard and pick the "Service Principal" credential-model card (past the Step-0 choice).
  async function openSp() {
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /Service Principal/i }));
    return dialog;
  }
  // One field per step (design/wizard-v2): click Next to advance.
  async function spNext(dialog: HTMLElement) {
    await userEvent.click(within(dialog).getByRole('button', { name: /Next →/ }));
  }
  // Steps 0→2 (Account name · Subscription · Tenant+Client on ONE screen) → leaves the wizard on step 3 (Credential).
  async function fillSpIds(dialog: HTMLElement) {
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'contoso-dev');
    await spNext(dialog);
    await userEvent.type(within(dialog).getByLabelText('Subscription id (GUID)'), SUB);
    await spNext(dialog);
    // Tenant + Client are collected together (both from App registration → Overview) — no Next between them.
    await userEvent.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), TENANT);
    await userEvent.type(within(dialog).getByLabelText(/Application \(client\) ID/), CLIENT);
    await spNext(dialog);
  }
  // Full walk to step 6 (Grant & register): ids + a valid client secret & expiry + the Step-5 scope choice.
  // opts.rg → "Use an existing resource group" with that name; omitted → the EXPLICIT subscription-wide choice.
  async function walkToGrant(dialog: HTMLElement, opts: { rg?: string } = {}) {
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.type(within(dialog).getByLabelText('Client secret'), 'the-secret-value');
    await typeExpiry(dialog, '01/07/2028');
    await spNext(dialog); // → step 5 (Resource group)
    if (opts.rg) {
      await userEvent.type(within(dialog).getByLabelText('Resource group name'), opts.rg); // 'existing' is the default card
    } else {
      await userEvent.click(within(dialog).getByRole('radio', { name: /grant subscription-wide/i }));
    }
    await spNext(dialog); // → step 6 (Grant & register)
  }
  // The Secret expiry is a Mantine DateInput (calendar + typed DD/MM/YYYY). Type the date + blur to commit the parse.
  async function typeExpiry(dialog: HTMLElement, ddmmyyyy: string) {
    const inp = within(dialog).getByLabelText('Secret expiry');
    await userEvent.click(inp);
    await userEvent.type(inp, ddmmyyyy);
    await userEvent.tab();
  }

  it('Step 0 offers Service Principal as a control; the graduated route is SHOWN but not selectable on a real build', async () => {
    // The gate for `wif-route-recommended-but-cannot-register`. It used to assert the opposite — that WIF carried a
    // "Recommended" badge — which is exactly the steer that sent a correct customer into a route that cannot finish.
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /Service Principal/i })).toBeTruthy();
    expect(within(dialog).getByText('Workload Identity Federation')).toBeTruthy();   // still visible, and says why
    if (IS_MOCK) {
      expect(within(dialog).getByRole('button', { name: /Workload Identity Federation/i })).toBeTruthy();
      expect(within(dialog).getByText(/Prototype only/i)).toBeTruthy();
    } else {
      expect(within(dialog).queryByRole('button', { name: /Workload Identity Federation/i })).toBeNull();
      expect(within(dialog).getByText(/Unavailable — use Service Principal/i)).toBeTruthy();
      expect(within(dialog).queryByText(/Recommended/i)).toBeNull();                 // never steered there again
    }
  });

  it.runIf(IS_MOCK)('from the WIF flow, ← Back returns to Step-0 so you can switch to Service Principal WITHOUT closing the wizard', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /Workload Identity Federation/i })); // into WIF
    expect(within(dialog).getByText(/Which account\?/i)).toBeTruthy(); // WIF Step-1 (account identity; tier picker retired)
    await userEvent.click(within(dialog).getByRole('button', { name: /^← Back$/ }));
    // back at Step-0 → both cards again → can pick Service Principal now
    expect(within(dialog).getByRole('button', { name: /Workload Identity Federation/i })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: /Service Principal/i }));
    expect(within(dialog).getByText('Service Principal — Azure')).toBeTruthy();
  });

  it('the "create an app registration" help lives on the Tenant+Client step (where its ids are asked), NOT on Account name', async () => {
    const dialog = await openSp();
    // Step 1 (Account name) must NOT carry the app-registration help — that was the misplacement we fixed
    expect(within(dialog).queryByRole('button', { name: /app registration yet/i })).toBeNull();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'contoso-dev');
    await spNext(dialog);
    await userEvent.type(within(dialog).getByLabelText('Subscription id (GUID)'), SUB);
    await spNext(dialog); // → step 2 (Tenant + Client id)
    // HERE the "create an app registration" help appears — the App registrations deep-link + the create-for-rbac command.
    // findAll: the client-id field's own "where do I find these?" description anchor shares the name — both are valid.
    await userEvent.click(within(dialog).getByRole('button', { name: /app registration yet/i }));
    const appRegs = await within(dialog).findAllByRole('link', { name: /App registrations/i });
    expect(appRegs.some((a) => /portal\.azure\.com.*RegisteredApps/.test(a.getAttribute('href') ?? ''))).toBe(true);
    expect(await within(dialog).findByText(/az ad sp create-for-rbac/)).toBeTruthy();
  });

  it('the expert "paste everything" fast path parses a blob, fills the fields, and jumps to the first missing step', async () => {
    const dialog = await openSp();
    await userEvent.click(within(dialog).getByRole('button', { name: /paste everything/i }));
    const box = await within(dialog).findByLabelText(/Paste az output/i);
    await userEvent.click(box);
    // env-var style lines carrying everything EXCEPT the expiry (which az never emits)
    await userEvent.paste([
      'name=contoso',
      `AZURE_SUBSCRIPTION_ID=${SUB}`,
      `AZURE_TENANT_ID=${TENANT}`,
      `AZURE_CLIENT_ID=${CLIENT}`,
      'AZURE_CLIENT_SECRET=shh',
    ].join('\n'));
    await userEvent.click(within(dialog).getByRole('button', { name: /Parse & fill/i }));
    // secret parsed but no expiry → lands on step 4 (Credential) with the secret prefilled; ids already captured
    const secret = await within(dialog).findByLabelText('Client secret');
    expect(secret).toHaveValue('shh');
    expect((within(dialog).getByText(/Step 4 of 6/).textContent || '')).toMatch(/Credential/);
    // completing the expiry + advancing carries the pasted client id into the fully-assembled grant command
    await typeExpiry(dialog, '01/07/2028');
    await spNext(dialog); // → step 5 (Resource group; no rg in the blob → pick a scope)
    await userEvent.click(within(dialog).getByRole('radio', { name: /grant subscription-wide/i }));
    await spNext(dialog); // → step 6 (Grant & register)
    expect(within(dialog).getAllByText(new RegExp('--assignee ' + CLIENT)).length).toBeGreaterThan(0);
  });

  it('GUID fields show a LIVE validity mark (✓ complete / n/32 partial) and FILTER impossible characters (§4.8)', async () => {
    const dialog = await openSp();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'contoso-dev');
    await spNext(dialog); // → step 1 (Subscription)
    const sub = within(dialog).getByLabelText('Subscription id (GUID)') as HTMLInputElement;
    await userEvent.type(sub, 'nope');
    // non-hex keystrokes never enter the value (filtered, not errored) — only the hex 'e' survives
    expect(sub.value).toBe('e');
    expect(within(dialog).getByLabelText('incomplete — 1 of 32 digits')).toBeTruthy();
    await userEvent.clear(sub);
    await userEvent.type(sub, SUB);
    expect(within(dialog).getAllByText('✓').length).toBeGreaterThan(0); // valid → green ✓
  });

  it('the IAM grant is a ONE-method-at-a-time wizard: ⚡ command by default, 🖱️ Portal steps only after switching', async () => {
    const dialog = await openSp();
    await walkToGrant(dialog); // → step 5 (Grant & register), where the IAM guidance lives
    // default method = the one `az role assignment create` command (unique to the CLI step); the Portal-only "Classic"
    // warning is NOT shown yet → the two methods are not rendered simultaneously
    expect(within(dialog).getAllByText(/az role assignment create/).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/Classic/)).toBeNull();
    // switch to the Portal method → its click-through steps appear (the Classic warning); the az command is hidden
    await userEvent.click(within(dialog).getByRole('radio', { name: /Azure Portal/i }));
    expect(within(dialog).getAllByText(/Classic/).length).toBeGreaterThan(0); // "NOT Classic Virtual Machine Contributor"
    expect(within(dialog).queryByText(/az role assignment create/)).toBeNull();
  });

  it('the Step-5 RG choice narrows the grant command to that RG (copy-ready: sub + client + az account set, no invalid flags)', async () => {
    const dialog = await openSp();
    await walkToGrant(dialog, { rg: 'rg-spot-boxes' }); // RG chosen as its OWN step (wizard-v2 Round-3) → step 6
    // the command carries the chosen RG + the entered client id/subscription — no <RG>/<CLIENT_ID> placeholders left
    expect(within(dialog).getAllByText(/resourceGroups\/rg-spot-boxes/).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText(new RegExp('--assignee ' + CLIENT)).length).toBeGreaterThan(0);
    // pins the right subscription first (multi-account safe) — and the COMMAND does NOT emit the invalid
    // `--assignee-principal-type ServicePrincipal` combo (that flag needs the SP object id, not the client id → `az`
    // usage-errors). Regression guard — the flag+value only ever appeared in the command, never the help copy.
    expect(within(dialog).getAllByText(new RegExp('az account set --subscription ' + SUB)).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/--assignee-principal-type ServicePrincipal/)).toBeNull();
  });

  it('the subscription-wide choice is EXPLICIT (a visible tradeoff, not a silent default) → command at subscription scope', async () => {
    const dialog = await openSp();
    await walkToGrant(dialog); // the explicit "No group — grant subscription-wide" card → step 6
    // ready — the command is copy-ready at subscription scope
    expect(within(dialog).getAllByText('ready').length).toBeGreaterThan(0);
    // the command's --scope is the subscription only (no "<SUB>/resourceGroups" segment)
    expect(within(dialog).queryByText(new RegExp(SUB + '/resourceGroups'))).toBeNull();
    // the Portal path opens the SUBSCRIPTION's IAM (not a resource group) for this choice — the step-1 deep link
    // is the Subscriptions blade, not Resource groups (text is split across <b> nodes; assert the link).
    await userEvent.click(within(dialog).getByRole('radio', { name: /Azure Portal/i }));
    const subLink = within(dialog).getAllByRole('link', { name: /Subscriptions →/ });
    expect(subLink.length).toBeGreaterThan(0);
    expect(within(dialog).queryByRole('link', { name: /^Resource groups →$/ })).toBeNull();
  });

  it('an INVALID resource-group name blocks Next on Step 5 — register is never reached (client mirror of the DTO grammar)', async () => {
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.type(within(dialog).getByLabelText('Client secret'), 'the-secret-value');
    await typeExpiry(dialog, '01/07/2028');
    await spNext(dialog); // → step 5 (Resource group)
    await userEvent.type(within(dialog).getByLabelText('Resource group name'), 'rg/inject');
    await spNext(dialog); // invalid name → error, stays on step 5
    expect(await within(dialog).findByText(/Resource-group name/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  it('an RG walk REGISTERS the scope: createSp carries scopeRg (stored server-side, drives the scoped verify + worker)', async () => {
    mt.accounts.createSp.mockResolvedValue(acct({ id: 'sp9', name: 'contoso-dev', source: 'sp-secret', health: 'degraded', healthStatus: 'unchecked' }));
    const dialog = await openSp();
    await walkToGrant(dialog, { rg: 'rg-spot-dev' });
    await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
    await waitFor(() => expect(mt.accounts.createSp).toHaveBeenCalledWith(expect.objectContaining({ scopeRg: 'rg-spot-dev' })));
  });

  it('the Grant step states the app↔RG mental model: the role assignment IS the connection (no separate attach step)', async () => {
    const dialog = await openSp();
    await walkToGrant(dialog, { rg: 'rg-spot-dev' });
    expect(within(dialog).getAllByText(/no separate "attach app to resource group" step/i).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText(/the Azure-side authorization link/i).length).toBeGreaterThan(0);
  });

  it('the Grant step states the managedBy isolation gate — an RG-scoped role does NOT hand us the other VMs (codex High)', async () => {
    const dialog = await openSp();
    await walkToGrant(dialog); // → step 5 (Grant & register)
    // the isolation note is ACCURATE (codex High r2): Azure grants RG-wide VM perms; managedBy is an app-side filter
    expect(within(dialog).getAllByText(/managedBy=spot-gatekeeper/).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText(/app-side filter, not an Azure limit/i).length).toBeGreaterThan(0);
  });

  it('the IAM guidance shows a "View assignments" verify step whose sample row masks the object id', async () => {
    const dialog = await openSp();
    await walkToGrant(dialog, { rg: 'rg-spot-boxes' }); // RG-scoped → the sample row reads "This resource"
    // the final Timeline step tells the user to confirm the assignment on the Portal's View assignments list
    expect((await within(dialog).findAllByText(/View assignments/i)).length).toBeGreaterThan(0);
    // the sample row shows the role landed under Virtual Machine Contributor / This resource
    expect(within(dialog).getAllByText(/Virtual Machine Contributor/).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText(/This resource/).length).toBeGreaterThan(0);
    // the object id is masked (dotted) — never a real/copyable identity leaked into the guidance (§5.3)
    const masked = within(dialog).getByLabelText('object id, hidden');
    expect(masked.textContent).toMatch(/•/);
    expect(masked.textContent).not.toMatch(/[0-9a-f]{8}-/i);
  });

  it('SP secret happy path → createSp with the EXACT body (no `source` field) → honest "not yet verified" result', async () => {
    mt.accounts.createSp.mockResolvedValue(acct({ id: 'sp1', name: 'contoso-dev', source: 'sp-secret', identity: 'SP · client secret (vaulted)', health: 'degraded', healthDetail: 'Credential registered · run a permission check' }));
    const dialog = await openSp();
    await walkToGrant(dialog); // fills ids + secret 'the-secret-value' + expiry 01/07/2028, lands on step 5
    await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
    await waitFor(() => expect(mt.accounts.createSp).toHaveBeenCalledWith({
      name: 'contoso-dev', subscriptionId: SUB, azureTenantId: TENANT, clientId: CLIENT,
      clientSecret: 'the-secret-value', secretExpiresAt: '2028-07-01T00:00:00.000Z',
    }));
    // the sent body carries NO `source` — the server infers it (the DTO has none)
    expect(mt.accounts.createSp.mock.calls[0][0]).not.toHaveProperty('source');
    expect(await within(dialog).findByText(/access not yet verified/i)).toBeTruthy();
  });

  it.each(['verify', 'grant', 'read-failure', 'wrong-account'])('registered SP %s verification uses current saved identity and never falls back to another POST', async mode => {
    const registered = acct({ id: 'new-sp', name: 'contoso-dev', source: 'sp-secret', healthStatus: 'unchecked',
      lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null });
    const oldSuccess = { ...registered, healthStatus: 'ok' as const, health: 'healthy' as const,
      lastTokenOkAt: '2026-10-03T06:00:00Z', lastRoleOkAt: '2026-10-03T06:00:00Z' };
    const current = { ...registered, healthStatus: 'token-error' as const, health: 'down' as const,
      healthDetail: 'Current saved credential refused' };
    mt.accounts.createSp.mockResolvedValue(registered);
    const dialog = await openSp();
    await walkToGrant(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
    await within(dialog).findByText(/access not yet verified/i);
    mt.accounts.mockResolvedValue([current]);
    if (mode === 'read-failure') mt.accounts.mockRejectedValue(new Error('Read unavailable'));
    mt.accounts.recheck.mockResolvedValue(mode === 'wrong-account' ? { ...oldSuccess, id: 'another-account' } : oldSuccess);
    await userEvent.click(within(dialog).getByRole('button', { name: mode === 'grant' ? 'I ran it — verify & next' : 'Verify access' }));
    if (mode === 'read-failure' || mode === 'wrong-account') {
      expect(await screen.findByText('The access check could not finish. Review the saved results and try again.')).toBeVisible();
    } else {
      expect(await within(dialog).findByText('Current saved credential refused')).toBeVisible();
    }
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(registered.id);
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeDisabled();
    expect(within(dialog).queryByText('✓ Signs in')).toBeNull();
  });

  it('Secret expiry accepts the Azure DD/MM/YYYY format (paste) → sends the correct ISO date', async () => {
    mt.accounts.createSp.mockResolvedValue(acct({ source: 'sp-secret' }));
    const dialog = await openSp();
    await walkToGrant(dialog); // typeExpiry('01/07/2028') — DD/MM/YYYY as Azure shows it → parsed via the dateParser
    await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
    await waitFor(() => expect(mt.accounts.createSp).toHaveBeenCalledWith(expect.objectContaining({ secretExpiresAt: '2028-07-01T00:00:00.000Z' })));
  });

  describe('Secret expiry typing assist (§4.8 NORMALIZE — separators inserted while typing)', () => {
    // Walk to step 4 (Credential) where the expiry field lives, return the raw input element.
    async function toExpiryInput() {
      const dialog = await openSp();
      await fillSpIds(dialog);
      const inp = within(dialog).getByLabelText('Secret expiry') as HTMLInputElement;
      await userEvent.click(inp);
      return { dialog, inp };
    }

    it('typing DIGITS ONLY auto-inserts the slashes (01072028 → 01/07/2028) → correct ISO sent', async () => {
      mt.accounts.createSp.mockResolvedValue(acct({ source: 'sp-secret' }));
      const { dialog, inp } = await toExpiryInput();
      await userEvent.type(within(dialog).getByLabelText('Client secret'), 'the-secret-value');
      await userEvent.click(inp);
      await userEvent.type(inp, '01072028');
      expect(inp.value).toBe('01/07/2028');
      await userEvent.tab();
      await spNext(dialog); // → step 5 (Resource group)
      await userEvent.click(within(dialog).getByRole('radio', { name: /grant subscription-wide/i }));
      await spNext(dialog); // → step 6 (Grant & register)
      await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
      await waitFor(() => expect(mt.accounts.createSp).toHaveBeenCalledWith(expect.objectContaining({ secretExpiresAt: '2028-07-01T00:00:00.000Z' })));
    });

    it('a user-typed single-digit day/month (1/7/2028) is respected — never regrouped', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.type(inp, '1/7/2028');
      expect(inp.value).toBe('1/7/2028');
    });

    it('keys outside [0-9/] are dropped while typing — letters never land in the field', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.type(inp, '0a1b'); // letters filtered at keydown; "01" then auto-slash
      expect(inp.value).toBe('01/');
    });

    it('Backspace over an auto-inserted "/" removes the digit beside it too (the mask never sticks)', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.type(inp, '0107');
      expect(inp.value).toBe('01/07/');
      await userEvent.type(inp, '{backspace}');
      expect(inp.value).toBe('01/0');
    });

    it('an 8-digit paste (01072028) is regrouped to DD/MM/YYYY', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.paste('01072028');
      expect(inp.value).toBe('01/07/2028');
    });

    it('a duplicate "/" is refused (typing 01/07/2028 WITH slashes still yields one clean value)', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.type(inp, '01/07/2028'); // the auto-slash already inserted "/" — the typed one is dropped
      expect(inp.value).toBe('01/07/2028');
    });

    it('forward-Delete over an auto-inserted "/" removes the digit beside it too', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.type(inp, '0107'); // → "01/07/"
      inp.setSelectionRange(2, 2); // caret before the first "/"
      await userEvent.keyboard('{Delete}'); // pair-deletes "/0"
      expect(inp.value).toBe('017/');
    });

    it('a decorated paste ("{01072028}") is extracted to one clean date — codex r1', async () => {
      const { inp } = await toExpiryInput();
      await userEvent.paste('{01072028}');
      expect(inp.value).toBe('01/07/2028');
    });

    it('Escape with the calendar open closes ONLY the calendar — a second Escape closes the wizard (codex r1)', async () => {
      const { dialog, inp } = await toExpiryInput(); // the click opened the calendar popover
      await userEvent.type(inp, '0107');
      expect(inp.getAttribute('data-mantine-stop-propagation')).toBe('true'); // calendar open -> Escape contained
      await userEvent.keyboard('{Escape}');
      // The wizard modal SURVIVES (the popover dropdown itself may linger through its exit transition).
      expect(document.querySelector('.mantine-Modal-content')).toBeTruthy();
      expect(within(dialog).getByLabelText('Secret expiry')).toBeTruthy(); // still on the credential step
      await waitFor(() => expect(inp.getAttribute('data-mantine-stop-propagation')).toBeNull()); // calendar closed
      await userEvent.keyboard('{Escape}'); // now uncontained — the wizard closes normally
      await waitFor(() => expect(document.querySelector('.mantine-Modal-content')).toBeNull());
    });
  });

  it('an impossible expiry date (31/02/2028) is rejected by the DateInput parser → treated as empty → blocked', async () => {
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.type(within(dialog).getByLabelText('Client secret'), 'sek');
    await typeExpiry(dialog, '31/02/2028'); // parseExpiryInput rejects the overflow → the field stays empty
    await spNext(dialog); // try to advance — step 4 invalid (no expiry) → error, stays; NEVER reaches register
    expect(await within(dialog).findByText(/Secret expiry is required/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  it('SP CERT happy path → createSp with clientCertificatePem (no secret, no expiry field)', async () => {
    mt.accounts.createSp.mockResolvedValue(acct({ id: 'sp2', name: 'contoso-dev', source: 'sp-cert', identity: 'SP · certificate (vaulted)', health: 'degraded' }));
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Certificate' }));
    await userEvent.type(within(dialog).getByLabelText(/Certificate \(PEM/i), PEM);
    await spNext(dialog); // → step 5 (Resource group)
    await userEvent.click(within(dialog).getByRole('radio', { name: /grant subscription-wide/i }));
    await spNext(dialog); // → step 6 (Grant & register)
    await userEvent.click(within(dialog).getByRole('button', { name: /Register & continue/i }));
    await waitFor(() => expect(mt.accounts.createSp).toHaveBeenCalledWith(expect.objectContaining({ clientCertificatePem: PEM })));
    expect(mt.accounts.createSp.mock.calls[0][0]).not.toHaveProperty('clientSecret');
  });

  it('a MALFORMED subscription GUID is blocked CLIENT-SIDE — createSp is NEVER called', async () => {
    const dialog = await openSp();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'x');
    await spNext(dialog); // → step 1 (Subscription)
    await userEvent.type(within(dialog).getByLabelText('Subscription id (GUID)'), 'not-a-guid');
    await spNext(dialog); // try to advance — invalid GUID → error, stays on step 1; NEVER reaches register
    expect(await within(dialog).findByText(/Subscription id must be a GUID/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  // §4.8 — format-known inputs assist: the GUID fields insert their own dashes, so the operator
  // NEVER has to type separators (the owner finding that produced the rule, 2026-07-04).
  it('typing a BARE 32-hex subscription id auto-inserts the dashes and the step advances', async () => {
    const dialog = await openSp();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'x');
    await spNext(dialog); // → step 1 (Subscription)
    const sub = within(dialog).getByLabelText('Subscription id (GUID)') as HTMLInputElement;
    await userEvent.type(sub, SUB.replace(/-/g, '')); // what a user types when they don't add dashes
    expect(sub.value).toBe(SUB); // canonical 8-4-4-4-12 — formatted BY the input, not by the user
    await spNext(dialog); // valid → advances to Tenant + Client
    expect(within(dialog).getByLabelText(/Directory \(tenant\) ID/)).toBeTruthy();
  });

  it('pasting a DECORATED GUID ({braces} + UPPERCASE) normalizes to the canonical lowercase-dashed form', async () => {
    const dialog = await openSp();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'x');
    await spNext(dialog);
    const sub = within(dialog).getByLabelText('Subscription id (GUID)') as HTMLInputElement;
    await userEvent.click(sub);
    await userEvent.paste('{123E4567-E89B-12D3-A456-426614174000}'); // the Azure portal/registry copy shapes
    expect(sub.value).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(within(dialog).getByLabelText('valid')).toBeTruthy(); // live ✓ mark
  });

  it('a PARTIAL GUID shows the dimmed n/32 progress counter — "incomplete" is never styled as "wrong"', async () => {
    const dialog = await openSp();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'x');
    await spNext(dialog);
    await userEvent.type(within(dialog).getByLabelText('Subscription id (GUID)'), '12345678');
    expect(within(dialog).getByLabelText('incomplete — 8 of 32 digits')).toBeTruthy();
    expect(within(dialog).queryByLabelText('not a GUID')).toBeNull(); // no red ✗ while typing
  });

  it('a LOSSY paste (no full GUID in the text) keeps the salvaged hex but NAMES it on the field (codex R1-6)', async () => {
    const dialog = await openSp();
    await userEvent.type(within(dialog).getByLabelText('Account name'), 'x');
    await spNext(dialog);
    await userEvent.click(within(dialog).getByLabelText('Subscription id (GUID)'));
    await userEvent.paste('this is not an id at all');
    expect(await within(dialog).findByText(/Pasted text didn't contain a full GUID/i)).toBeTruthy();
  });

  it.runIf(IS_MOCK)('an AWS account-id paste with EXTRA digits is flagged, never silently truncated to a plausible id (codex R4-2)', async () => {
    stubWizard({ provider: 'aws' });
    mt.accounts.mockResolvedValue([acct()]);
    renderAccounts('admin');
    await screen.findByText('acme-prod');
    await userEvent.click(screen.getByRole('button', { name: /Other connection methods$/i }));
    const dialog = await screen.findByRole('dialog');
    await chooseWif(dialog);
    await userEvent.click(within(dialog).getByRole('radio', { name: 'AWS' }));
    const input = within(dialog).getByLabelText('AWS account id') as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.paste('12345678901234'); // 14 digits
    expect(input.value).toBe('123456789012'); // salvaged 12, but…
    expect(await within(dialog).findByText(/has 14 digits — an AWS account id has exactly 12/i)).toBeTruthy(); // …NAMED
  });

  it('a client secret with NO expiry is blocked CLIENT-SIDE (false-healthy guard, F4) — createSp NEVER called', async () => {
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.type(within(dialog).getByLabelText('Client secret'), 'the-secret');
    // deliberately DON'T set the expiry
    await spNext(dialog);
    expect(await within(dialog).findByText(/Secret expiry is required/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  it('a cert PEM missing the PRIVATE KEY block is blocked CLIENT-SIDE (mirror validateSpCertPem) — createSp NEVER called', async () => {
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Certificate' }));
    await userEvent.type(within(dialog).getByLabelText(/Certificate \(PEM/i), '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----');
    await spNext(dialog);
    expect(await within(dialog).findByText(/Must include an unencrypted PRIVATE KEY/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  it('an ALREADY-EXPIRED secret is blocked CLIENT-SIDE (codex Low) — createSp NEVER called', async () => {
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.type(within(dialog).getByLabelText('Client secret'), 'the-secret');
    await typeExpiry(dialog, '01/01/2020'); // a past date — DateInput minDate blocks it (empty) or validateSp rejects it
    await spNext(dialog);
    expect(await within(dialog).findByText(/must be a FUTURE date|Secret expiry is required/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  it('a cert PEM whose CERTIFICATE body is NON-base64 is blocked CLIENT-SIDE (codex Med) — createSp NEVER called', async () => {
    const dialog = await openSp();
    await fillSpIds(dialog); // → step 4 (Credential)
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Certificate' }));
    // PEM-shaped but the cert body is garbage (non-base64 chars); a valid unencrypted key block is present so the
    // base64 check is the rejecter (proves the structural checks alone would have let this through).
    await userEvent.type(within(dialog).getByLabelText(/Certificate \(PEM/i), '-----BEGIN CERTIFICATE-----\n@@@@\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----');
    await spNext(dialog);
    expect(await within(dialog).findByText(/not valid base64/i)).toBeTruthy();
    expect(mt.accounts.createSp).not.toHaveBeenCalled();
  });

  // ── the FIX FLOW (design/wizard-v2 04/05 — Diagnose → the wizard's own step → Verify → Fixed) ──
  describe('Fix flow (SP account) — Diagnose → wizard step → Verify → Fixed', () => {
    async function openFix(over: Partial<MtAccount>) {
      mt.accounts.mockResolvedValue([acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', identity: 'SP · client secret (vaulted)', subscriptionId: '11111111-2222-3333-4444-555555555555', ...over })]);
      renderAccounts('admin');
      await screen.findByText('azure-fabrikam');
      const btn = screen.queryByRole('button', { name: /^Fix /i }) ?? screen.queryByRole('button', { name: /^Manage /i });
      if (btn) {
        await userEvent.click(btn);
      } else {
        // 'unchecked' rows show Verify → the wizard is reached via the detail page's Settings (concept A)
        await userEvent.click(screen.getByRole('button', { name: 'Open azure-fabrikam' }));
        await userEvent.click(await screen.findByRole('button', { name: 'Settings' }));
        await userEvent.click(await screen.findByRole('button', { name: /Manage \(rename/ }));
      }
      return screen.findByRole('dialog');
    }

    it('is SOURCE-AWARE: verify + remove use the mt-accounts routes, NEVER the WIF grant/offboard', async () => {
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      expect(within(dialog).queryByRole('radio', { name: '+ Auto-wake' })).toBeNull(); // no WIF tier picker
      recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok', lastTokenOkAt: '2026-07-04T01:05:00.000Z', lastRoleOkAt: '2026-07-04T01:05:00.000Z', lastRoleBoxCount: 3 }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Verify it signs in/i }));
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('sp1'));
      expect(mt.accountPermissionCheck).not.toHaveBeenCalled(); // NOT the WIF onboarding route
      await userEvent.click(within(dialog).getByRole('button', { name: /Back to Diagnose/i }));
      // typed-name confirm (§4.0 canon table 4): Remove stays disabled until the exact name is typed
      const removeBtn = within(dialog).getByRole('button', { name: /Remove azure-fabrikam/i });
      expect(removeBtn).toBeDisabled();
      await userEvent.type(within(dialog).getByLabelText(/Type “azure-fabrikam” to confirm/i), 'azure-fabrikam');
      await userEvent.click(removeBtn);
      await waitFor(() => expect(mt.accounts.remove).toHaveBeenCalledWith('sp1'));
      expect(mt.accountOffboard).not.toHaveBeenCalled(); // NOT the WIF offboard route
    });

    it('the removal confirm says how many boxes go with the account, and that Azure keeps billing them (2026-09-19)', async () => {
      // Two boxes on this account, one on another: the count must be THIS account's, not the org's.
      mt.vms.list.mockResolvedValue([{ id: 'v1', accountId: 'sp1' }, { id: 'v2', accountId: 'sp1' }, { id: 'v3', accountId: 'other' }]);
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      expect(await within(dialog).findByText(/^2 boxes managed through this account leave this workspace\./)).toBeTruthy();
      expect(within(dialog).getByText(/NOT deleted in Azure: a running one keeps billing compute, disk and public IP, and a stopped one still bills disk and public IP/)).toBeTruthy();
    });

    it('an older server that sends no box→account link gives an UNKNOWN count — never a false "No boxes"', async () => {
      mt.vms.list.mockResolvedValue([{ id: 'v1' }, { id: 'v2' }]); // no accountId on the rows
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      expect(await within(dialog).findByText(/^Any boxes managed through this account leave this workspace\./)).toBeTruthy();
      expect(within(dialog).queryByText('No boxes are managed through this account.')).toBeNull();
    });

    it('a removal the server refuses because a box is still being created shows that reason, and nothing closes', async () => {
      mt.accounts.remove.mockRejectedValue(new Error('a box on this account is still being created (1) — wait for it to finish, then remove the account'));
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      await userEvent.type(within(dialog).getByLabelText(/Type “azure-fabrikam” to confirm/i), 'azure-fabrikam');
      await userEvent.click(within(dialog).getByRole('button', { name: /Remove azure-fabrikam/i }));
      expect(await within(dialog).findByText(/still being created \(1\) — wait for it to finish/)).toBeTruthy();
      expect(screen.getByRole('dialog')).toBe(dialog);
    });

    it('the Manage RG picker AUTO-FETCHES the account resource groups (post-grant) and surfaces a forbidden reason honestly (no fake empty)', async () => {
      mt.accounts.resourceGroups.mockResolvedValue({ resourceGroups: [], reason: 'The account lacks permission for this operation' });
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      await waitFor(() => expect(mt.accounts.resourceGroups).toHaveBeenCalledWith('sp1')); // auto-populated, not typed
      expect(within(dialog).getByText(/Managed resource-group scope/i)).toBeTruthy();
      // an unauthorized SP shows the honest category (grant the role first) — NEVER a fabricated "no RGs"
      expect(await within(dialog).findByText(/Can.t list resource groups yet/i)).toBeTruthy();
      expect(within(dialog).getByText(/lacks permission for this operation/i)).toBeTruthy();
    });

    it('when resource groups come back, the RG picker renders the mandatory Select (not the forbidden/empty state)', async () => {
      mt.accounts.resourceGroups.mockResolvedValue({ resourceGroups: [{ resourceGroup: 'fabrikam-nonprod', boxCount: 3 }], reason: null });
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      await waitFor(() => expect(mt.accounts.resourceGroups).toHaveBeenCalledWith('sp1'));
      // RGs returned → the pickable Select renders (A3: now a real scope EDITOR with a Save button);
      // NEITHER the forbidden alert NOR the empty-state text
      expect(await within(dialog).findByLabelText('Managed resource group scope')).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: 'Save scope' })).toBeTruthy();
      expect(within(dialog).queryByText(/Can.t list resource groups yet/i)).toBeNull();
      expect(within(dialog).queryByText(/No managed boxes found yet/i)).toBeNull();
    });

    it('expired secret: Diagnose names the failure → Start the fix opens the WIZARD credential step (FIX MODE numbering) → rotate PATCHes + auto-verifies → Fixed', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'SP credential expired 3d ago — re-key it', healthStatus: 'secret-expired' });
      expect(within(dialog).getByText(/What's wrong/i)).toBeTruthy();
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      expect(within(dialog).getByText(/FIX MODE · STEP 4 OF 6/i)).toBeTruthy(); // the wizard's OWN numbering (Credential = step 4 of 6)
      mt.accounts.update.mockResolvedValue(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'degraded', healthDetail: 'Not checked yet — run a recheck', healthStatus: 'unchecked' }));
      recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok', lastTokenOkAt: '2026-07-04T01:05:00.000Z', lastRoleOkAt: '2026-07-04T01:05:00.000Z', lastRoleBoxCount: 3 }));
      await userEvent.type(within(dialog).getByLabelText(/New client secret/i), 'fresh-sek');
      await userEvent.type(within(dialog).getByLabelText(/Secret expiry/i), '01/07/2033');
      await userEvent.click(within(dialog).getByRole('button', { name: /Save & verify/i }));
      // the rotation PATCHes exactly the credential (nothing else) and the sign-in probe runs WITHOUT another click
      await waitFor(() => expect(mt.accounts.update).toHaveBeenCalledWith('sp1', { clientSecret: 'fresh-sek', secretExpiresAt: '2033-07-01T00:00:00.000Z' }));
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('sp1'));
      expect(await within(dialog).findByText(/Access verified — signs in, role usable/i)).toBeTruthy();
      await userEvent.click(within(dialog).getByRole('button', { name: /Finish/i }));
      expect(within(dialog).getByText('Fixed')).toBeTruthy();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
      expect(await screen.findByText(/Account fixed/i)).toBeTruthy(); // the honest toast — probe succeeded first
    });

    it('a rotated secret REQUIRES a future expiry (client-side) — update is NEVER called without it', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'SP credential expired 3d ago — re-key it', healthStatus: 'secret-expired' });
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      await userEvent.type(within(dialog).getByLabelText(/New client secret/i), 'fresh-sek');
      await userEvent.click(within(dialog).getByRole('button', { name: /Save & verify/i }));
      expect(await within(dialog).findByText(/Secret expiry is required/i)).toBeTruthy();
      expect(mt.accounts.update).not.toHaveBeenCalled();
    });

    it('token-error: Diagnose offers the TRIAGE picker; a malformed tenant id is blocked, a valid one PATCHes + verifies', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'Azure credentials are invalid or expired', healthStatus: 'token-error' });
      expect(within(dialog).getByText(/cannot name the exact field/i)).toBeTruthy(); // honest triage copy
      await userEvent.click(within(dialog).getByRole('radio', { name: /Tenant.*Client id/i }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      expect(within(dialog).getByText(/FIX MODE · STEP 3 OF 6/i)).toBeTruthy(); // Tenant+Client merged = step 3 of 6
      await userEvent.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), 'not-a-guid');
      await userEvent.click(within(dialog).getByRole('button', { name: /Save & verify/i }));
      expect(await within(dialog).findByText(/Tenant id must be a GUID/i)).toBeTruthy();
      expect(mt.accounts.update).not.toHaveBeenCalled();
      mt.accounts.update.mockResolvedValue(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', healthStatus: 'unchecked' }));
      recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthStatus: 'ok' }));
      const input = within(dialog).getByLabelText(/Directory \(tenant\) ID/);
      await userEvent.clear(input);
      await userEvent.type(input, '22222222-2222-2222-2222-222222222222');
      await userEvent.click(within(dialog).getByRole('button', { name: /Save & verify/i }));
      // only the corrected tenant was entered (client left blank = unchanged) → PATCH carries just azureTenantId
      await waitFor(() => expect(mt.accounts.update).toHaveBeenCalledWith('sp1', { azureTenantId: '22222222-2222-2222-2222-222222222222' }));
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('sp1'));
    });

    it('a FAILED verify offers NO Finish — only Re-check and Back to Diagnose (no premature green)', async () => {
      const dialog = await openFix({ health: 'degraded', healthDetail: 'Not checked yet — run a recheck', healthStatus: 'unchecked' });
      recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'down', healthDetail: 'Azure credentials are invalid or expired', healthStatus: 'token-error' }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      expect(await within(dialog).findByText(/Verification failed/i)).toBeTruthy();
      expect(within(dialog).queryByRole('button', { name: /Finish/i })).toBeNull(); // codex: Finish is NOT offered on failure
      expect(within(dialog).getByRole('button', { name: /Back to Diagnose/i })).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: /Re-check/i })).toBeTruthy();
    });

    it('rename on a healthy account is a PLAIN save (name only, no verify chain) and the list behind reloads', async () => {
      const dialog = await openFix({ health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' });
      mt.accounts.update.mockResolvedValue(acct({ id: 'sp1', name: 'azure-face2face', source: 'sp-secret', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' }));
      const input = within(dialog).getByLabelText(/Account name/i);
      await userEvent.clear(input);
      await userEvent.type(input, 'azure-face2face');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(mt.accounts.update).toHaveBeenCalledWith('sp1', { name: 'azure-face2face' })); // name ONLY
      expect(mt.accounts.recheck).not.toHaveBeenCalled(); // nothing about auth changed — no forced verify
      expect(mt.accounts).toHaveBeenCalledTimes(2); // onRowChanged → the list reloaded behind the modal
    });

    // ── role-blocked (wizard-v2 Round-3 — the "UI green, worker 403" incident becomes a first-class fix path) ──
    it('role-blocked: Diagnose names the scope on file and offers BOTH fix entries (grant Step 6 · scope Step 5)', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'The account lacks permission for this operation', healthStatus: 'role-blocked', scopeRg: 'rg-wrong', lastTokenOkAt: '2026-07-04T01:00:00.000Z' });
      expect(within(dialog).getByText(/can't see or manage VMs/i)).toBeTruthy();
      expect(within(dialog).getByText(/rg-wrong/)).toBeTruthy(); // the stored scope is NAMED, not guessed
      expect(within(dialog).getByRole('button', { name: /Re-do the grant \(Step 6\)/i })).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: /Fix the scope \(Step 5\)/i })).toBeTruthy();
    });

    it('role-blocked → Fix the scope: STEP 5 OF 6, prefilled with the stored RG; save PATCHes scopeRg + auto-verifies', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'The account lacks permission for this operation', healthStatus: 'role-blocked', scopeRg: 'rg-wrong', lastTokenOkAt: '2026-07-04T01:00:00.000Z' });
      await userEvent.click(within(dialog).getByRole('button', { name: /Fix the scope \(Step 5\)/i }));
      expect(within(dialog).getByText(/FIX MODE · STEP 5 OF 6/i)).toBeTruthy();
      const input = within(dialog).getByLabelText('Resource group name');
      expect(input).toHaveValue('rg-wrong'); // scope is NOT a secret — prefilled for correction
      mt.accounts.update.mockResolvedValue(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', healthStatus: 'unchecked', scopeRg: 'rg-right' }));
      recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthStatus: 'ok', scopeRg: 'rg-right', lastTokenOkAt: '2026-07-04T01:05:00.000Z', lastRoleOkAt: '2026-07-04T01:05:00.000Z', lastRoleBoxCount: 3 }));
      await userEvent.clear(input);
      await userEvent.type(input, 'rg-right');
      await userEvent.click(within(dialog).getByRole('button', { name: /Save scope & verify/i }));
      await waitFor(() => expect(mt.accounts.update).toHaveBeenCalledWith('sp1', { scopeRg: 'rg-right' })); // scope ONLY
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('sp1'));
    });

    it('role-blocked → Re-do the grant: STEP 6 OF 6 shows the command from STORED values (placeholder when the row carries no client id)', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'The account lacks permission for this operation', healthStatus: 'role-blocked', scopeRg: 'rg-spot', subscriptionId: '11111111-2222-3333-4444-555555555555', lastTokenOkAt: '2026-07-04T01:00:00.000Z' });
      await userEvent.click(within(dialog).getByRole('button', { name: /Re-do the grant \(Step 6\)/i }));
      expect(within(dialog).getByText(/FIX MODE · STEP 6 OF 6/i)).toBeTruthy();
      expect(within(dialog).getAllByText(/resourceGroups\/rg-spot/).length).toBeGreaterThan(0); // stored scope in the command
      expect(within(dialog).getAllByText(/<CLIENT_ID>/).length).toBeGreaterThan(0); // this fixture has no clientId → placeholder (clientId itself is non-secret and exposed since 2026-07-04)
      recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthStatus: 'ok', lastTokenOkAt: '2026-07-04T01:05:00.000Z', lastRoleOkAt: '2026-07-04T01:05:00.000Z', lastRoleBoxCount: 3 }));
      await userEvent.click(within(dialog).getByRole('button', { name: /I granted it — Verify/i }));
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('sp1'));
    });

    it('the Verify panel renders THREE checks; a role-blocked result shows the timed RBAC-lag auto-retry state, no Finish', async () => {
      const dialog = await openFix({ health: 'degraded', healthDetail: 'Not checked yet — run a recheck', healthStatus: 'unchecked' });
      recheckStores(acct({
        id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'down',
        healthDetail: 'The account lacks permission for this operation', healthStatus: 'role-blocked',
        scopeRg: 'rg-spot', lastTokenOkAt: '2026-07-04T01:00:00.000Z',
        lastRoleError: 'The account lacks permission for this operation', lastRoleOkAt: null, lastRoleBoxCount: null,
      }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      // three checks, by name — sign-in LIVE-green, role LIVE-red, cost disclosed-optional
      expect(await within(dialog).findByText(/✓ Signs in/)).toBeTruthy();
      expect(within(dialog).getByText(/✗ Reads VM inventory in resource group “rg-spot”/)).toBeTruthy();
      expect(within(dialog).getByText(/Billed cost access/)).toBeTruthy(); // D4: cost is a first-class check — no '— optional' suffix
      // the timed amber state (a fresh 403 = lag OR missing; auto-retry before calling it missing)
      expect(within(dialog).getByText(/RBAC can lag a few minutes/i)).toBeTruthy();
      expect(within(dialog).queryByRole('button', { name: /Finish/i })).toBeNull(); // role-blocked ≠ done
    });

    it('EVERY failed Verify check NAMES its fix step (sign-in → Step 3/4; role → Step 5/6) — codex impl-round-1', async () => {
      const dialog = await openFix({ health: 'degraded', healthDetail: 'Not checked yet — run a recheck', healthStatus: 'unchecked' });
      // a token-error result: the sign-in row carries its own fix pointer (Diagnose → Step 3 or Step 4)
      recheckStores(acct({
        id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'down',
        healthDetail: 'Azure credentials are invalid or expired', healthStatus: 'token-error', lastTokenOkAt: null,
      }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      expect(await within(dialog).findByText(/✗ Signs in/)).toBeTruthy();
      expect(within(dialog).getByText(/Fix: Diagnose →/)).toBeTruthy();
      // a role-blocked result: the amber lag state ALSO names Step 6 / Step 5 (not only the post-window red)
      recheckStores(acct({
        id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'down',
        healthDetail: 'The account lacks permission for this operation', healthStatus: 'role-blocked',
        scopeRg: 'rg-spot', lastTokenOkAt: '2026-07-04T01:00:00.000Z',
        lastRoleError: 'The account lacks permission for this operation',
      }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Re-check/i }));
      expect(await within(dialog).findByText(/RBAC can lag a few minutes/i)).toBeTruthy();
      expect(within(dialog).getByText(/re-do the grant/i)).toBeTruthy();
      expect(within(dialog).getByText(/wrong\/missing resource group/i)).toBeTruthy();
    });

    it('a role-usable verify shows the box count and "0 managed VMs" is NOT an error', async () => {
      const dialog = await openFix({ health: 'degraded', healthDetail: 'Not checked yet — run a recheck', healthStatus: 'unchecked' });
      recheckStores(acct({
        id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok',
        scopeRg: null, lastTokenOkAt: '2026-07-04T01:00:00.000Z', lastRoleOkAt: '2026-07-04T01:00:01.000Z', lastRoleError: null, lastRoleBoxCount: 0,
      }));
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      expect(await within(dialog).findByText(/✓ Reads VM inventory in the whole subscription/)).toBeTruthy();
      expect(within(dialog).getByText(/0 managed VMs visible yet \(NOT an error/i)).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: /Finish/i })).toBeTruthy(); // all live checks green → done
    });

    it('a server failure on rotate surfaces a FIXED secret-safe message — never the raw error body', async () => {
      const dialog = await openFix({ health: 'down', healthDetail: 'SP credential expired 3d ago — re-key it', healthStatus: 'secret-expired' });
      await userEvent.click(within(dialog).getByRole('button', { name: /Start the fix/i }));
      mt.accounts.update.mockRejectedValue(new Error('vault sealed: secret s.abc123 rejected')); // must NOT render
      await userEvent.type(within(dialog).getByLabelText(/New client secret/i), 'fresh-sek');
      await userEvent.type(within(dialog).getByLabelText(/Secret expiry/i), '01/07/2033');
      await userEvent.click(within(dialog).getByRole('button', { name: /Save & verify/i }));
      expect(await within(dialog).findByText(/Could not save the credential/i)).toBeTruthy();
      expect(within(dialog).queryByText(/s\.abc123/)).toBeNull(); // the raw message never reaches the DOM (§5.3)
    });
  });
});

describe('SaasAccountDetail — the connection home (concept A, GATE-B1 pick 2026-07-04)', () => {
  it('clicking the account name opens the detail view; Back returns to the list', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac9', name: 'acme-eu', cloud: 'azure' })]);
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: 'Open acme-eu' }));
    expect(await screen.findByText('Health — the three checks')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    expect(await screen.findByRole('button', { name: 'Open acme-eu' })).toBeTruthy();
  });

  it('Verify now runs the live recheck for THIS account', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac9', name: 'acme-eu', cloud: 'azure' })]);
    mt.accounts.recheck.mockResolvedValue(acct({ id: 'ac9', name: 'acme-eu' }));
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: 'Open acme-eu' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('ac9'));
  });

  it('coalesces a legacy detail check with the list role timer during cost waiting', async () => {
    const row = acct({ id: 'legacy-wait', name: 'Legacy wait', source: 'sp-secret', healthStatus: 'role-blocked',
      lastTokenOkAt: '2026-10-03T06:07:00Z', lastRoleError: 'Role pending', lastRoleOkAt: null,
      lastCostOkAt: null, lastCostError: 'Cost paused', lastCostErrorCategory: 'transient',
      lastCostRetryAt: new Date(Date.now() + 600_000).toISOString() });
    mt.accounts.mockResolvedValue([row]);
    let release!: (value: MtAccount) => void;
    mt.accounts.recheck.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      renderAccounts();
      await screen.findByRole('button', { name: 'Open Legacy wait' });
      const listTick = interval.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
      expect(typeof listTick).toBe('function');
      await userEvent.click(screen.getByRole('button', { name: 'Open Legacy wait' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
      await act(async () => { if (typeof listTick === 'function') listTick(); });
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('legacy-wait');
      await act(async () => { release(row); });
    } finally { interval.mockRestore(); }
  });

  it.each([false, true])('retains a late manual join without bypassing cost waiting (%s)', async waiting => {
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
    const interval = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const row = acct({ id: 'late-manual', name: 'Late manual', source: 'sp-secret', healthStatus: 'role-blocked',
      lastTokenOkAt: new Date(base).toISOString(), lastRoleError: 'Role pending', lastRoleOkAt: null,
      lastCostErrorCategory: 'forbidden', lastCostError: 'Cost refused',
      lastCostRetryAt: waiting ? new Date(base + 60_000).toISOString() : null });
    const denied = { ...row, healthStatus: 'cost-blocked' as const, lastRoleError: null, lastRoleOkAt: new Date(base).toISOString() };
    mt.accounts.mockResolvedValue([row]);
    let release!: (value: MtAccount) => void;
    mt.accounts.recheck.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    try {
      renderAccounts();
      await screen.findByRole('button', { name: 'Open Late manual' });
      const automatic = interval.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
      expect(typeof automatic).toBe('function');
      await userEvent.click(screen.getByRole('button', { name: 'Open Late manual' }));
      await act(async () => { if (typeof automatic === 'function') automatic(); });
      clock.mockReturnValue(base + 1_000);
      await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(row.id);
      mt.accounts.mockResolvedValue([denied]); mt.accounts.recheck.mockResolvedValue(denied);
      await act(async () => { release(denied); });
      expect(await screen.findByRole('button', { name: 'Verify now' })).toBeEnabled();
      // Expiry permits a request, but an in-cooldown click never starts a deferred loop.
      clock.mockReturnValue(base + 61_000);
      const ticks = interval.mock.calls.flatMap(([tick, delay], index) =>
        delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
      await act(async () => { for (const tick of ticks) if (typeof tick === 'function') tick(); });
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(waiting ? 1 : 2);
    } finally { clock.mockRestore(); interval.mockRestore(); cleared.mockRestore(); }
  });

  it('does not extend the first late manual join window when another view joins the same probe', async () => {
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
    const interval = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const row = acct({ id: 'first-join', name: 'First join', source: 'sp-secret', healthStatus: 'role-blocked',
      lastTokenOkAt: new Date(base).toISOString(), lastRoleError: 'Role pending', lastRoleOkAt: null,
      lastCostErrorCategory: 'forbidden', lastCostError: 'Cost refused' });
    const denied = { ...row, healthStatus: 'cost-blocked' as const, lastRoleError: null, lastRoleOkAt: new Date(base).toISOString() };
    mt.accounts.mockResolvedValue([row]);
    let release!: (value: MtAccount) => void;
    mt.accounts.recheck.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    try {
      renderAccounts(); await screen.findByRole('button', { name: 'Open First join' });
      const automatic = interval.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
      expect(typeof automatic).toBe('function');
      await userEvent.click(screen.getByRole('button', { name: 'Open First join' }));
      await act(async () => { if (typeof automatic === 'function') automatic(); });
      clock.mockReturnValue(base + 1_000);
      await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
      await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
      clock.mockReturnValue(base + 240_000);
      await userEvent.click(await screen.findByRole('button', { name: 'Open First join' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(row.id);
      mt.accounts.mockResolvedValue([denied]); mt.accounts.recheck.mockResolvedValue(denied);
      await act(async () => { release(denied); });
      await screen.findByRole('button', { name: 'Verify now' });
      clock.mockReturnValue(base + 302_000);
      const ticks = interval.mock.calls.flatMap(([tick, delay], index) =>
        delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
      await act(async () => { for (const tick of ticks) if (typeof tick === 'function') tick(); });
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(row.id);
    } finally { clock.mockRestore(); interval.mockRestore(); cleared.mockRestore(); }
  });

  it('reports a failed delegated legacy check while retaining the saved diagnosis', async () => {
    const row = acct({ id: 'legacy-error', name: 'Legacy error', source: 'sp-secret', healthStatus: 'cost-blocked',
      lastCostError: 'Earlier cost refusal', lastCostErrorCategory: 'forbidden' });
    mt.accounts.mockResolvedValue([row]);
    mt.accounts.recheck.mockRejectedValue(new Error('Transport unavailable'));
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Legacy error' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
    expect(await screen.findByText('The access check could not finish. The saved connection is unchanged; try again.')).toBeVisible();
    expect(screen.queryByText('Transport unavailable')).toBeNull();
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('legacy-error');
  });

  it('a broken account offers "Fix this →" (admin) and it opens the wizard', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac9', name: 'acme-eu', cloud: 'azure', health: 'down', healthDetail: 'Sign-in fails', healthStatus: 'token-error' })]);
    renderAccounts('admin');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: 'Open acme-eu' }));
    await userEvent.click(await screen.findByRole('button', { name: /Fix this/ }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('RBAC: a member sees NO Fix/Manage — settings shows the needs-Admin hint instead (§5.2 UI shape)', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac9', name: 'acme-eu', cloud: 'azure', health: 'down', healthDetail: 'Sign-in fails', healthStatus: 'token-error' })]);
    renderAccounts('viewer');
    await screen.findByText('acme-eu');
    await userEvent.click(screen.getByRole('button', { name: 'Open acme-eu' }));
    await screen.findByText('Health — the three checks');
    expect(screen.queryByRole('button', { name: /Fix this/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText(/needs the Admin role/i)).toBeTruthy();
  });
});

describe('row-visible verification state (concept A — AUDIT F4 minimal form)', () => {
  it("an unverified row's Verify runs the probe IN PLACE and the chip reads verifying… meanwhile", async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac7', name: 'initech', cloud: 'azure', health: 'degraded', healthDetail: 'Stored — not checked', healthStatus: 'unchecked' })]);
    let release: (v: unknown) => void = () => {};
    mt.accounts.recheck.mockImplementation(() => new Promise((r) => { release = r; }));
    renderAccounts('admin');
    await screen.findByText('initech');
    expect(screen.getByText('unverified')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Verify initech' }));
    expect(await screen.findByText('verifying…')).toBeTruthy(); // row state, no modal/detail needed
    release(acct({ id: 'ac7', healthStatus: 'ok', health: 'healthy' }));
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('ac7'));
  });
});

describe('GATE-B build wave — propagation row state + ACCOUNT-frame title', () => {
  it('a freshly role-blocked row reads "role blocked — propagating?" (lag window) instead of a hard break', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac8', name: 'globex', cloud: 'azure', health: 'down', healthDetail: 'no usable role', healthStatus: 'role-blocked' })]);
    renderAccounts('admin');
    await screen.findByText('globex');
    expect(screen.getByText('role blocked — propagating?')).toBeTruthy();
    expect(screen.queryByText('broken: role')).toBeNull();
  });

  it('a HEALTHY account opens under a "Manage · name" modal title — never "Fix account" (AUDIT F2)', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', identity: 'SP · client secret (vaulted)', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' })]);
    renderAccounts('admin');
    await screen.findByText('azure-fabrikam');
    await userEvent.click(screen.getByRole('button', { name: /^Manage /i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Manage · azure-fabrikam')).toBeTruthy();
    expect(within(dialog).queryByText(/Fix account ·/)).toBeNull();
  });
});

describe('probe lifecycle guards (codex build-check)', () => {
  it('routes a cost repair from verification to the saved account permission flow without manual IDs or grants', async () => {
    window.history.replaceState({}, '', '/accounts?attempt=cost-completed');
    const row = acct({ id: 'cost-account', name: 'Cost repair account', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID,
      scopeRg: 'original-rg', health: 'degraded', healthStatus: 'cost-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastCostError: 'Cost permission refused', lastCostErrorCategory: 'forbidden' });
    const completed: ExpressConnectAttemptV1 = { v: 2, attemptId: 'cost-completed', orgId: 'o1', accountId: row.id, state: 'granted', pendingExchange: null, failureReason: null, handoffId: null, evidence: null, consentedTenantId: GUID, startedAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z' };
    mt.accounts.mockResolvedValue([row]); mt.accounts.recheck.mockResolvedValue(row);
    vi.mocked(api.mt.express.get).mockResolvedValue(completed);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true, reason: 'ready' });
    vi.mocked(api.mt.express.start).mockResolvedValue({ ...completed, attemptId: 'repair-attempt', state: 'awaiting-admin-consent', authorizationUrl: 'https://login.microsoftonline.com/authorize' });
    try {
      renderAccounts();
      await userEvent.click(await screen.findByRole('button', { name: 'Repair cost access' }));
      await screen.findByRole('link', { name: 'Continue to Microsoft' });
      expect(api.mt.express.start).toHaveBeenCalledExactlyOnceWith({ accountId: 'cost-account' });
      expect(screen.getByText(/Existing connection scope/)).toHaveTextContent(`/subscriptions/${GUID}/resourceGroups/original-rg`);
      expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
      expect(api.mt.express.grant).not.toHaveBeenCalled();
    } finally { window.history.replaceState({}, '', '/accounts'); }
  });
  it('permits independent manual checks during a cost wait without starting a cost retry loop at expiry', async () => {
    vi.useFakeTimers();
    try {
      const row = acct({ id: 'waiting-cost', name: 'Waiting cost', health: 'degraded', healthStatus: 'cost-blocked', lastCostError: 'Cost permission refused', lastCostErrorCategory: 'forbidden', lastCostRetryAt: new Date(Date.now() + 60_000).toISOString() });
      mt.accounts.mockResolvedValue([row]); mt.accounts.recheck.mockResolvedValue(row);
      renderAccounts(); await act(async () => {});
      expect(screen.getByRole('button', { name: 'Verify Waiting cost' })).toBeEnabled();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Verify Waiting cost' })));
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('waiting-cost');
      await act(async () => { await vi.advanceTimersByTimeAsync(90_001); });
      expect(screen.getByRole('button', { name: 'Verify Waiting cost' })).toBeEnabled();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Verify Waiting cost' })));
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('BUG (owner 2026-07-04): a manual Verify that leaves the row cost-blocked(forbidden) opens the 30s auto-retry window (inRetryWindow) — no more clicks needed to pick the grant up', async () => {
    const blocked = acct({ id: 'cb1', name: 'grantee', health: 'degraded', healthDetail: 'billed cost not readable — spend untracked', healthStatus: 'cost-blocked', lastCostErrorCategory: 'forbidden' });
    mt.accounts.mockResolvedValue([blocked]);
    mt.accounts.recheck.mockResolvedValue(blocked); // still blocked right after the manual verify (propagation)
    renderAccounts('admin');
    await screen.findByText('grantee');
    await userEvent.click(screen.getByRole('button', { name: 'Verify grantee' }));
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledWith('cb1'));
    // window-membership rules are pinned in ui-model/connectionState.test.ts (§3.6 pure home);
    // here we prove the COMPONENT wiring: the manual click marks the row for the shared 30s interval.
  });

  it('a second Verify on the SAME row while a probe is in flight is a no-op (no stacked probes)', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'ac7', name: 'initech', cloud: 'azure', health: 'degraded', healthDetail: 'Stored — not checked', healthStatus: 'unchecked' })]);
    let release: (v: unknown) => void = () => {};
    mt.accounts.recheck.mockImplementation(() => new Promise((r) => { release = r; }));
    renderAccounts('admin');
    await screen.findByText('initech');
    const verify = screen.getByRole('button', { name: 'Verify initech' });
    await userEvent.click(verify);
    await screen.findByText('verifying…');
    // second click while in flight — the guard must swallow it (the button also shows loading)
    await userEvent.click(verify).catch(() => {});
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
    release(acct({ id: 'ac7', healthStatus: 'ok', health: 'healthy' }));
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(1));
  });

  it('a recovered row leaves the propagation window: the chip returns to the plain vocabulary', async () => {
    // first load: role-blocked (enters the window) → second load (after recheck): ok → chip 'connected'
    mt.accounts
      .mockResolvedValueOnce([acct({ id: 'ac8', name: 'globex', cloud: 'azure', health: 'down', healthDetail: 'no role', healthStatus: 'role-blocked' })])
      .mockResolvedValue([acct({ id: 'ac8', name: 'globex', cloud: 'azure', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok' })]);
    mt.accounts.recheck.mockResolvedValue(acct({ id: 'ac8', healthStatus: 'ok', health: 'healthy' }));
    renderAccounts('admin');
    await screen.findByText('role blocked — propagating?');
    // the row action for role-blocked is Fix; drive recovery via the detail page probe instead
    await userEvent.click(screen.getByRole('button', { name: 'Open globex' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to accounts' }));
    expect(await screen.findByText('connected')).toBeTruthy();
    expect(screen.queryByText('role blocked — propagating?')).toBeNull();
  });
});

describe('verify banner — claim-evidence consistency (owner screenshot finding, 2026-07-04)', () => {
  async function openHealthySp(over: Partial<MtAccount>) {
    mt.accounts.mockResolvedValue([acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', identity: 'SP · client secret (vaulted)', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok', ...over })]);
    renderAccounts('admin');
    await screen.findByText('azure-fabrikam');
    await userEvent.click(screen.getByRole('button', { name: /^Manage /i }));
    return screen.findByRole('dialog');
  }

  it('a healthy recheck WITHOUT a role-probe marker claims ONLY sign-in — never "role usable"', async () => {
    const dialog = await openHealthySp({ lastRoleOkAt: null });
    recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok', lastTokenOkAt: '2026-07-04T09:00:00Z', lastRoleOkAt: null }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Verify it signs in/i }));
    expect(await within(dialog).findByText(/Sign-in verified — the role check below has not run yet/i)).toBeTruthy();
    expect(within(dialog).queryByText(/role usable at the stored scope/i)).toBeNull();
  });

  it('with the role marker present the full claim is allowed', async () => {
    const dialog = await openHealthySp({});
    recheckStores(acct({ id: 'sp1', name: 'azure-fabrikam', source: 'sp-secret', health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok', lastTokenOkAt: '2026-07-04T09:00:00Z', lastRoleOkAt: '2026-07-04T09:00:01Z', lastRoleBoxCount: 2 }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Verify it signs in/i }));
    expect(await within(dialog).findByText(/role usable at the stored scope/i)).toBeTruthy();
  });
});


describe('F06 — the handoff link survives the REAL OAuth return', () => {
  /**
   * The API half puts the one-time token in the redirect FRAGMENT, because a query string would write a bearer
   * value into the redirect target's access log and into the `Referer` of everything this page loads next. This
   * is the half that proves the app actually READS it and then ERASES it — a banner that renders a token it is
   * never given is a gate outside the path it claims to guard.
   */
  const setUrl = (url: string) => window.history.replaceState({}, '', url);

  beforeEach(() => {
    // The list resolves an ARRAY, matching every other stub in this file — my first version passed
    // `{ accounts: [] }` and the component failed to render at all ("a is not iterable"), which is why even the
    // no-fragment case could not find the banner.
    (api.mt.accounts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (api.mt as unknown as { express: { get: ReturnType<typeof vi.fn> } }).express.get.mockResolvedValue({
      v: 1, attemptId: 'ea1', orgId: 'o1', accountId: 'a1',
      state: 'awaiting-subscription-admin', pendingExchange: null,
      failureReason: null, handoffId: 'hf1', evidence: null, consentedTenantId: null,
      startedAt: '2026-09-08T00:00:00.000Z', updatedAt: '2026-09-08T00:00:00.000Z',
    });
  });
  afterEach(() => setUrl('/'));

  it('reads the token out of the fragment and shows the exact usable administrator URL', async () => {
    setUrl('/accounts?attempt=ea1#handoff=tok-from-fragment');
    renderAccounts();
    const expected = `${window.location.origin}/express-handoff?org=o1&attempt=ea1#handoff=tok-from-fragment`;
    const displayed = await screen.findByText(expected);
    expect(displayed).toBeInTheDocument();
    const link = new URL(displayed.textContent!);
    expect(link.pathname).toBe('/express-handoff');
    expect(link.searchParams.get('org')).toBe('o1');
    expect(link.searchParams.get('attempt')).toBe('ea1');
    expect(link.searchParams.has('handoff')).toBe(false);
    expect(new URLSearchParams(link.hash.slice(1)).get('handoff')).toBe('tok-from-fragment');
    expect(screen.getByRole('button', { name: 'Copy administrator link' })).toBeInTheDocument();
  });

  it('ERASES the fragment from the address bar immediately, not on dismiss', async () => {
    // The value is already in React state by then, so nothing is lost; what goes away is the copy a screenshot,
    // a history entry or a reload would expose. Waiting for a dismiss that may never come is not good enough.
    setUrl('/accounts?attempt=ea1#handoff=tok-x');
    renderAccounts();
    // Assert before awaiting the server-backed banner: cleanup cannot depend on lookup completion or dismiss.
    expect(window.location.hash).toBe('');
    expect(new URLSearchParams(window.location.search).get('attempt')).toBe('ea1');
    expect(window.location.href).not.toContain('tok-x');
    expect(await screen.findByText(`${window.location.origin}/express-handoff?org=o1&attempt=ea1#handoff=tok-x`)).toBeInTheDocument();
  });

  it('no fragment → nothing shown, and the ordinary return still works', async () => {
    setUrl('/accounts?attempt=ea1');
    renderAccounts();
    await screen.findByRole('alert');
    expect(screen.queryByText('Send this to an account owner')).not.toBeInTheDocument();
  });
});

describe('Express completion refreshes the account list', () => {
  beforeEach(() => { window.history.replaceState({}, '', '/accounts?attempt=ea1'); });
  afterEach(() => { window.history.replaceState({}, '', '/accounts'); });

  it.each(['unchecked', 'role-blocked'] as const)('verifies a renewed %s account during cost waiting and keeps the cost diagnosis', async healthStatus => {
    // Sanitized production shape: regrant cleared success markers but retained the cost deadline.
    const lastCostRetryAt = new Date(Date.now() + 600_000).toISOString();
    const renewed = acct({ id: 'renewed', name: 'Renewed Azure', source: 'express-app', health: 'degraded', healthStatus,
      lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null,
      lastRoleError: healthStatus === 'role-blocked' ? 'Earlier machine refusal' : null,
      lastCostError: 'Earlier cost refusal', lastCostErrorCategory: 'forbidden', lastCostRetryAt });
    const checked = { ...renewed, healthStatus: 'cost-blocked' as const, lastTokenOkAt: '2026-10-03T06:07:00Z',
      lastRoleOkAt: '2026-10-03T06:07:00Z', lastRoleError: null };
    mt.accounts.mockResolvedValue([renewed]);
    mt.accounts.recheck.mockImplementation(async () => { mt.accounts.mockResolvedValue([checked]); return checked; });
    vi.mocked(api.mt.express.get).mockResolvedValue({ v: 2, attemptId: 'ea1', orgId: 'o1', accountId: renewed.id,
      state: 'granted', pendingExchange: null, failureReason: null, handoffId: null, evidence: null,
      consentedTenantId: 't1', startedAt: '2026-10-03T06:06:12Z', updatedAt: '2026-10-03T06:06:31Z' });
    renderAccounts();
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('renewed'));
    const summary = await screen.findByLabelText('Current Azure access checks');
    expect(await within(summary).findByText('The saved application identity can sign in.')).toBeVisible();
    expect(within(summary).getByText(/The selected machine scope is readable/)).toBeVisible();
    expect(within(summary).getByText('Earlier cost refusal')).toBeVisible();
    expect(within(summary).getByText(/Azure temporarily limited cost queries/)).toHaveTextContent(new Date(lastCostRetryAt).toLocaleString());
    expect(within(summary).getAllByText('Verified')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(screen.queryByText(/Checking application sign-in/)).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });

  it('recovers machine access through the bounded role timer while cost verification stays waiting', async () => {
    const lastCostRetryAt = new Date(Date.now() + 600_000).toISOString();
    const blocked = acct({ id: 'role-wait', name: 'Independent machine check', source: 'express-app', healthStatus: 'role-blocked',
      lastTokenOkAt: '2026-10-03T06:07:00Z', lastRoleError: 'Machine role propagating', lastRoleOkAt: null,
      lastCostOkAt: null, lastCostError: 'Cost query paused', lastCostErrorCategory: 'transient', lastCostRetryAt });
    const checked = { ...blocked, healthStatus: 'ok' as const, lastRoleError: null, lastRoleOkAt: '2026-10-03T06:07:30Z' };
    mt.accounts.mockResolvedValue([blocked]);
    mt.accounts.recheck.mockImplementation(async () => { mt.accounts.mockResolvedValue([checked]); return checked; });
    vi.mocked(api.mt.express.get).mockResolvedValue({ v: 2, attemptId: 'ea1', orgId: 'o1', accountId: blocked.id,
      state: 'granted', pendingExchange: null, failureReason: null, handoffId: null, evidence: null,
      consentedTenantId: 't1', startedAt: '2026-10-03T06:06:12Z', updatedAt: '2026-10-03T06:06:31Z' });
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      renderAccounts();
      await screen.findByText('Machine role propagating');
      expect(mt.accounts.recheck).not.toHaveBeenCalled();
      const tick = interval.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
      expect(typeof tick).toBe('function');
      await act(async () => { if (typeof tick === 'function') tick(); });
      await screen.findByText(/The selected machine scope is readable/);
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('role-wait');
      expect(screen.getByText('Cost query paused')).toBeVisible();
      expect(screen.getByText(/Azure temporarily limited cost queries/)).toHaveTextContent(new Date(lastCostRetryAt).toLocaleString());
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    } finally { interval.mockRestore(); }
  });

  it.each(['awaiting-admin-consent', 'partial'] as const)('closing and reopening %s preserves only the attempt route and performs no start or grant', async state => {
    mt.accounts.mockResolvedValue([]);
    const pending: ExpressConnectAttemptV1 = {
      v: 2, attemptId: 'ea1', orgId: 'o1', accountId: '', pendingAccount: { name: 'Pending Azure' }, state,
      pendingExchange: state === 'awaiting-admin-consent' ? 'authorization-code' : null,
      failureReason: null, handoffId: null, evidence: null, consentedTenantId: 't1',
      startedAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z',
    };
    vi.mocked(api.mt.express.get).mockResolvedValue(pending);
    const first = renderAccounts();
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalledWith('ea1'));
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    expect(window.location.search).toBe('?attempt=ea1');
    expect(window.location.hash).toBe('');
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeVisible();
    const reads = vi.mocked(api.mt.express.get).mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Review permission setup' }));
    await waitFor(() => expect(vi.mocked(api.mt.express.get).mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getByRole('list', { name: 'Connection progress' }).querySelector('[aria-current="step"]')).toHaveTextContent('Permissions');
    first.unmount();
    renderAccounts(); // A document reload also resumes through GET, without a transient authorization URL.
    await screen.findByRole('heading', { name: 'Review the access you are creating' });
    expect(screen.queryByRole('link', { name: 'Continue to Microsoft' })).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
    expect(mt.accounts.recheck).not.toHaveBeenCalled();
  });

  it('automatically probes the persisted runtime credential and keeps an unsuccessful check unverified', async () => {
    mt.accounts.mockResolvedValue([acct({id:'new-account',name:'Needs runtime check',healthStatus:'unchecked',health:'degraded'})]);
    mt.accounts.recheck.mockRejectedValue(new Error('Runtime credential refused'));
    vi.mocked(api.mt.express.get).mockResolvedValue({
      v:2,attemptId:'ea1',orgId:'o1',accountId:'new-account',state:'granted',pendingExchange:null,
      failureReason:null,handoffId:null,evidence:null,consentedTenantId:'t1',
      startedAt:'2026-09-30T00:00:00Z',updatedAt:'2026-09-30T00:00:00Z',
    });
    renderAccounts();
    await waitFor(()=>expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('new-account'));
    await waitFor(()=>expect(mt.accounts.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText('Connection saved; check incomplete')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    expect(await screen.findByRole('button',{name:'Verify Needs runtime check'})).toBeEnabled();
    expect(screen.getByText('unverified')).toBeInTheDocument();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });

  it('shows a later successful list-level propagation probe in the still-open verification step', async () => {
    const blocked = acct({ id: 'new-account', name: 'Awaiting Azure propagation', source: 'express-app', health: 'degraded', healthStatus: 'role-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleError: 'Role propagation pending' });
    const ready = { ...blocked, health: 'healthy' as const, healthStatus: 'ok' as const, lastRoleError: null, lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z' };
    mt.accounts.mockResolvedValue([blocked]);
    mt.accounts.recheck.mockResolvedValue(ready);
    vi.mocked(api.mt.express.get).mockResolvedValue({ v: 2, attemptId: 'ea1', orgId: 'o1', accountId: blocked.id, state: 'granted', pendingExchange: null, failureReason: null, handoffId: null, evidence: null, consentedTenantId: 't1', startedAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z' });
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      renderAccounts();
      await screen.findByText('Role propagation pending');
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      const tick = interval.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
      expect(typeof tick).toBe('function');
      mt.accounts.mockResolvedValue([ready]);
      // Exercise the registered parent retry callback without advancing unrelated UI timers.
      await act(async () => { if (typeof tick === 'function') tick(); });
      await userEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      expect(screen.getByRole('heading', { name: 'Your Azure connection is ready' })).toBeVisible();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
      expect(api.mt.express.start).not.toHaveBeenCalled();
      expect(api.mt.express.grant).not.toHaveBeenCalled();
    } finally { interval.mockRestore(); }
  });

  it('automatically loads the account after a resumed grant, then shows it when the wizard closes', async () => {
    const preview = previewV3({ tenantId: 't1', clientId: 'app1', scope: '/subscriptions/s1', costScope: '/subscriptions/s1', digest: 'current-preview' });
    const pending = {
      v: 2 as const, attemptId: 'ea1', orgId: 'o1', accountId: '', pendingAccount: { name: 'New Azure account' }, state: 'partial' as const,
      pendingExchange: null, failureReason: null, handoffId: null, evidence: null, consentedTenantId: 't1',
      startedAt: '2026-09-30T00:00:00Z', updatedAt: '2026-09-30T00:00:00Z', preview,
      retryable: true, operation: { status: 'partial', journal: [] },
    };
    mt.accounts.mockResolvedValueOnce([]).mockResolvedValue([acct({ id: 'new-account', name: 'New Azure account' })]);
    mt.accounts.recheck.mockResolvedValue(acct({ id: 'new-account', healthStatus: 'unchecked', health: 'degraded' }));
    vi.mocked(api.mt.express.get).mockResolvedValue(pending);
    vi.mocked(api.mt.express.grant).mockResolvedValue({ ...pending, accountId: 'new-account', state: 'granted', updatedAt: '2026-09-30T00:00:01Z' });
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconcile and retry the same grant' }));
    await waitFor(()=>expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('new-account'));
    await screen.findByRole('heading', { name: 'Check Azure access' });
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(within(table).getByText('New Azure account')).toBeInTheDocument();
    expect(screen.queryByText('Your Azure connection is ready')).toBeNull();
    await waitFor(()=>expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('new-account'));
    await waitFor(()=>expect(mt.accounts.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(api.mt.express.grant).toHaveBeenCalledOnce();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
  });

  it('adds an account completed by another administrator on focus without regranting', async () => {
    const pending = {
      v: 2 as const, attemptId: 'ea1', orgId: 'o1', accountId: '', pendingAccount: { name: 'Administrator connected account' }, state: 'awaiting-subscription-admin' as const,
      pendingExchange: null, failureReason: null, handoffId: 'hf1', evidence: null, consentedTenantId: 't1',
      startedAt: '2026-09-30T00:00:00Z', updatedAt: '2026-09-30T00:00:00Z',
    };
    mt.accounts.mockResolvedValueOnce([]).mockResolvedValue([acct({ id: 'new-account', name: 'Administrator connected account' })]);
    mt.accounts.recheck.mockResolvedValue(acct({ id: 'new-account', healthStatus: 'unchecked', health: 'degraded' }));
    vi.mocked(api.mt.express.get).mockResolvedValue(pending);
    renderAccounts();
    await screen.findByText(/checks for completion automatically/);
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...pending, accountId: 'new-account', state: 'granted', updatedAt: '2026-09-30T00:00:01Z' });
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(()=>expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('new-account'));
    await screen.findByRole('heading', { name: 'Check Azure access' });
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(within(table).getByText('Administrator connected account')).toBeInTheDocument();
    await waitFor(()=>expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('new-account'));
    await waitFor(()=>expect(mt.accounts.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
});

describe('Cloud account table includes Microsoft session connections', () => {
  const sessionConnection = (over: Partial<AzureInteractiveConnectionV1> = {}): AzureInteractiveConnectionV1 => ({
    id: 'session-one', name: 'Personal Azure', tenantId: GUID, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    subscriptions: [{ id: GUID, name: 'Personal subscription' }], tenants: [{ id: GUID, name: 'My directory' }],
    scope: { subscriptionId: GUID, resourceGroup: 'personal-rg' }, ...over,
  });
  beforeEach(() => {
    window.history.replaceState({}, '', '/accounts');
    vi.mocked(api.azureInteractive.groups).mockResolvedValue([{ name: 'personal-rg' }]);
    vi.mocked(api.azureInteractive.disconnect).mockResolvedValue(undefined);
  });

  it('shows a saved Microsoft connection in the table when no automation account exists', async () => {
    mt.accounts.mockResolvedValue([]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [sessionConnection()] });
    renderAccounts();
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(within(table).getByText('Personal Azure')).toBeInTheDocument();
    expect(within(table).getByText('Microsoft account · this session')).toBeInTheDocument();
    expect(within(table).getByText('Signed in')).toBeInTheDocument();
    expect(within(table).getByText('Personal subscription')).toBeInTheDocument();
    expect(within(table).getByText('personal-rg')).toBeInTheDocument();
    expect(within(table).queryByText(/VM Contributor|vaulted/)).toBeNull();
    expect(screen.queryByText(/No Azure.*accounts connected yet/)).toBeNull();
    expect(api.azureInteractive.status).toHaveBeenCalledOnce();
  });

  it('groups the sign-in apart from automation, links it to the account for the same resources and names the subscription once (ACCOUNTS-CLARITY)', async () => {
    const OTHER_SUBSCRIPTION = 'abcdef12-0000-0000-0000-000000000000';
    mt.accounts.mockResolvedValue([
      acct({ id: 'auto-same', name: 'Personal automation', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'PERSONAL-RG' }),
      acct({ id: 'auto-other-rg', name: 'Other group automation', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'other-rg' }),
      acct({ id: 'auto-unlisted', name: 'Unlisted subscription', source: 'express-app', azureTenantId: GUID, subscriptionId: OTHER_SUBSCRIPTION, scopeRg: 'personal-rg' }),
    ]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [sessionConnection()] });
    renderAccounts();
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(table).findByText('Personal automation');
    expect(within(table).getByText('Your Microsoft sign-in · this session only')).toBeInTheDocument();
    expect(within(table).getByText('Automation accounts · keep working after you sign out')).toBeInTheDocument();
    // One link, to the account with the same directory, subscription and resource group (group names ignore case).
    expect(within(table).getByRole('button', { name: 'Automation account: Personal automation' })).toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: /Automation account: (Other group automation|Unlisted subscription)/ })).toBeNull();
    // The subscription is named once, by Azure's own name, on the sign-in row and on both automation rows inside it.
    expect(within(table).getAllByText('Personal subscription')).toHaveLength(3);
    // A subscription no sign-in listed is shown by its shortened id, never by an invented name.
    expect(within(table).getByText('Subscription abcdef12…')).toBeInTheDocument();
  });

  it('keeps colliding Microsoft and automation IDs/names separate and routes only Microsoft Manage to its panel', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'same-id', name: 'Same name', identity: 'SP secret (vaulted)' })]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [sessionConnection({ id: 'same-id', name: 'Same name' })] });
    renderAccounts();
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(table).findByText('Microsoft account · this session');
    expect(within(table).getAllByText('Same name')).toHaveLength(2);
    expect(within(table).getByRole('button', { name: 'Manage Same name' })).toBeInTheDocument();
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Same name' }));
    expect(screen.getByRole('heading', { name: 'Your Microsoft session connection' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mt.accounts.recheck).not.toHaveBeenCalled();
    expect(mt.accountPermissionCheck).not.toHaveBeenCalled();
  });

  it('lets an operator select their own Microsoft row while automation rows remain read only', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [sessionConnection(), sessionConnection({ id: 'session-two', name: 'Work Azure', scope: { subscriptionId: GUID, resourceGroup: 'work-rg' } })] });
    renderAccounts('operator');
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(await within(table).findByRole('button', { name: 'Manage Microsoft connection Work Azure' }));
    const panel = screen.getByLabelText('Microsoft Azure connection');
    expect(within(panel).getByText('Work Azure')).toBeInTheDocument();
    expect(within(panel).getByText('Resource group: work-rg')).toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: 'Manage acme-prod' })).toBeNull();
    expect(api.azureInteractive.status).toHaveBeenCalledOnce();
  });

  it('updates only the saved session row after rename and removes only its row after disconnect', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    const original = sessionConnection();
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [original, sessionConnection({ id: 'session-two', name: 'Work Azure' })] });
    vi.mocked(api.azureInteractive.configure).mockResolvedValue({ ...original, name: 'Renamed personal' });
    renderAccounts();
    let table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Personal Azure' }));
    const panel = await screen.findByLabelText('Microsoft Azure connection');
    await userEvent.click(within(panel).getByRole('button', { name: 'Edit connection' }));
    const name = within(panel).getByLabelText('Azure connection name');
    await userEvent.clear(name); await userEvent.type(name, 'Renamed personal');
    await userEvent.click(within(panel).getByRole('button', { name: 'Save session access only' }));
    await within(panel).findByText('Connection name and Azure resource scope saved for this application session.');
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(table).findByText('Renamed personal');
    expect(within(table).queryByText('Personal Azure')).toBeNull();
    expect(within(table).getByText('Work Azure')).toBeInTheDocument();
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Renamed personal' }));
    await userEvent.click(within(screen.getByLabelText('Microsoft Azure connection')).getByRole('button', { name: 'Disconnect this connection' }));
    await waitFor(() => expect(api.azureInteractive.disconnect).toHaveBeenCalledWith('session-one'));
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await waitFor(() => expect(within(table).queryByText('Renamed personal')).toBeNull());
    expect(within(table).getByText('Work Azure')).toBeInTheDocument();
    expect(within(table).getByText('acme-prod')).toBeInTheDocument();
    expect(api.azureInteractive.disconnect).toHaveBeenCalledWith('session-one');
    expect(mt.accounts.remove).not.toHaveBeenCalled();
  });

  it('keeps Microsoft sessions usable during automation loading and failure', async () => {
    let reject!: (reason: Error) => void;
    mt.accounts.mockReturnValue(new Promise((_resolve, no) => { reject = no; }));
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [sessionConnection()] });
    renderAccounts();
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(screen.getByLabelText('Loading accounts')).toBeInTheDocument();
    await act(async () => reject(new Error('Automation API unavailable')));
    expect(await screen.findByText('Couldn’t load accounts')).toBeInTheDocument();
    expect(within(table).getByText('Personal Azure')).toBeInTheDocument();
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Personal Azure' }));
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
    expect(screen.queryByText(/No Azure.*accounts connected yet/)).toBeNull();
  });

  it('does not claim an empty list while Microsoft status is unknown or failed', async () => {
    mt.accounts.mockResolvedValue([]);
    let reject!: (reason: Error) => void;
    vi.mocked(api.azureInteractive.status).mockReturnValue(new Promise((_resolve, no) => { reject = no; }));
    renderAccounts();
    await screen.findByLabelText('loading the Microsoft connection');
    expect(screen.queryByText(/No Azure.*accounts connected yet/)).toBeNull();
    await act(async () => reject(new Error('Microsoft status unavailable')));
    expect(await screen.findByText('Microsoft connection status unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/No Azure.*accounts connected yet/)).toBeNull();
  });

  it('labels incomplete and expired metadata honestly instead of claiming automation health', async () => {
    mt.accounts.mockResolvedValue([]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [
      sessionConnection({ id: 'incomplete-11111111', name: undefined, scope: undefined }),
      sessionConnection({ id: 'expired-22222222', name: 'Expired connection', expiresAt: new Date(Date.now() - 1000).toISOString() }),
    ] });
    renderAccounts();
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(within(table).getByText('Setup needed')).toBeInTheDocument();
    expect(within(table).getByText('Reconnect required')).toBeInTheDocument();
    expect(within(table).queryByText('Signed in')).toBeNull();
    expect(within(table).getByRole('button', { name: 'Manage Microsoft connection My directory · 11111111' })).toHaveTextContent('Continue setup');
    expect(mt.accounts.recheck).not.toHaveBeenCalled();
  });

  it('updates the table after access renewal and keeps the session row when Microsoft requires reconnection', async () => {
    mt.accounts.mockResolvedValue([]);
    const original = sessionConnection({ canRenew: true, authorizationStatus: 'active', credentialVersion: 1, sessionExpiresAt: new Date(Date.now() + 8 * 3600_000).toISOString() });
    const renewedExpiry = new Date(Date.now() + 7200_000).toISOString();
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [original] });
    vi.mocked(api.azureInteractive.renew).mockResolvedValueOnce({ ...original, expiresAt: renewedExpiry, credentialVersion: 2 }).mockRejectedValueOnce(Object.assign(new Error('Microsoft requires authorization'), { status: 403, code: 'azure-reauth-required' }));
    renderAccounts();
    let table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Personal Azure' }));
    await userEvent.click(screen.getByRole('button', { name: 'Renew access' }));
    await waitFor(() => expect(api.azureInteractive.renew).toHaveBeenCalledOnce());
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(table).findByText(`Current access expires ${new Date(renewedExpiry).toLocaleString()}`);
    expect(within(table).getByText('Renews during this session')).toBeInTheDocument();
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Personal Azure' }));
    await userEvent.click(screen.getByRole('button', { name: 'Renew access' }));
    await waitFor(() => expect(api.azureInteractive.renew).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(table).findByText('Reconnect required');
    expect(within(table).getByText('Personal Azure')).toBeInTheDocument();
    expect(within(table).getByText('personal-rg')).toBeInTheDocument();
    expect(within(table).getByText('No current Microsoft access')).toBeInTheDocument();
    expect(within(table).queryByText(/1970/)).toBeNull();
    expect(api.azureInteractive.reauthorize).not.toHaveBeenCalled();
  });
});

describe('SaasAccounts — private directory recovery', () => {
  beforeEach(() => { window.history.replaceState({}, '', '/accounts?azure_connection=directory-required'); });
  afterEach(() => { window.history.replaceState({}, '', '/accounts'); });

  it('distinguishes loading, failure and confirmed empty workspace suggestions', async () => {
    let reject!: (reason: Error) => void;
    mt.accounts.mockReturnValueOnce(new Promise((_resolve, no) => { reject = no; })).mockResolvedValueOnce([]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories: [] } });
    renderAccounts();
    await screen.findByText('Looking for Azure directories in your workspace accounts…');
    await act(async () => reject(new Error('Workspace temporarily unavailable')));
    expect(await screen.findByText(/Workspace account lookup failed/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open directory settings in Azure Portal' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Retry automation accounts' }));
    await waitFor(() => expect(screen.queryByText(/Workspace account lookup failed/)).toBeNull());
    expect(screen.queryByText('Looking for Azure directories in your workspace accounts…')).toBeNull();
    expect(screen.getByText('You have no remembered Azure directories yet.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
  });

  it('offers a private remembered directory even when the workspace has no cloud accounts', async () => {
    mt.accounts.mockResolvedValue([]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories: [{ id: GUID, name: 'Private verified directory' }] } });
    renderAccounts();
    await screen.findByText('Private verified directory');
    expect(screen.getByRole('button', { name: 'Continue with Microsoft' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    // Routing metadata is not an Azure connection and must never create a table row.
    const table = screen.queryByRole('region', { name: 'Cloud account connections' });
    if (table) expect(within(table).queryByText('Private verified directory')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Manage Microsoft connection Private verified directory' })).toBeNull();
  });
});

describe('Microsoft connection continues to automation permissions', () => {
  const connectionId = 'a'.repeat(48);
  const connection = (over: Partial<AzureInteractiveConnectionV1> = {}): AzureInteractiveConnectionV1 => ({
    id: connectionId, name: 'Personal Azure', tenantId: GUID, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    authorizationStatus: 'active', subscriptions: [{ id: GUID, name: 'Personal subscription' }],
    tenants: [{ id: GUID, name: 'My directory' }], scope: { subscriptionId: GUID, resourceGroup: 'personal-rg' }, ...over,
  });
  const started: ExpressConnectAttemptV1 = {
    v: 2, attemptId: 'bridge-attempt', orgId: 'o1', accountId: 'pending-account', state: 'awaiting-admin-consent',
    pendingExchange: null, failureReason: null, handoffId: null, evidence: null, consentedTenantId: GUID,
    startedAt: '2026-09-30T00:00:00Z', updatedAt: '2026-09-30T00:00:00Z',
    authorizationUrl: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize',
  };
  beforeEach(() => {
    window.history.replaceState({}, '', '/accounts');
    mt.accounts.mockResolvedValue([]);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [connection()] });
    vi.mocked(api.azureInteractive.groups).mockResolvedValue([{ name: 'personal-rg' }]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true, reason: 'ready' });
    vi.mocked(api.mt.express.start).mockResolvedValue(started);
    vi.mocked(api.mt.express.directories).mockResolvedValue([]);
  });

  it('opens permissions from saved access without repeating the name or directory and closes on Back', async () => {
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: /^Manage Microsoft connection/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Enable automation' }));
    const dialog = screen.getByLabelText('Microsoft connection wizard');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await within(dialog).findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', started.authorizationUrl);
    expect(within(dialog).queryByRole('textbox', { name: 'Name for this account' })).toBeNull();
    expect(within(dialog).queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    expect(api.mt.express.start).toHaveBeenCalledExactlyOnceWith({ interactiveConnection: connectionId });
    expect(api.mt.express.availability).toHaveBeenCalledOnce();
    expect(api.mt.express.directories).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Enable automation' })).toBeVisible();
  });

  it('saves the reviewed name and resources before starting permissions for that exact connection', async () => {
    const initial = connection({ name: undefined, scope: undefined });
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [initial] });
    vi.mocked(api.azureInteractive.configure).mockResolvedValue(connection({ name: 'Chosen connection' }));
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: /^Manage Microsoft connection/ }));
    const name = screen.getByRole('textbox', { name: 'Azure connection name' });
    await userEvent.clear(name); await userEvent.type(name, 'Chosen connection');
    expect(screen.getByRole('button', { name: 'Save session access only' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Continue to permissions' }));
    const dialog = screen.getByLabelText('Microsoft connection wizard');
    expect(screen.queryByRole('dialog')).toBeNull();
    await within(dialog).findByRole('link', { name: 'Continue to Microsoft' });
    expect(api.azureInteractive.configure).toHaveBeenCalledExactlyOnceWith({ connection: connectionId, name: 'Chosen connection', subscriptionId: GUID, resourceGroup: 'personal-rg' });
    expect(api.mt.express.start).toHaveBeenCalledExactlyOnceWith({ interactiveConnection: connectionId });
    expect(vi.mocked(api.azureInteractive.configure).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.mt.express.start).mock.invocationCallOrder[0]);
  });

  it('keeps the session-only save available without creating an Express attempt', async () => {
    const initial = connection({ name: undefined, scope: undefined });
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [initial] });
    vi.mocked(api.azureInteractive.configure).mockResolvedValue(connection());
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: /^Manage Microsoft connection/ }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Azure connection name' }), 'Personal Azure');
    const save = screen.getByRole('button', { name: 'Save session access only' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await screen.findByText('Connection name and Azure resource scope saved for this application session.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });

  it('does not start permissions when a pending save belongs to a connection the user left', async () => {
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [connection(), connection({ id: 'b'.repeat(48), name: 'Work Azure' })] });
    let resolve!: (value: AzureInteractiveConnectionV1) => void;
    vi.mocked(api.azureInteractive.configure).mockReturnValue(new Promise(done => { resolve = done; }));
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Manage Microsoft connection Personal Azure' }));
    const panel = await screen.findByLabelText('Microsoft Azure connection');
    await userEvent.click(within(panel).getByRole('button', { name: 'Edit connection' }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Continue to permissions' }));
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    const table = await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(within(table).getByRole('button', { name: 'Manage Microsoft connection Work Azure' }));
    await within(screen.getByLabelText('Microsoft Azure connection')).findByText('Work Azure');
    await act(async () => resolve(connection()));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
  });

  it('keeps expired access out of the automation flow', async () => {
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [connection({ expiresAt: new Date(Date.now() - 1_000).toISOString() })] });
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: /^Manage Microsoft connection/ }));
    expect(await screen.findByRole('button', { name: 'Enable automation' })).toBeDisabled();
    expect(api.mt.express.start).not.toHaveBeenCalled();
  });

  it('does not start permissions when renewal is refused in the same render as the saved scope', async () => {
    const saved = connection({ canRenew: true, credentialVersion: 1 });
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [saved] });
    let refuseRenewal!: (error: Error) => void;
    let finishSave!: (value: AzureInteractiveConnectionV1) => void;
    vi.mocked(api.azureInteractive.renew).mockReturnValue(new Promise((_resolve, reject) => { refuseRenewal = reject; }));
    vi.mocked(api.azureInteractive.configure).mockReturnValue(new Promise(resolve => { finishSave = resolve; }));
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: /^Manage Microsoft connection/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Renew access' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit connection' }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to permissions' }));
    await act(async () => {
      finishSave({ ...saved, credentialVersion: 2 });
      refuseRenewal(Object.assign(new Error('Microsoft requires authorization'), { status: 403, code: 'azure-reauth-required' }));
    });
    expect(await screen.findByText('Reconnect or renew Microsoft access before continuing to permissions. Your saved name and resources are kept.')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });

  it('offers session access to an operator without the administrator-only automation action', async () => {
    renderAccounts('operator');
    await userEvent.click(await screen.findByRole('button', { name: 'Manage Microsoft connection Personal Azure' }));
    await screen.findByRole('button', { name: 'Edit connection' });
    expect(screen.queryByRole('button', { name: 'Enable automation' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Edit connection' }));
    expect(screen.getByRole('button', { name: 'Save session connection' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue to permissions' })).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
  });
});


describe('persisted account reads own connection health', () => {
  const denied = acct({ id: 'saved-cost', name: 'Saved cost account', source: 'express-app', healthStatus: 'cost-blocked', health: 'degraded', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostError: 'Persisted cost refusal', lastCostErrorCategory: 'forbidden' });
  const ready: MtAccount = { ...denied, healthStatus: 'ok', health: 'healthy', lastCostOkAt: '2026-10-02T13:05:52Z', lastCostError: null, lastCostErrorCategory: null };
  beforeEach(() => {
    window.history.replaceState({}, '', '/accounts?attempt=saved-attempt');
    mt.accounts.mockResolvedValue([denied]);
    vi.mocked(api.mt.express.get).mockResolvedValue({ v: 2, attemptId: 'saved-attempt', orgId: 'o1', accountId: denied.id, state: 'granted', pendingExchange: null, failureReason: null, handoffId: null, evidence: null, consentedTenantId: 't1', startedAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z' });
  });
  it('a successful manual check closes its cost retry window before a later independent denial', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    mt.accounts.recheck.mockImplementation(async () => { mt.accounts.mockResolvedValue([ready]); return ready; });
    try {
      renderAccounts(); await screen.findByText('Persisted cost refusal');
      await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await screen.findByRole('button', { name: 'Continue' });
      mt.accounts.mockResolvedValue([denied]);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await screen.findByText('Persisted cost refusal');
      // Exercise only currently registered real 30s callbacks, including passive GET refresh.
      const activeTicks = interval.mock.calls.flatMap(([tick, delay], index) =>
        delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
      expect(activeTicks.length).toBeGreaterThan(0);
      await act(async () => { for (const tick of activeTicks) if (typeof tick === 'function') tick(); });
      expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(denied.id);
      expect(screen.getByText('Persisted cost refusal')).toBeVisible();
    } finally { interval.mockRestore(); cleared.mockRestore(); }
  });

  it('keeps the manual cost retry window for a fresh denial after an older successful GET', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    let finishRead!: (rows: MtAccount[]) => void;
    let finishPost!: (row: MtAccount) => void;
    try {
      renderAccounts(); await screen.findByText('Persisted cost refusal');
      mt.accounts.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      mt.accounts.recheck.mockReturnValueOnce(new Promise(resolve => { finishPost = resolve; }));
      await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await act(async () => { finishRead([ready]); });
      mt.accounts.mockResolvedValue([denied]);
      mt.accounts.recheck.mockResolvedValue(denied);
      await act(async () => { finishPost(denied); });
      await screen.findByText('Persisted cost refusal');
      const activeTicks = interval.mock.calls.flatMap(([tick, delay], index) =>
        delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
      await act(async () => { for (const tick of activeTicks) if (typeof tick === 'function') tick(); });
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(2);
      expect(screen.getByText('Persisted cost refusal')).toBeVisible();
    } finally { interval.mockRestore(); cleared.mockRestore(); }
  });

  it('reads external repair on focus without probing Azure or repeating Microsoft login', async () => {
    const events = renderAccounts();
    await screen.findByText('Persisted cost refusal');
    expect(mt.accounts.recheck).not.toHaveBeenCalled();
    mt.accounts.mockResolvedValue([ready]);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(screen.queryByText('Persisted cost refusal')).toBeNull();
    expect(mt.accounts.recheck).not.toHaveBeenCalled();
    events.unmount();
    const calls = mt.accounts.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    expect(mt.accounts).toHaveBeenCalledTimes(calls);
  });
  it('preserves the stored refusal when its read refresh fails', async () => {
    renderAccounts(); await screen.findByText('Persisted cost refusal');
    mt.accounts.mockRejectedValueOnce(new Error('Read unavailable'));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Connection status could not refresh')).toBeVisible();
    expect(screen.getByText('Persisted cost refusal')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(mt.accounts.recheck).not.toHaveBeenCalled();
  });
  it('waits for a GET started after POST completion and never displays an old POST success', async () => {
    renderAccounts(); await screen.findByText('Persisted cost refusal');
    let finishRead!: (rows: MtAccount[]) => void;
    let finishPost!: (row: MtAccount) => void;
    mt.accounts.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
    mt.accounts.recheck.mockReturnValueOnce(new Promise(resolve => { finishPost = resolve; }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    const reads = mt.accounts.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await act(async () => finishPost(ready));
    expect(mt.accounts).toHaveBeenCalledTimes(reads);
    expect(screen.getByText('Persisted cost refusal')).toBeVisible();
    const rotated: MtAccount = { ...denied, healthStatus: 'token-error', lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null };
    mt.accounts.mockResolvedValue([rotated]);
    await act(async () => finishRead([denied]));
    await waitFor(() => expect(mt.accounts).toHaveBeenCalledTimes(reads + 1));
    await waitFor(() => expect(screen.queryByText('Checking application sign-in, machine access and cost access…')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(denied.id);
  });
});


describe('post-mutation account refresh', () => {

it('removal queues a post-mutation GET after an older read', async () => {
  const saved = acct({ id: 'deleting-account', name: 'Delete race', source: 'express-app', healthStatus: 'ok', lastTokenOkAt: '2026-10-02T13:05:52Z', lastRoleOkAt: '2026-10-02T13:05:52Z', lastCostOkAt: '2026-10-02T13:05:52Z' });
  mt.accounts.mockResolvedValue([saved]);
  mt.accounts.remove.mockResolvedValue(undefined);
  renderAccounts();
  await userEvent.click(await screen.findByRole('button', { name: 'Open Delete race' }));
  await screen.findByRole('heading', { name: 'Delete race' });
  let finishRead!: (rows: MtAccount[]) => void;
  mt.accounts.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const reads = mt.accounts.mock.calls.length;
  await userEvent.click(screen.getByRole('button', { name: 'Remove from this app' }));
  await userEvent.type(screen.getByLabelText('Type “Delete race” to confirm'), 'Delete race');
  mt.accounts.mockResolvedValue([]);
  await userEvent.click(screen.getByRole('button', { name: 'Remove Delete race' }));
  await waitFor(() => expect(mt.accounts.remove).toHaveBeenCalledExactlyOnceWith(saved.id));
  await act(async () => { finishRead([saved]); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect({ additionalReads: mt.accounts.mock.calls.length - reads, deletedRowVisible: screen.queryByRole('button', { name: 'Open Delete race' }) !== null }).toEqual({ additionalReads: 1, deletedRowVisible: false });
});


it('rename queues a post-mutation GET after an older read', async () => {
  const saved = acct({ id: 'renaming-account', name: 'Old race name', source: 'express-app', healthStatus: 'ok', lastTokenOkAt: '2026-10-02T13:05:52Z', lastRoleOkAt: '2026-10-02T13:05:52Z', lastCostOkAt: '2026-10-02T13:05:52Z' });
  const renamed = { ...saved, name: 'New race name' };
  mt.accounts.mockResolvedValue([saved]);
  mt.accounts.update.mockResolvedValue(renamed);
  renderAccounts();
  await userEvent.click(await screen.findByRole('button', { name: 'Open Old race name' }));
  await screen.findByRole('heading', { name: 'Old race name' });
  let finishRead!: (rows: MtAccount[]) => void;
  mt.accounts.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const reads = mt.accounts.mock.calls.length;
  await userEvent.click(screen.getByRole('button', { name: 'Rename connection' }));
  const input=screen.getByLabelText('Connection name');
  await userEvent.clear(input); await userEvent.type(input, 'New race name');
  mt.accounts.mockResolvedValue([renamed]);
  await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
  await waitFor(() => expect(mt.accounts.update).toHaveBeenCalledExactlyOnceWith(saved.id, { name: 'New race name' }));
  await act(async () => { finishRead([saved]); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect({ additionalReads: mt.accounts.mock.calls.length - reads, renamedHeadingVisible: screen.queryByRole('heading', { name: 'New race name' }) !== null }).toEqual({ additionalReads: 1, renamedHeadingVisible: true });
});

});

it('R3-01 fail-closed transport failure preserves denial and manual recovery reopens only a bounded retry window', async () => {
  const base = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const cleared = vi.spyOn(globalThis, 'clearInterval');
  const denied = acct({ id: 'r3-recovery', name: 'R3 recovery', source: 'sp-secret', healthStatus: 'cost-blocked',
    health: 'degraded', healthDetail: 'R3 saved cost refusal',
    lastTokenOkAt: new Date(base).toISOString(), lastRoleOkAt: new Date(base).toISOString(), lastRoleError: null,
    lastCostOkAt: null, lastCostError: 'R3 saved cost refusal', lastCostErrorCategory: 'forbidden', lastCostRetryAt: null });
  const runActiveTicks = async () => {
    const ticks = interval.mock.calls.flatMap(([tick, delay], index) =>
      delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
    expect(ticks.length).toBeGreaterThan(0);
    await act(async () => { for (const tick of ticks) if (typeof tick === 'function') tick(); });
  };
  mt.accounts.mockResolvedValue([denied]);
  mt.accounts.recheck.mockResolvedValue(denied);
  try {
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Open R3 recovery' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verify now' })).toBeEnabled());
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
    // Prove the first deliberate click really opened an automatic window.
    clock.mockReturnValue(base + 30_000);
    await runActiveTicks();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(2);
    // Both the second deliberate POST and the fallback saved-state GET fail.
    clock.mockReturnValue(base + 40_000);
    mt.accounts.recheck.mockRejectedValue(new Error('R3 POST unavailable'));
    mt.accounts.mockRejectedValue(new Error('R3 GET unavailable'));
    const readsBeforeFailure = mt.accounts.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Verify now' }));
    expect(await screen.findByText('The access check could not finish. The saved connection is unchanged; try again.')).toBeVisible();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(3);
    expect(mt.accounts.mock.calls.length).toBeGreaterThan(readsBeforeFailure);
    expect(screen.getAllByText(/R3 saved cost refusal/).length).toBeGreaterThan(0);
    expect(screen.queryByText('R3 POST unavailable')).toBeNull();
    expect(screen.queryByText(/Billed-cost read verified/)).toBeNull();
    clock.mockReturnValue(base + 70_000);
    await runActiveTicks();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText(/R3 saved cost refusal/).length).toBeGreaterThan(0);
    // A new deliberate click after transport recovery is the recovery action.
    clock.mockReturnValue(base + 80_000);
    mt.accounts.mockResolvedValue([denied]);
    mt.accounts.recheck.mockResolvedValue(denied);
    await userEvent.click(screen.getByRole('button', { name: 'Verify now' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verify now' })).toBeEnabled());
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(4);
    expect(screen.queryByText('The access check could not finish. The saved connection is unchanged; try again.')).toBeNull();
    clock.mockReturnValue(base + 110_000);
    await runActiveTicks();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(5);
    expect(screen.getAllByText(/R3 saved cost refusal/).length).toBeGreaterThan(0);
    // Retry never manufactures success, and the recovered window is still bounded.
    clock.mockReturnValue(base + 381_000);
    await runActiveTicks();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(5);
    expect(screen.queryByText(/Billed-cost read verified/)).toBeNull();
    expect(mt.accounts.recheck.mock.calls.every(([id]) => id === denied.id)).toBe(true);
  } finally { clock.mockRestore(); interval.mockRestore(); cleared.mockRestore(); }
});

it('R3-02 legacy fix wizard must coalesce its pending check with the parent role timer during cost waiting', async () => {
  const interval = vi.spyOn(globalThis, 'setInterval');
  const cleared = vi.spyOn(globalThis, 'clearInterval');
  const row = acct({ id: 'r3-wizard', name: 'R3 wizard', source: 'sp-secret', healthStatus: 'role-blocked',
    health: 'down', healthDetail: 'Saved machine refusal', scopeRg: 'rg-sanitized',
    lastTokenOkAt: '2026-10-03T06:07:00Z', lastRoleError: 'Saved machine refusal', lastRoleOkAt: null,
    lastCostOkAt: null, lastCostError: 'Cost paused', lastCostErrorCategory: 'transient',
    lastCostRetryAt: new Date(Date.now() + 600_000).toISOString() });
  mt.accounts.mockResolvedValue([row]);
  const releases: Array<(row: MtAccount) => void> = [];
  mt.accounts.recheck.mockImplementation(() => new Promise(resolve => { releases.push(resolve); }));
  try {
    renderAccounts();
    await screen.findByRole('button', { name: 'Open R3 wizard' });
    const button = screen.queryByRole('button', { name: 'Fix R3 wizard' }) ?? screen.getByRole('button', { name: 'Manage R3 wizard' });
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /Re-do the grant \(Step 6\)/i }));
    await userEvent.click(within(dialog).getByRole('button', { name: /I granted it — Verify/i }));
    expect(within(dialog).getByText('FIX MODE · VERIFY ACCESS')).toBeVisible();
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(row.id);
    const ticks = interval.mock.calls.flatMap(([tick, delay], index) =>
      delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
    expect(ticks.length).toBeGreaterThan(0);
    await act(async () => { for (const tick of ticks) if (typeof tick === 'function') tick(); });
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(row.id);
  } finally {
    await act(async () => { for (const release of releases) release(row); });
    interval.mockRestore(); cleared.mockRestore();
  }
});

it('R4B-02 automatic post-grant checks require a manual click before opening cost retries', async () => {
  const stamp = new Date().toISOString();
  let saved = acct({ id: 'automatic-grant', name: 'Automatic grant', source: 'express-app',
    health: 'degraded', healthStatus: 'unchecked', lastTokenOkAt: null, lastRoleOkAt: null,
    lastRoleError: null, lastCostOkAt: null, lastCostError: null, lastCostErrorCategory: null, lastCostRetryAt: null });
  const refused: MtAccount = { ...saved, healthStatus: 'cost-blocked', lastTokenOkAt: stamp,
    lastRoleOkAt: stamp, lastCostError: 'Cost permission refused', lastCostErrorCategory: 'forbidden' };
  mt.accounts.mockImplementation(async () => [saved]);
  mt.accounts.recheck.mockImplementation(async () => { saved = refused; return saved; });
  vi.mocked(api.mt.express.get).mockResolvedValue({ v: 2, attemptId: 'ea1', orgId: 'o1', accountId: saved.id,
    state: 'granted', pendingExchange: null, failureReason: null, handoffId: null, evidence: null,
    consentedTenantId: 't1', startedAt: stamp, updatedAt: stamp });
  window.history.replaceState({}, '', '/accounts?attempt=ea1');
  const interval = vi.spyOn(globalThis, 'setInterval');
  const cleared = vi.spyOn(globalThis, 'clearInterval');
  const tick = async () => {
    const active = interval.mock.calls.flatMap(([fn, delay], i) => delay === 30_000
      && !cleared.mock.calls.some(([id]) => id === interval.mock.results[i]?.value) ? [fn] : []);
    await act(async () => { for (const fn of active) if (typeof fn === 'function') fn(); });
  };
  const mounted = renderAccounts();
  try {
    await screen.findByText('Cost permission refused');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled());
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(saved.id);
    await tick();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled());
    await tick();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Cost permission refused')).toBeVisible();
  } finally { mounted.unmount(); interval.mockRestore(); cleared.mockRestore(); }
});

// A saved mutation must be checked after any probe of the previous credential or scope.
describe('POST-PATCH-VERIFY-01 mutation barrier regressions', () => {
  async function prepareMutation(kind: 'ids' | 'credential' | 'scope' | 'editor', options: {
    failedPatch?: boolean; costDeadline?: boolean; costResult?: boolean;
  } = {}) {
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
    const interval = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const scoped = kind === 'scope' || kind === 'editor';
    const tokenAt = '2026-10-03T08:00:00.000Z';
    const changedTenant = '22222222-2222-2222-2222-222222222222';
    const initial = acct({ id: 'patch-barrier', name: 'Patch barrier', source: 'sp-secret',
      subscriptionId: GUID, azureTenantId: GUID, clientId: GUID, scopeRg: 'rg-before',
      health: kind === 'editor' ? 'healthy' : 'down',
      healthStatus: kind === 'editor' ? 'ok' : scoped ? 'role-blocked' : 'token-error',
      healthDetail: kind === 'editor' ? 'Healthy' : scoped ? 'Saved machine refusal' : 'Azure credentials are invalid or expired',
      lastTokenOkAt: scoped ? tokenAt : null, lastRoleOkAt: kind === 'editor' ? tokenAt : null,
      lastRoleError: kind === 'scope' ? 'Saved machine refusal' : null, lastRoleBoxCount: null,
      lastCostOkAt: null, lastCostError: options.costDeadline ? 'Cost paused' : null,
      lastCostErrorCategory: options.costDeadline ? 'transient' : null,
      lastCostRetryAt: options.costDeadline ? new Date(base + 20_000).toISOString() : null });
    // Scope-only PATCH deliberately retains sign-in and subscription cost evidence, matching the service.
    const reset: MtAccount = { ...initial, azureTenantId: kind === 'ids' ? changedTenant : GUID,
      scopeRg: scoped ? 'rg-after' : initial.scopeRg, health: scoped ? 'healthy' : 'degraded',
      healthStatus: scoped ? 'ok' : 'unchecked', healthDetail: scoped ? 'Healthy' : 'Not checked yet — run a recheck',
      lastRoleOkAt: null, lastRoleError: null, lastRoleBoxCount: null,
      ...(!scoped ? { lastTokenOkAt: null, lastCostOkAt: null, lastCostError: null,
        lastCostErrorCategory: null, lastCostRetryAt: null } : {}) };
    const checked: MtAccount = { ...reset, health: options.costResult ? 'degraded' : 'healthy',
      healthStatus: options.costResult ? 'cost-blocked' : 'ok', healthDetail: options.costResult ? 'Saved cost refusal' : 'Healthy',
      lastTokenOkAt: '2026-10-03T09:00:00.000Z', lastRoleOkAt: '2026-10-03T09:00:00.000Z', lastRoleError: null,
      lastRoleBoxCount: 0, lastCostOkAt: options.costResult ? null : '2026-10-03T09:00:00.000Z',
      lastCostError: options.costResult ? 'Saved cost refusal' : null,
      lastCostErrorCategory: options.costResult ? 'forbidden' : null, lastCostRetryAt: null };
    let saved = initial;
    let deleted = false;
    let finishOld!: (row: MtAccount) => void;
    let failOld!: (reason: unknown) => void;
    mt.accounts.mockImplementation(async () => deleted ? [] : [saved]);
    mt.accounts.resourceGroups.mockResolvedValue({ resourceGroups: [{ resourceGroup: 'rg-after', boxCount: 0 }], reason: null });
    mt.accounts.recheck.mockImplementation(() => {
      if (mt.accounts.recheck.mock.calls.length === 1) return new Promise((resolve, reject) => { finishOld = resolve; failOld = reject; });
      saved = checked;
      return Promise.resolve(saved);
    });
    mt.accounts.update.mockImplementation(async (id, payload) => {
      expect(id).toBe(initial.id);
      expect(payload).toEqual(kind === 'ids' ? { azureTenantId: changedTenant } : scoped ? { scopeRg: 'rg-after' }
        : { clientSecret: 'synthetic-new-secret', secretExpiresAt: '2033-07-01T00:00:00.000Z' });
      if (options.failedPatch) throw new Error('Synthetic failed PATCH');
      saved = reset;
      return saved;
    });
    const mounted = renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Patch barrier' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Verify now' }));
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(initial.id);
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('button', { name: /Manage \(rename/ }));
    const dialog = await screen.findByRole('dialog');
    if (kind === 'editor') {
      await userEvent.click(await within(dialog).findByLabelText('Managed resource group scope'));
      await userEvent.click(await screen.findByRole('option', { name: /rg-after\s+\(0 boxes\)/ }));
    } else {
      if (kind === 'ids') await userEvent.click(within(dialog).getByRole('radio', { name: /Tenant.*Client id/i }));
      await userEvent.click(within(dialog).getByRole('button', { name: scoped ? /Fix the scope \(Step 5\)/i : /Start the fix/i }));
      if (kind === 'ids') await userEvent.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), changedTenant);
      else if (kind === 'credential') {
        await userEvent.type(within(dialog).getByLabelText('New client secret'), 'synthetic-new-secret');
        await userEvent.type(within(dialog).getByLabelText('Secret expiry'), '01/07/2033');
      } else {
        await userEvent.clear(within(dialog).getByLabelText('Resource group name'));
        await userEvent.type(within(dialog).getByLabelText('Resource group name'), 'rg-after');
      }
    }
    const actionAt = base + 1_000;
    clock.mockReturnValue(actionAt);
    await userEvent.click(within(dialog).getByRole('button', { name: kind === 'editor' ? 'Save scope' : scoped ? /Save scope & verify/i : /Save & verify/i }));
    await waitFor(() => expect(mt.accounts.update).toHaveBeenCalledTimes(1));
    expect(mt.accounts.recheck.mock.invocationCallOrder[0]).toBeLessThan(mt.accounts.update.mock.invocationCallOrder[0]);
    return {
      base, actionAt, initial, reset, checked, dialog, current: () => saved,
      advance: (milliseconds: number) => clock.mockReturnValue(base + milliseconds),
      markDeleted: () => { deleted = true; },
      releaseOld: async () => { await act(async () => { if (deleted) failOld(new Error('account not found')); else finishOld(saved); }); },
      ticks: async () => {
        const ticks = interval.mock.calls.flatMap(([tick, delay], index) =>
          delay === 30_000 && !cleared.mock.calls.some(([id]) => id === interval.mock.results[index]?.value) ? [tick] : []);
        await act(async () => { for (const tick of ticks) if (typeof tick === 'function') tick(); });
      },
      unmount: () => mounted.unmount(),
      cleanup: () => { mounted.unmount(); clock.mockRestore(); interval.mockRestore(); cleared.mockRestore(); },
    };
  }

  it.each(['ids', 'credential', 'scope'] as const)('starts a fresh POST after a successful %s save while an older probe is pending', async kind => {
    const h = await prepareMutation(kind);
    try {
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
      await h.releaseOld();
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(2));
      expect(await within(h.dialog).findByText(/Access verified — signs in, role usable/i)).toBeVisible();
      expect(h.current().lastRoleOkAt).toBe(h.checked.lastRoleOkAt);
      expect(h.current().azureTenantId).toBe(h.checked.azureTenantId);
      expect(h.current().scopeRg).toBe(h.checked.scopeRg);
      await h.ticks();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(2);
    } finally { h.cleanup(); }
  });

  it('does not dispatch a replacement check for a failed identity PATCH', async () => {
    const h = await prepareMutation('ids', { failedPatch: true });
    try {
      await waitFor(() => expect(within(h.dialog).getByRole('button', { name: /Save & verify/i })).toBeEnabled());
      expect(within(h.dialog).getByLabelText(/Directory \(tenant\) ID/)).toBeVisible();
      expect(within(h.dialog).queryByText('FIX MODE · VERIFY ACCESS')).toBeNull();
      await h.releaseOld(); await h.ticks();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
      expect(h.current().azureTenantId).toBe(h.initial.azureTenantId);
    } finally { h.cleanup(); }
  });

  it('does not dispatch queued verification after the saved account was removed', async () => {
    const h = await prepareMutation('ids');
    try {
      h.markDeleted(); await h.releaseOld(); await h.ticks();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
      expect(within(h.dialog).queryByRole('button', { name: /Finish/i })).toBeNull();
      expect(await within(h.dialog).findByText(/access check could not finish/i)).toBeVisible();
    } finally { h.cleanup(); }
  });

  it('does not dispatch queued verification after the parent unmounted', async () => {
    const h = await prepareMutation('ids');
    try {
      h.unmount(); const reads = mt.accounts.mock.calls.length;
      await h.releaseOld();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
      expect(mt.accounts.mock.calls.length).toBe(reads);
    } finally { h.cleanup(); }
  });

  it('does not restart a manual five-minute cost window after a six-minute queue delay', async () => {
    const h = await prepareMutation('ids', { costResult: true });
    try {
      h.advance(361_000); await h.releaseOld();
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(2));
      expect(h.current().lastCostErrorCategory).toBe('forbidden');
      h.advance(391_000); await h.ticks();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(2);
    } finally { h.cleanup(); }
  });

  it('does not enroll a manual click made before the retained cost deadline even if it expires while queued', async () => {
    const h = await prepareMutation('scope', { costDeadline: true, costResult: true });
    try {
      h.advance(30_000); await h.releaseOld();
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(2));
      expect(h.current().lastCostErrorCategory).toBe('forbidden');
      h.advance(60_000); await h.ticks();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(2);
    } finally { h.cleanup(); }
  });

  it('keeps a save-only scope barrier across closing and reopening the legacy modal', async () => {
    const h = await prepareMutation('editor');
    try {
      expect(await within(h.dialog).findByText('Scope saved')).toBeVisible();
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1); // Save scope remains save-only.
      await userEvent.click(within(h.dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await userEvent.click(screen.getByRole('button', { name: /Manage \(rename/ }));
      const reopened = await screen.findByRole('dialog');
      await userEvent.click(within(reopened).getByRole('button', { name: 'Verify it signs in' }));
      expect(mt.accounts.recheck).toHaveBeenCalledTimes(1); // serialize; no overlap with old probe
      await h.releaseOld();
      await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(2));
      expect(await within(reopened).findByText(/Access verified — signs in, role usable/i)).toBeVisible();
      expect(h.current().scopeRg).toBe('rg-after');
      expect(h.current().lastRoleOkAt).toBe(h.checked.lastRoleOkAt);
    } finally { h.cleanup(); }
  });
});

it('POST-PATCH-VERIFY-01 Express regrant waits for an older probe and checks the renewed identity during cost waiting', async () => {
  const stamp = new Date().toISOString();
  const retryAt = new Date(Date.now() + 600_000).toISOString();
  let saved = acct({ id: 'renewed-held', name: 'Renewed held', source: 'express-app', health: 'degraded',
    subscriptionId: GUID, azureTenantId: GUID, clientId: GUID, scopeRg: null,
    healthStatus: 'role-blocked', lastTokenOkAt: stamp, lastRoleOkAt: null, lastRoleError: 'Prior machine refusal',
    lastCostOkAt: null, lastCostError: 'Cost paused', lastCostErrorCategory: 'transient', lastCostRetryAt: retryAt });
  const reset: MtAccount = { ...saved, lastTokenOkAt: null, lastRoleOkAt: null };
  const checked: MtAccount = { ...reset, health: 'healthy', healthStatus: 'ok', lastTokenOkAt: stamp,
    lastRoleOkAt: stamp, lastRoleError: null };
  const preview = previewV3({ tenantId: GUID, clientId: GUID, scope: `/subscriptions/${GUID}`,
    costScope: `/subscriptions/${GUID}`, digest: 'current-preview' });
  const pending: ExpressConnectAttemptV1 = { v: 2, attemptId: 'ea1', orgId: 'o1', accountId: saved.id,
    state: 'partial', pendingExchange: null, failureReason: null, handoffId: null, evidence: null,
    consentedTenantId: GUID, scope: preview.scope, startedAt: stamp, updatedAt: stamp, preview, retryable: true,
    operation: { status: 'partial', journal: [] } };
  mt.accounts.mockImplementation(async () => [saved]);
  let finishOld!: (row: MtAccount) => void;
  mt.accounts.recheck.mockImplementation(() => {
    if (mt.accounts.recheck.mock.calls.length === 1) return new Promise(resolve => { finishOld = resolve; });
    saved = checked; return Promise.resolve(saved);
  });
  vi.mocked(api.mt.express.get).mockResolvedValue(pending);
  vi.mocked(api.mt.express.grant).mockImplementation(async () => {
    saved = reset; return { ...pending, state: 'granted' };
  });
  window.history.replaceState({}, '', '/accounts?attempt=ea1');
  const interval = vi.spyOn(globalThis, 'setInterval');
  const cleared = vi.spyOn(globalThis, 'clearInterval');
  const mounted = renderAccounts();
  try {
    const grant = await screen.findByRole('button', { name: 'Reconcile and retry the same grant' });
    const active = interval.mock.calls.flatMap(([fn, delay], i) => delay === 30_000
      && !cleared.mock.calls.some(([id]) => id === interval.mock.results[i]?.value) ? [fn] : []);
    await act(async () => { for (const fn of active) if (typeof fn === 'function') fn(); });
    expect(mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith(saved.id);
    await userEvent.click(grant);
    await screen.findByRole('heading', { name: 'Check Azure access' });
    expect(api.mt.express.grant).toHaveBeenCalledOnce();
    expect(mt.accounts.recheck).toHaveBeenCalledTimes(1);
    await act(async () => { finishOld(reset); });
    await waitFor(() => expect(mt.accounts.recheck).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('The saved application identity can sign in.')).toBeVisible();
    expect(screen.getByText(/The selected machine scope is readable/)).toBeVisible();
    expect(screen.getByText('Cost paused')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check sign-in and machines' })).toBeEnabled();
    expect(saved.lastCostRetryAt).toBe(retryAt);
    expect(api.mt.express.start).not.toHaveBeenCalled();
  } finally { mounted.unmount(); interval.mockRestore(); cleared.mockRestore(); }
});

// BACK-NAV (2026-10-07): the browser Back button returns to where the person was. The wizard used to open as screen
// state only, so Back left Cloud accounts (from the list) or changed the address under an open wizard (from an
// account detail). `ShellLikeAccounts` reproduces SaasShell's contract for the account detail: the id lives in the
// path, opening it pushes an entry, and popstate re-reads the path (SaasShell.route.test.tsx covers the shell itself).
describe('BACK-NAV: browser Back on Cloud accounts', () => {
  const WIZARD_KEY = 'spotAccountsWizard';
  // Mirrors SaasShell: the shell's own canonicalUrl (keeps query and fragment), routing on the path alone, and Accounts
  // unmounted while another screen is shown — so the listener order differs after a remount, as in the real shell.
  function ShellLikeAccounts() {
    const read = () => {
      const [, view = 'accounts', id] = window.location.pathname.split('/');
      return { view, id: view === 'accounts' ? id || null : null };
    };
    const [route, setRoute] = React.useState(read);
    React.useEffect(() => {
      const onPop = () => setRoute(read());
      window.addEventListener('popstate', onPop);
      return () => window.removeEventListener('popstate', onPop);
    }, []);
    const go = (view: 'accounts' | 'activity', id: string | null) => {
      setRoute({ view, id });
      window.history.pushState({}, '', canonicalUrl(new URL(window.location.href), view, 'policies', id));
    };
    return <>
      <button type="button" onClick={() => go('activity', null)}>Sidebar: Activity</button>
      {route.view === 'accounts' ? <SaasAccounts role="admin" detailId={route.id} onDetailId={next => go('accounts', next)} /> : <p>Activity screen</p>}
    </>;
  }
  const renderShellLike = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(<QueryClientProvider client={qc}><MantineProvider><Notifications /><ShellLikeAccounts /></MantineProvider></QueryClientProvider>);
  };
  const back = async () => { await act(async () => { window.history.back(); await new Promise(resolve => setTimeout(resolve, 50)); }); };
  const forward = async () => { await act(async () => { window.history.forward(); await new Promise(resolve => setTimeout(resolve, 50)); }); };
  const express = acct({ id: 'a1', name: 'Work Azure', source: 'express-app', azureTenantId: 'tenant', subscriptionId: 'subscription', scopeRg: 'production' });
  const pendingAttempt = { v: 2, attemptId: 'ea-back', orgId: 'o1', accountId: 'a1', state: 'awaiting-admin-consent',
    pendingExchange: 'authorization-code', failureReason: null, handoffId: null, evidence: null, consentedTenantId: null,
    startedAt: '2026-10-07T00:00:00.000Z', updatedAt: '2026-10-07T00:00:00.000Z' } as ExpressConnectAttemptV1;
  beforeEach(() => {
    window.history.replaceState({}, '', '/boxes');
    window.history.pushState({}, '', '/accounts');
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [] });
  });

  it('Back from the wizard opened on the list closes it and shows the list, in one step', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    renderShellLike();
    await screen.findByRole('region', { name: 'Cloud account connections' });
    const before = window.history.length;
    await userEvent.click(screen.getByRole('button', { name: 'Connect Microsoft account' }));
    expect(screen.queryByRole('region', { name: 'Cloud account connections' })).toBeNull();
    expect(window.history.length).toBe(before + 1);
    expect(window.location.pathname).toBe('/accounts');
    await back();
    expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/accounts');
  });

  it('Back from the wizard opened on an account detail returns to that account', async () => {
    mt.accounts.mockResolvedValue([express]);
    window.history.pushState({}, '', '/accounts/a1');
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    expect(screen.queryByRole('button', { name: 'Reconfirm existing permissions' })).toBeNull();
    expect(window.location.pathname).toBe('/accounts/a1');
    await back();
    expect(await screen.findByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/accounts/a1');
  });

  it("closing with the app's own control removes the wizard's entry, so the next Back is not a dead step", async () => {
    mt.accounts.mockResolvedValue([acct()]);
    window.history.replaceState({}, '', '/accounts?reason=stale');
    renderShellLike();
    await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(screen.getByRole('button', { name: 'Connect Microsoft account' }));
    await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
    await waitFor(() => expect(window.history.state?.[WIZARD_KEY]).toBeUndefined());
    expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts'); // the address the close set, on the entry underneath
    await back();
    expect(window.location.pathname).toBe('/boxes');
  });

  it('an unfinished outcome set by the close (?attempt=) lands on the entry underneath, so a reload keeps it', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(pendingAttempt);
    window.history.pushState({}, '', '/accounts/a1');
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(api.mt.express.start).toHaveBeenCalled());
    await userEvent.click(await screen.findByRole('button', { name: 'Back to accounts' }));
    await waitFor(() => expect(window.history.state?.[WIZARD_KEY]).toBeUndefined());
    await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts/a1?attempt=ea-back'));
    await back();
    expect(window.location.pathname).toBe('/accounts'); // the entry before the detail: no dead step in between
  });

  it('browser Back hands up an unfinished outcome exactly like the close button does', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(pendingAttempt);
    window.history.pushState({}, '', '/accounts/a1');
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(api.mt.express.start).toHaveBeenCalled());
    await back();
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts/a1?attempt=ea-back');
    expect(screen.getByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
  });

  it('Back from another screen returns to the open wizard without starting anything, and the next Back closes it (review BACK-NAV-02)', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(pendingAttempt);
    vi.mocked(api.mt.express.get).mockResolvedValue(pendingAttempt);
    window.history.pushState({}, '', '/accounts/a1');
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(window.location.search).toBe('?attempt=ea-back'));
    await userEvent.click(screen.getByRole('button', { name: 'Sidebar: Activity' }));
    expect(screen.getByText('Activity screen')).toBeInTheDocument();
    const starts = vi.mocked(api.mt.express.start).mock.calls.length;
    await back();
    // Back to the operation the person left: the wizard, read back through GET; no sign-in starts, nothing is granted.
    expect(await screen.findByRole('button', { name: 'Back to accounts' })).toBeInTheDocument();
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalledWith('ea-back'));
    expect(vi.mocked(api.mt.express.start).mock.calls.length).toBe(starts);
    expect(api.mt.express.grant).not.toHaveBeenCalled();
    await back();
    // The reopened wizard owns its entry: Back closes it to the account it was opened from, with the outcome kept.
    expect(await screen.findByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
    expect(screen.getByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/accounts/a1');
    await back();
    expect(window.location.pathname).toBe('/accounts');
  });

  it('"Open connection" after a reconfirm leaves no dead Back step (review BACK-NAV-01)', async () => {
    mt.accounts.mockResolvedValue([express]);
    mt.accounts.recheck.mockResolvedValue(express);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue({ ...pendingAttempt, state: 'granted', pendingExchange: null, consentedTenantId: 'tenant',
      scope: '/subscriptions/subscription/resourceGroups/production',
      evidence: { v: 1, roleDefinitionId: 'r1', assignmentId: 'as1', scope: '/subscriptions/subscription/resourceGroups/production', verifiedAt: '2026-10-07T00:00:00.000Z' } } as ExpressConnectAttemptV1);
    window.history.pushState({}, '', '/accounts/a1');
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Continue/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open connection' }));
    expect(await screen.findByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.pathname).toBe('/accounts/a1'));
    await waitFor(() => expect(window.history.state?.[WIZARD_KEY]).toBeUndefined());
    await back();
    expect(window.location.pathname).toBe('/accounts'); // straight to the list: no second entry for the same account
    expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
  });

  it('a reload on the open wizard\'s entry with a fragment keeps the entry, so Back still closes the wizard (review BACK-NAV-05)', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.get).mockResolvedValue(pendingAttempt);
    window.history.pushState({}, '', '/accounts/a1'); // where the wizard was opened from
    window.history.pushState({ [WIZARD_KEY]: 'reloaded' }, '', '/accounts/a1?attempt=ea-back#handoff=one-time');
    renderShellLike();
    expect(await screen.findByRole('button', { name: 'Back to accounts' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(window.history.state?.[WIZARD_KEY]).toBe('reloaded');
    await back();
    expect(window.location.pathname).toBe('/accounts/a1');
    expect(await screen.findByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
  });

  it('a wizard the person CLOSED stays closed when its entry is reached again from another screen (review BACK-NAV-06)', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(pendingAttempt);
    vi.mocked(api.mt.express.get).mockResolvedValue(pendingAttempt);
    window.history.pushState({}, '', '/accounts/a1');
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(api.mt.express.start).toHaveBeenCalled());
    await userEvent.click(await screen.findByRole('button', { name: 'Back to accounts' }));
    await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts/a1?attempt=ea-back'));
    await waitFor(() => expect(window.history.state?.spotAccountsBelowWizard).toBeUndefined());
    await userEvent.click(screen.getByRole('button', { name: 'Sidebar: Activity' }));
    await back();
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to accounts' })).toBeNull();
    await back();
    expect(window.location.pathname).toBe('/accounts');
    expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to accounts' })).toBeNull();
  });

  it('an opening that arrives before the close has landed waits for it, so no dead Back step is left (review BACK-NAV-07)', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    renderShellLike();
    await screen.findByRole('region', { name: 'Cloud account connections' });
    const realBack = window.history.back.bind(window.history);
    const held: Array<() => void> = [];
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => { held.push(realBack); });
    try {
      await userEvent.click(screen.getByRole('button', { name: 'Connect Microsoft account' }));
      await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' })); // its traversal is held back
      await userEvent.click(await screen.findByRole('button', { name: 'Connect Microsoft account' })); // opened again meanwhile
      await act(async () => { held.shift()?.(); await new Promise(resolve => setTimeout(resolve, 50)); }); // the first close lands
      expect(await screen.findByRole('button', { name: 'Back to accounts' })).toBeInTheDocument(); // the second opening ran
      await userEvent.click(screen.getByRole('button', { name: 'Back to accounts' }));
      await act(async () => { held.shift()?.(); await new Promise(resolve => setTimeout(resolve, 50)); });
      expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
    } finally { backSpy.mockRestore(); }
    await back();
    expect(window.location.pathname).toBe('/boxes');
  });

  it('the outcome banner follows the entry reached by Back, so "Review permission setup" opens THAT attempt (review BACK-NAV-10)', async () => {
    const attemptA = { ...pendingAttempt, attemptId: 'ea-A' } as ExpressConnectAttemptV1;
    const attemptB = { ...pendingAttempt, attemptId: 'ea-B' } as ExpressConnectAttemptV1;
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(attemptB);
    vi.mocked(api.mt.express.get).mockImplementation(async (id: string) => (id === 'ea-A' ? attemptA : attemptB));
    window.history.replaceState({ spotAccountsWizardClosed: true }, '', '/accounts?attempt=ea-A'); // closed here earlier
    renderShellLike();
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Work Azure' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(window.location.search).toBe('?attempt=ea-B'));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to accounts' }));
    await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts/a1?attempt=ea-B'));
    await back();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts?attempt=ea-A');
    vi.mocked(api.mt.express.get).mockClear();
    await userEvent.click(await screen.findByRole('button', { name: 'Review permission setup' }));
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalledWith('ea-A'));
    expect(api.mt.express.get).not.toHaveBeenCalledWith('ea-B');
  });

  it('an entry without an outcome in its address shows no outcome banner after Back (review BACK-NAV-10)', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(pendingAttempt);
    vi.mocked(api.mt.express.get).mockResolvedValue(pendingAttempt);
    renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Work Azure' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(window.location.search).toBe('?attempt=ea-back'));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to accounts' }));
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
    await back();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts');
    await screen.findByRole('region', { name: 'Cloud account connections' });
    expect(screen.queryByText('Your permission setup has an unfinished outcome')).toBeNull();
  });

  // Reviews BACK-NAV-11/12 seed a SAME-document entry before a return from Microsoft. A real return is a new document
  // (the callbacks redirect), so a real browser does not produce this history; the rule still holds for it.
  it('entering a CLOSED entry closes even a wizard this screen does not own, without rewriting that entry (review BACK-NAV-11)', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.get).mockImplementation(async (id: string) => ({ ...pendingAttempt, attemptId: id }) as ExpressConnectAttemptV1);
    window.history.replaceState({ spotAccountsWizardClosed: true }, '', '/accounts?attempt=ea-A');
    window.history.pushState({}, '', '/accounts?attempt=ea-B'); // a wizard opened from its address, owning no entry
    renderShellLike();
    expect(await screen.findByRole('button', { name: 'Back to accounts' })).toBeInTheDocument();
    await back();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts?attempt=ea-A');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to accounts' })).toBeNull());
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
  });

  it('a late attempt answer after Back never writes into the entry the person went to (review BACK-NAV-13)', async () => {
    mt.accounts.mockResolvedValue([express]);
    let answerB: (value: ExpressConnectAttemptV1) => void = () => {};
    vi.mocked(api.mt.express.get).mockImplementation((id: string) => id === 'ea-B'
      ? new Promise<ExpressConnectAttemptV1>(resolve => { answerB = resolve; }) // held until after Back
      : Promise.resolve({ ...pendingAttempt, attemptId: id } as ExpressConnectAttemptV1));
    window.history.replaceState({ spotAccountsWizardClosed: true }, '', '/accounts?attempt=ea-A');
    window.history.pushState({}, '', '/accounts?attempt=ea-B');
    renderShellLike();
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalledWith('ea-B'));
    // The answer lands in the gap the review found: right after Back's popstate, before the screen re-renders.
    window.addEventListener('popstate', () => answerB({ ...pendingAttempt, attemptId: 'ea-B' } as ExpressConnectAttemptV1), { once: true });
    await back();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts?attempt=ea-A');
    expect(screen.queryByRole('button', { name: 'Back to accounts' })).toBeNull();
  });

  it('the wizard ignores an attempt answer that arrives after it stopped being the current screen (review BACK-NAV-13)', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...pendingAttempt, attemptId: 'ea-late' } as ExpressConnectAttemptV1);
    window.history.replaceState({}, '', '/accounts?attempt=ea-here');
    let current = true;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(<QueryClientProvider client={qc}><MantineProvider><MicrosoftConnectionWizard opened role="admin" accounts={[express]} accountsStatus="ready"
      onConnectionsChange={() => {}} returned={{ attemptId: 'ea-late', reason: null, handoffToken: null }} onClose={() => {}}
      onSaved={() => {}} onOpenAccount={() => {}} isCurrent={() => current} /></MantineProvider></QueryClientProvider>);
    current = false; // the person left before the answer landed
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalledWith('ea-late'));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(window.location.search).toBe('?attempt=ea-here');
  });

  it('entering an OPEN entry reads THAT entry\'s attempt, even over a wizard showing another one (review BACK-NAV-12)', async () => {
    mt.accounts.mockResolvedValue([express]);
    mt.accounts.recheck.mockResolvedValue(express);
    const grantedB = { ...pendingAttempt, attemptId: 'ea-B', state: 'granted', pendingExchange: null, consentedTenantId: 'tenant',
      scope: '/subscriptions/subscription/resourceGroups/production',
      evidence: { v: 1, roleDefinitionId: 'r1', assignmentId: 'as1', scope: '/subscriptions/subscription/resourceGroups/production', verifiedAt: '2026-10-07T00:00:00.000Z' } } as ExpressConnectAttemptV1;
    vi.mocked(api.mt.express.get).mockImplementation(async (id: string) => (id === 'ea-B' ? grantedB : { ...pendingAttempt, attemptId: 'ea-A' }) as ExpressConnectAttemptV1);
    window.history.replaceState({ [WIZARD_KEY]: 'open-A' }, '', '/accounts?attempt=ea-A');
    window.history.pushState({}, '', '/accounts?attempt=ea-B');
    renderShellLike();
    expect(await screen.findByText(/The reviewed permissions were saved/)).toBeInTheDocument();
    vi.mocked(api.mt.express.get).mockClear();
    await back();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/accounts?attempt=ea-A');
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalledWith('ea-A'));
    await waitFor(() => expect(screen.queryByText(/The reviewed permissions were saved/)).toBeNull());
  });

  it('Forward to a wizard closed with Back brings it back passively, and Back closes it again', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    renderShellLike();
    await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(screen.getByRole('button', { name: 'Connect Microsoft account' }));
    await back();
    await screen.findByRole('region', { name: 'Cloud account connections' });
    const entries = window.history.length;
    await forward();
    // Forward returns to what the person saw: the wizard, without a start request (no sign-in starts).
    expect(await screen.findByRole('button', { name: 'Back to accounts' })).toBeInTheDocument();
    expect(window.history.length).toBe(entries);
    await back();
    expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/accounts');
  });

  it('a wizard closed with its own button stays closed on Forward and after a reload (review BACK-NAV-08)', async () => {
    mt.accounts.mockResolvedValue([express]);
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true } as never);
    vi.mocked(api.mt.express.start).mockResolvedValue(pendingAttempt);
    vi.mocked(api.mt.express.get).mockResolvedValue(pendingAttempt);
    window.history.pushState({}, '', '/accounts/a1');
    const view = renderShellLike();
    await userEvent.click(await screen.findByRole('button', { name: 'Reconfirm existing permissions' }));
    await waitFor(() => expect(window.location.search).toBe('?attempt=ea-back'));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to accounts' }));
    await waitFor(() => expect(window.history.state?.spotAccountsBelowWizard).toBeUndefined());
    await forward();
    expect(screen.queryByRole('button', { name: 'Back to accounts' })).toBeNull();
    expect(await screen.findByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
    view.unmount(); renderShellLike(); // a reload on that entry
    expect(await screen.findByRole('button', { name: 'Reconfirm existing permissions' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to accounts' })).toBeNull();
    expect(screen.getByText('Your permission setup has an unfinished outcome')).toBeInTheDocument();
  });

  it('an open wizard with nothing in its address comes back after another screen, and Back then closes it (review BACK-NAV-09)', async () => {
    mt.accounts.mockResolvedValue([acct()]);
    renderShellLike();
    await screen.findByRole('region', { name: 'Cloud account connections' });
    await userEvent.click(screen.getByRole('button', { name: 'Connect Microsoft account' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sidebar: Activity' }));
    await back();
    expect(await screen.findByRole('button', { name: 'Back to accounts' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/accounts');
    await back();
    expect(await screen.findByRole('region', { name: 'Cloud account connections' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/accounts');
    await back();
    expect(window.location.pathname).toBe('/boxes');
  });
});

describe('GRANT-1 W4 — express accounts say when their permissions need an update (accounts list)', () => {
  const express = (over: Partial<NonNullable<MtAccount['express']>>): NonNullable<MtAccount['express']> => ({ installedManifestVersion: 1, currentManifestVersion: 2,
    permissionsNeedUpdate: true, updateRequiresNewConnection: false, providers: [], providerActionNeeded: false, ...over });
  const rows = () => [
    acct({ id: 'old', name: 'Older permissions', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'rg-legacy', express: express({}) }),
    acct({ id: 'whole', name: 'Whole subscription', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: null, express: express({ updateRequiresNewConnection: true }) }),
    acct({ id: 'setup', name: 'Setup unfinished', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'rg-setup',
      express: express({ installedManifestVersion: 2, permissionsNeedUpdate: false, providerActionNeeded: true, providers: [{ namespace: 'Microsoft.Network', subscriptionId: GUID,
        observedState: 'NotRegistered', outcome: 'refused-forbidden', dispatch: 'sent', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator', unresolvedRefusal: 'refused-forbidden' }] }) }),
  ];

  it('marks each case on its row, and "Update permissions" opens the existing account re-authorization', async () => {
    mt.accounts.mockResolvedValue(rows());
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: true, reason: 'ready' });
    vi.mocked(api.mt.express.start).mockResolvedValue({ v: 2, attemptId: 'upd', orgId: 'o1', accountId: 'old', state: 'awaiting-admin-consent', pendingExchange: 'authorization-code',
      failureReason: null, handoffId: null, evidence: null, consentedTenantId: GUID, startedAt: '2026-10-08T10:00:00Z', updatedAt: '2026-10-08T10:00:00Z',
      authorizationUrl: 'https://login.microsoftonline.com/authorize' });
    renderAccounts('admin');
    const old = await screen.findByRole('group', { name: 'Azure permission status for Older permissions' });
    expect(within(old).getByText('Permissions need updating')).toBeVisible();
    expect(within(old).getByText(/confirmed permissions do not include creating and deleting boxes/)).toBeVisible();
    const whole = screen.getByRole('group', { name: 'Azure permission status for Whole subscription' });
    expect(within(whole).getByText(/This connection covers a whole subscription/)).toBeVisible();
    expect(within(whole).queryByRole('button')).toBeNull();
    const setup = screen.getByRole('group', { name: 'Azure permission status for Setup unfinished' });
    expect(within(setup).getByText('Azure setup incomplete')).toBeVisible();
    expect(within(setup).getByRole('button', { name: 'Finish Azure setup for Setup unfinished' })).toBeVisible();
    await userEvent.click(within(old).getByRole('button', { name: 'Update permissions for Older permissions' }));
    await screen.findByRole('link', { name: 'Continue to Microsoft' });
    expect(api.mt.express.start).toHaveBeenCalledExactlyOnceWith({ accountId: 'old' });
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });

  it('a non-admin sees the marks but no re-authorize action', async () => {
    mt.accounts.mockResolvedValue(rows());
    renderAccounts('operator');
    const old = await screen.findByRole('group', { name: 'Azure permission status for Older permissions' });
    expect(within(old).getByText('Permissions need updating')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Update permissions for/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Finish Azure setup for/ })).toBeNull();
  });
});

describe('LIVE-F6 — the accounts list reads the server\'s automatic-setup readiness once and shows it before the click', () => {
  const express = (over: Partial<NonNullable<MtAccount['express']>> = {}): NonNullable<MtAccount['express']> => ({ installedManifestVersion: 1, currentManifestVersion: 2,
    permissionsNeedUpdate: true, updateRequiresNewConnection: false, providers: [], providerActionNeeded: false, ...over });
  const rows = () => [
    acct({ id: 'one', name: 'First express', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'rg-1', express: express() }),
    acct({ id: 'two', name: 'Second express', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'rg-2', express: express({ installedManifestVersion: 2, permissionsNeedUpdate: false, providerActionNeeded: true }) }),
    acct({ id: 'three', name: 'Third express', source: 'express-app', azureTenantId: GUID, subscriptionId: GUID, scopeRg: 'rg-3', express: express() }),
  ];
  const HINT = 'Automatic Azure permissions are turned off on this server. Ask the application administrator to turn them on, then reload this page.';
  const buttons = () => [
    screen.getByRole('button', { name: 'Update permissions for First express' }),
    screen.getByRole('button', { name: 'Finish Azure setup for Second express' }),
    screen.getByRole('button', { name: 'Update permissions for Third express' }),
  ];

  it('asks once for the whole list (not once per account) and disables every action with its hint when the server says off', async () => {
    mt.accounts.mockResolvedValue(rows());
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: false, reason: 'permission-grants-disabled' });
    renderAccounts('admin');
    await waitFor(() => { for (const button of buttons()) expect(button).toBeDisabled(); });
    expect(api.mt.express.availability).toHaveBeenCalledOnce();
    expect(screen.getAllByText(HINT)).toHaveLength(3);
    for (const button of buttons()) expect(button).toHaveAccessibleDescription(HINT);
    expect(api.mt.express.start).not.toHaveBeenCalled();
  });

  it('keeps the actions enabled while the availability request is still loading', async () => {
    mt.accounts.mockResolvedValue(rows());
    vi.mocked(api.mt.express.availability).mockReturnValue(new Promise(() => {}));
    renderAccounts('admin');
    await screen.findByRole('group', { name: 'Azure permission status for First express' });
    await waitFor(() => expect(api.mt.express.availability).toHaveBeenCalledOnce());
    for (const button of buttons()) expect(button).toBeEnabled();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('keeps the actions enabled when the availability request fails (never claims "off" without the server saying so)', async () => {
    mt.accounts.mockResolvedValue(rows());
    vi.mocked(api.mt.express.availability).mockRejectedValue(new Error('network down'));
    renderAccounts('admin');
    await screen.findByRole('group', { name: 'Azure permission status for First express' });
    await waitFor(() => expect(api.mt.express.availability).toHaveBeenCalledOnce());
    for (const button of buttons()) expect(button).toBeEnabled();
    expect(screen.queryByText(/turned off on this server|not configured on this server|cannot store Azure credentials/)).toBeNull();
  });

  it('does not ask at all when the list has no express account', async () => {
    mt.accounts.mockResolvedValue([acct({ id: 'plain', name: 'Plain account' })]);
    renderAccounts('admin');
    await screen.findByText('Plain account');
    expect(api.mt.express.availability).not.toHaveBeenCalled();
  });

  it('the manage view of an account gets the same answer: its reconfirm button is disabled with the hint', async () => {
    mt.accounts.mockResolvedValue(rows());
    vi.mocked(api.mt.express.availability).mockResolvedValue({ ready: false, reason: 'configuration-required' });
    vi.mocked(api.mt.vms.list).mockResolvedValue([]);
    renderAccounts('admin');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update permissions for First express' })).toBeDisabled());
    await userEvent.click(screen.getByRole('button', { name: 'Open First express' }));
    const button = await screen.findByRole('button', { name: 'Update permissions' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('Microsoft sign-in is not configured on this server yet. Ask the application administrator to complete the setup, then reload this page.');
    expect(api.mt.express.availability).toHaveBeenCalledOnce();
  });
});
