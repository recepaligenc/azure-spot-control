import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import {
  EXPRESS_BUNDLE_LINES, EXPRESS_MACHINE_BUNDLES, EXPRESS_PROVIDER_NAMESPACES, EXPRESS_SUBSCRIPTION_BUNDLES, providerResultLine,
  type DiscoveryResultV1, type ExpressProviderJournalEntryV1, type ExpressProviderResultV1, type ProviderObservedStateV1, type ProviderRegistrationOutcomeV1,
} from '@idlezero/contracts';
import * as review from './ExpressGrantReview';
import {
  COST_LINE, ExpressGrantPreviewBody, ExpressProviderAdvisory, ExpressProviderJournal, ExpressProviderResults, RUN_CODE_WARNING, SHARED_GROUP_WARNING,
  isCurrentPreview, previewBundleLines, providerAdvisoryLine,
} from './ExpressGrantReview';
import { previewV3 } from '../test/expressPreview';

const SUB = '11111111-2222-3333-4444-555555555555';
const scope = `/subscriptions/${SUB}/resourceGroups/production`;
const ui = (node: React.ReactNode) => render(<MantineProvider>{node}</MantineProvider>);
const LINES = EXPRESS_BUNDLE_LINES as Readonly<Record<string, string>>;
const itemsOf = (name: string) => within(screen.getByRole('list', { name })).getAllByRole('listitem').map(item => item.textContent);

describe('GRANT-1 W5 — the review says exactly what the manifest grants', () => {
  it('shows one line per granted bundle, in both directions against EXPRESS_BUNDLE_LINES, grouped by where it applies', () => {
    ui(<ExpressGrantPreviewBody preview={previewV3({ scope })} subscriptionLabel="My Azure subscription"/>);
    expect(screen.getByText('Review the Azure permissions this connection grants')).toBeVisible();
    expect(screen.getByText('Inside production')).toBeVisible();
    expect(screen.getByText('Across the subscription (read-only, plus the spot capacity score)')).toBeVisible();
    const machine = itemsOf('Granted inside production');
    const subscription = itemsOf('Granted across the subscription');
    // Direction 1: every granted bundle has its line.
    expect(machine).toEqual(EXPRESS_MACHINE_BUNDLES.map(key => LINES[key]));
    expect(subscription).toEqual(EXPRESS_SUBSCRIPTION_BUNDLES.map(key => LINES[key]));
    // Direction 2: every shown line belongs to a granted bundle (no line without a bundle, no extra line).
    const granted = new Set([...EXPRESS_MACHINE_BUNDLES, ...EXPRESS_SUBSCRIPTION_BUNDLES].map(key => LINES[key]));
    for (const line of [...machine, ...subscription]) expect(granted.has(line!)).toBe(true);
    expect(machine.length + subscription.length).toBe(granted.size);
  });

  it('names the providers, both warnings, and drops the old over-claiming sentence', () => {
    ui(<ExpressGrantPreviewBody preview={previewV3({ scope })}/>);
    expect(screen.getByText(`Resource providers to register: ${EXPRESS_PROVIDER_NAMESPACES.join(', ')} — subscription-wide, free; the app never unregisters them.`)).toBeVisible();
    expect(screen.getByText(SHARED_GROUP_WARNING)).toBeVisible();
    expect(screen.getByText(RUN_CODE_WARNING)).toBeVisible();
    expect(RUN_CODE_WARNING).toBe('Creating machines and changing disks are powerful even without running commands: whoever holds this access could run code in machines of this resource group.');
    // The shared-group warning names everything the role can do to what the app did NOT create, and the remedy.
    for (const part of ['delete or change machines the app did not create', 'delete disks, network cards, public IPs, security groups and snapshots',
      'open inbound rules on any network security group', 'change virtual networks and subnets', 'rewrite tags on any resource',
      'copy another machine’s disk through a snapshot, which reads its data', 'use a resource group that holds only this app’s machines']) {
      expect(SHARED_GROUP_WARNING).toContain(part);
    }
    // What approving can cost, at approval time — a stopped machine is not free.
    expect(screen.getByText(COST_LINE)).toBeVisible();
    expect(COST_LINE).toBe('Some of these actions cost money: creating machines, disks, public IPs, snapshots and Bastion. The app spends only when this app’s administrators have turned spending on, and a stopped machine still bills for its disk and public IP.');
    // The Bastion line says the app can create one but not delete it.
    expect(screen.getByText(LINES.bastion)).toBeVisible();
    expect(LINES.bastion).toBe('Set up Azure Bastion for a machine without a public IP (billed by the hour, about $140 a month; asks first). The app cannot delete a Bastion: remove it in Azure.');
    expect(screen.queryByText(/Create, start, stop and delete virtual machines; resize or rebuild them/)).toBeNull();
    // The full action list stays in the details section.
    expect(screen.getByText('Requested operations and application identity')).toBeInTheDocument();
    expect(screen.getByText(/Microsoft\.Compute\/virtualMachines\/write/)).toBeInTheDocument();
  });

  it('says what an older role still grants only when the server lists it', () => {
    const { unmount } = ui(<ExpressGrantPreviewBody preview={previewV3({ scope, retainedBeyondCurrent: ['Microsoft.Consumption/usageDetails/read'] })}/>);
    expect(screen.getByText('An earlier role on this subscription still grants: Microsoft.Consumption/usageDetails/read. It is not removed; an administrator may remove it in Azure.')).toBeVisible();
    unmount();
    ui(<ExpressGrantPreviewBody preview={previewV3({ scope })}/>);
    expect(screen.queryByText(/An earlier role on this subscription still grants/)).toBeNull();
  });

  it('a bundle this page cannot describe is shown as such, never dropped', () => {
    expect(previewBundleLines(['observe', 'future-bundle'])).toEqual([LINES.observe, 'A permission group this page cannot describe (future-bundle) — see the full action list below.']);
  });

  it('a pre-GRANT-1 (v2) review still renders its own details without the new claims', () => {
    const v2 = { v: 2 as const, tenantId: 't', clientId: 'app', scope, costScope: `/subscriptions/${SUB}`, machineActions: ['Microsoft.Compute/virtualMachines/read'], costActions: [], digest: 'old' };
    expect(isCurrentPreview(v2)).toBe(false);
    expect(isCurrentPreview(previewV3({ scope }))).toBe(true);
    ui(<ExpressGrantPreviewBody preview={v2}/>);
    expect(screen.getByText(`Machine access: ${scope}`)).toBeVisible();
    expect(screen.queryByText(/Resource providers to register/)).toBeNull();
  });
});

describe('GRANT-1 W3 — provider advisory in discovery (never blocks the grant)', () => {
  const row = (observedState: ProviderObservedStateV1, mayRegister: 'yes' | 'no' | 'unknown') => ({ namespace: 'Microsoft.Network', observedState, mayRegister });
  it('says nothing for a registered or registering provider, or one the signer may register', () => {
    expect(providerAdvisoryLine(row('Registered', 'no'))).toBeNull();
    expect(providerAdvisoryLine(row('Registering', 'unknown'))).toBeNull();
    expect(providerAdvisoryLine(row('NotRegistered', 'yes'))).toBeNull();
  });
  it('explains a provider the signer may not register, and an unknown right', () => {
    expect(providerAdvisoryLine(row('NotRegistered', 'no'))).toBe('Microsoft.Network is not registered and your Microsoft account may not register it: the roles will still be granted; an Owner or Contributor on the subscription can usually finish the registration in the Azure portal; this app then notices it on its next account check.');
    expect(providerAdvisoryLine(row('NotRegistered', 'unknown'))).toBe('Could not check whether you may register Microsoft.Network.');
  });
  it('never says "is not registered" when the state was not read', () => {
    for (const may of ['yes', 'no', 'unknown'] as const) expect(providerAdvisoryLine(row('unreadable', may)) ?? '').not.toMatch(/is not registered/);
    expect(providerAdvisoryLine(row('Unregistering', 'no'))).toBe('Microsoft.Network is being unregistered by someone in Azure; the app leaves it alone.');
  });
  it('renders the advisory lines as a labelled group', () => {
    ui(<ExpressProviderAdvisory discovery={{ v: 1, subscriptionId: SUB, visibleResourceGroups: [], signerCanAssignRoles: true, observedAt: '', providerRegistration: [row('NotRegistered', 'no'), { namespace: 'Microsoft.Compute', observedState: 'Registered', mayRegister: 'no' }] }}/>);
    const group = screen.getByRole('group', { name: 'Resource provider registration' });
    expect(within(group).getAllByText(/Microsoft\./)).toHaveLength(1);
  });
});

describe('GRANT-1 W3 — provider results and steps', () => {
  const result = (over: Partial<ExpressProviderResultV1>): ExpressProviderResultV1 => ({ namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered',
    outcome: 'not-registered', dispatch: 'none', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator', ...over });

  it('shows one line per provider, from the contract sentence', () => {
    const providers = [result({ namespace: 'Microsoft.Compute', observedState: 'Registered', outcome: 'registered' }),
      result({ dispatch: 'sent', outcome: 'refused-forbidden' })];
    ui(<ExpressProviderResults providers={providers}/>);
    const group = screen.getByRole('group', { name: 'Azure resource provider results' });
    for (const p of providers) expect(within(group).getByText(providerResultLine(p))).toBeVisible();
  });

  it('never shows "is not registered" for an unknown or unreadable result, whatever else it carries', () => {
    const states: ProviderObservedStateV1[] = ['NotRegistered', 'Registering', 'Registered', 'Unregistering', 'unreadable'];
    const outcomes: ProviderRegistrationOutcomeV1[] = ['registered', 'registering', 'refused-unauthorized', 'refused-forbidden', 'throttled', 'unavailable', 'conflict', 'malformed', 'deferred', 'unknown', 'not-registered'];
    const dispatches: ExpressProviderResultV1['dispatch'][] = ['none', 'sent', 'sent-outcome-unknown'];
    const unknowns: ExpressProviderResultV1[] = [];
    for (const observedState of states) for (const outcome of outcomes) for (const dispatch of dispatches) {
      if (observedState === 'unreadable' || outcome === 'unknown' || outcome === 'unavailable' || outcome === 'malformed' || dispatch === 'sent-outcome-unknown') {
        unknowns.push(result({ observedState, outcome, dispatch }));
      }
    }
    for (const r of unknowns) expect(providerResultLine(r)).not.toMatch(/is not registered/);
    ui(<ExpressProviderResults providers={[result({ observedState: 'unreadable', outcome: 'unavailable' }), result({ namespace: 'Microsoft.Compute', dispatch: 'sent-outcome-unknown', outcome: 'unknown' })]}/>);
    expect(screen.queryByText(/is not registered/)).toBeNull();
    expect(screen.getByText('Microsoft.Compute: a register request may have been sent; the outcome is unknown.')).toBeVisible();
  });

  it('renders nothing without results', () => {
    const { container } = ui(<ExpressProviderResults providers={[]}/>);
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it('lists provider steps on their own, and an unreadable recorded time is shown as recorded instead of crashing', () => {
    const entry = (over: Partial<ExpressProviderJournalEntryV1>): ExpressProviderJournalEntryV1 => ({ kind: 'provider-registration', subscriptionId: SUB,
      namespace: 'Microsoft.Network', observedState: 'NotRegistered', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator', dispatch: 'none',
      outcome: 'not-registered', at: '2026-10-08T10:00:00Z', ...over });
    const entries = [entry({}), entry({ dispatch: 'sent', outcome: 'refused-forbidden', at: 'not-a-time' })];
    ui(<ExpressProviderJournal entries={entries}/>);
    expect(screen.getByText('Resource provider steps')).toBeVisible();
    expect(screen.getByRole('group', { name: 'Provider step 1' })).toHaveTextContent(providerResultLine(entries[0]));
    expect(screen.getByRole('group', { name: 'Provider step 2' })).toHaveTextContent('Registration request sent');
    expect(screen.getByRole('group', { name: 'Provider step 2' })).toHaveTextContent('Recorded not-a-time');
  });
});


describe('round 5 — every approval surface carries the same disclosure and the same permission rule', () => {
  const RETAINED = 'Previously granted roles and assignments are retained; this application identity may also serve other connections.';
  it('5W1-B2: the shared review body itself says that earlier roles are kept (v3 and v2 alike)', () => {
    const { unmount } = ui(<ExpressGrantPreviewBody preview={previewV3({ scope })}/>);
    expect(screen.getByText(RETAINED)).toBeVisible();
    unmount();
    ui(<ExpressGrantPreviewBody preview={{ v: 2, tenantId: 't', clientId: 'app', scope, costScope: `/subscriptions/${SUB}`, machineActions: [], costActions: [], digest: 'old' }}/>);
    expect(screen.getByText(RETAINED)).toBeVisible();
  });

  it('5W1-B1: one rule blocks the grant when discovery says the signer cannot assign roles, with a reason for each audience', () => {
    const notice = (review as unknown as { grantPermissionNotice?: (d: unknown, a: 'owner' | 'guest') => { blocked: boolean; text: string } | null }).grantPermissionNotice;
    expect(typeof notice).toBe('function');
    const d = (grantPermissionStatus: DiscoveryResultV1['grantPermissionStatus'], signerCanAssignRoles = false) =>
      ({ v: 1, subscriptionId: SUB, visibleResourceGroups: [], signerCanAssignRoles, grantPermissionStatus, observedAt: '' }) as DiscoveryResultV1;
    expect(notice!(d('ready', true), 'owner')).toBeNull();
    expect(notice!(null, 'guest')).toBeNull();
    expect(notice!(d('admin-required'), 'owner')).toEqual({ blocked: true, text: expect.stringMatching(/Create a link below for an Azure administrator/) });
    expect(notice!(d('admin-required'), 'guest')).toEqual({ blocked: true, text: expect.stringMatching(/Ask the person who sent you this link/) });
    expect(notice!(d('admin-required'), 'guest')!.text).not.toMatch(/Create a link below/);
    expect(notice!(d('unknown'), 'owner')).toEqual({ blocked: false, text: expect.stringMatching(/has not confirmed/) });
    expect(notice!(d('unknown'), 'guest')).toEqual({ blocked: false, text: expect.stringMatching(/ask the person who sent you this link/i) });
  });
});


describe('round 7W sweep — the provider advisory never promises a role grant the signer cannot make', () => {
  it('with admin-required discovery it says the roles cannot be granted either', () => {
    const entry = { namespace: 'Microsoft.Network', observedState: 'NotRegistered' as const, mayRegister: 'no' as const };
    expect(providerAdvisoryLine(entry, true)).toMatch(/^Microsoft\.Network is not registered and your Microsoft account may not register it: it cannot grant the roles either;/);
    expect(providerAdvisoryLine(entry, true)).not.toMatch(/will still be granted/);
    ui(<ExpressProviderAdvisory discovery={{ v: 1, subscriptionId: SUB, visibleResourceGroups: [], signerCanAssignRoles: false, grantPermissionStatus: 'admin-required', observedAt: '', providerRegistration: [entry] }}/>);
    expect(screen.queryByText(/will still be granted/)).toBeNull();
    expect(screen.getByText(/cannot grant the roles either/)).toBeVisible();
  });
});
