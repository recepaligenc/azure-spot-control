import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { CloudVmDetailsV1 } from '@idlezero/contracts';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudConnectionsPanel } from './CloudConnectionsPanel';
import { api } from '../api';
vi.mock('../api', () => ({ api: { cloudConnections: { list: vi.fn(), readiness: vi.fn(), create: vi.fn(), setup: vi.fn(), signingKey: vi.fn(), verifySigningKey: vi.fn(), verify: vi.fn(), inventory: vi.fn(), vm: vi.fn(), disconnect: vi.fn(), pendingPower: vi.fn(), power: vi.fn(), powerResult: vi.fn() } } }));
const row = { id: 'cc012345678901234567890123', provider: 'aws' as const, name: 'Team AWS', scopeId: '123456789012', regions: ['eu-west-2'], generation: 1, status: 'pending' as const, createdAt: new Date().toISOString(), verifiedAt: null, firstInventoryAt: null, errorCode: null, capabilities: { inventory: true as const, cost: false as const, power: false as const, automation: false as const } };
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.cloudConnections.list).mockResolvedValue([]);
  vi.mocked(api.cloudConnections.readiness).mockResolvedValue({ aws: { configured: true, reason: null }, gcp: { configured: false, reason: 'issuer-unconfigured' } });
});
const mount = (canManage = true) => render(<MantineProvider><CloudConnectionsPanel canManage={canManage} /></MantineProvider>);
describe('post-login cloud connections', () => {
  it('keeps the AWS entry scoped to AWS without enabling another provider', async () => {
    vi.mocked(api.cloudConnections.list).mockResolvedValue([row, { ...row, id: 'cc' + 'f'.repeat(24), provider: 'gcp', name: 'Other provider' }]);
    render(<MantineProvider><CloudConnectionsPanel canManage providerOnly="aws" /></MantineProvider>);
    expect(await screen.findByText('Team AWS')).toBeVisible();
    expect(screen.queryByText('Other provider')).toBeNull();
    expect(screen.queryByLabelText('Cloud provider')).toBeNull();
    expect(screen.getByRole('heading', { name: 'AWS connections' })).toBeVisible();
  });

  it.each([[60, /AWS certificate is valid until/], [5, /AWS access ends soon/], [-1, /AWS access has ended/]])('shows when the AWS certificate ends (%i days from now)', async (days, text) => {
    vi.mocked(api.cloudConnections.readiness).mockResolvedValue({ aws: { configured: true, reason: null, certificateExpiresAt: new Date(Date.now() + days * 86_400_000).toISOString() }, gcp: { configured: false, reason: 'issuer-unconfigured' } });
    mount();
    expect(await screen.findByText(text)).toBeVisible();
  });

  it('shows unconfigured provider and never claims cloud control parity', async () => {
    vi.mocked(api.cloudConnections.readiness).mockResolvedValue({ aws: { configured: false, reason: 'vendor-unconfigured' }, gcp: { configured: false, reason: 'issuer-unconfigured' } });
    mount();
    expect(await screen.findByText(/AWS runtime identity is not configured/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Prepare cloud connection' })).toBeDisabled();
    expect(screen.getByText(/Power controls, cost reporting and automation are not available/)).toBeInTheDocument();
  });
  it('creates only selected identifiers, then explicitly verifies the applied setup and displays empty inventory', async () => {
    vi.mocked(api.cloudConnections.create).mockResolvedValue(row);
    vi.mocked(api.cloudConnections.setup).mockResolvedValue({ filename: 'connection.json', content: '{}', sha256: 'abc', instructions: ['Apply this stack in your selected account.'] });
    vi.mocked(api.cloudConnections.verify).mockResolvedValue({ connection: { ...row, status: 'connected' }, inventory: { resources: [], complete: true, errors: [], asOf: new Date().toISOString() } });
    mount(); const user = userEvent.setup();
    await user.type(screen.getByLabelText('Connection name'), 'Team AWS');
    await user.type(screen.getByLabelText('AWS account ID'), '123456789012');
    await user.click(screen.getByRole('button', { name: 'Prepare cloud connection' }));
    expect(await screen.findByText('Apply this stack in your selected account.')).toBeInTheDocument();
    expect(api.cloudConnections.create).toHaveBeenCalledWith({ provider: 'aws', name: 'Team AWS', accountId: '123456789012', regions: ['eu-west-2'] });
    expect(api.cloudConnections.verify).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Verify and load inventory' }));
    expect(await screen.findByText('No virtual machines found in the selected scope.')).toBeInTheDocument();
  });
  it('keeps mutation controls hidden for a read-only member', async () => {
    vi.mocked(api.cloudConnections.list).mockResolvedValue([{ ...row, status: 'connected' }]);
    mount(false);
    expect(await screen.findByText('Team AWS')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Connection name')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Inventory' })).toBeEnabled();
  });
  it('shows partial inventory as partial and clears resources after disconnect', async () => {
    vi.mocked(api.cloudConnections.list).mockResolvedValue([{ ...row, status: 'connected' }]);
    vi.mocked(api.cloudConnections.inventory).mockResolvedValue({ resources: [], complete: false, errors: [{ scope: 'eu-west-2', code: 'permission-denied' }], asOf: new Date().toISOString() });
    vi.mocked(api.cloudConnections.disconnect).mockResolvedValue({ disconnected: true });
    mount(); const user = userEvent.setup(); await user.click(await screen.findByRole('button', { name: 'Inventory' }));
    expect(await screen.findByText(/Inventory is incomplete/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.queryByText('Cloud inventory')).not.toBeInTheDocument());
    expect(api.cloudConnections.disconnect).toHaveBeenCalledWith(row.id);
  });
});

describe('verified Google signing-key rotation',()=>{
  const gcp={...row,provider:'gcp' as const,name:'Google team',scopeId:'customer-project',status:'connected' as const,signingKey:{kid:'old',status:'available' as const,verifiedAt:null}};
  beforeEach(()=>{
    vi.mocked(api.cloudConnections.list).mockResolvedValue([gcp]);
    vi.mocked(api.cloudConnections.setup).mockResolvedValue({filename:'keys.tf',content:'public old+next JWKS',sha256:'setup-hash',instructions:['Apply both public keys; keep the old key.']});
    vi.mocked(api.cloudConnections.signingKey).mockResolvedValue({connectionId:gcp.id,generation:7,current:{kid:'old',jwkThumbprint:'old-thumb',verifiedAt:null},available:true,jwksDigest:'digest',candidates:[{kid:'old',jwkThumbprint:'old-thumb'},{kid:'next',jwkThumbprint:'next-thumb'}]});
  });
  it('requires setup acknowledgement and successful candidate verification before changing the visible key',async()=>{
    vi.mocked(api.cloudConnections.verifySigningKey).mockResolvedValue({connection:{...gcp,signingKey:{...gcp.signingKey,kid:'next'}},inventory:{resources:[],complete:true,errors:[],asOf:new Date().toISOString()}});
    mount();const user=userEvent.setup();await user.click(await screen.findByRole('button',{name:'Rotate signing key'}));
    expect(await screen.findByText(/Current key: old/)).toBeInTheDocument();
    const submit=screen.getByRole('button',{name:'Verify replacement key'});expect(submit).toBeDisabled();
    expect(api.cloudConnections.verifySigningKey).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText('I applied this complete public key setup in the customer project'));
    await user.click(submit);
    await waitFor(()=>expect(api.cloudConnections.verifySigningKey).toHaveBeenCalledWith(gcp.id,{targetKid:'next',expectedGeneration:7,jwksDigest:'digest'}));
    expect(await screen.findByText('Cloud inventory')).toBeInTheDocument();
  });
  it('failed candidate preserves current connection and offers retry',async()=>{
    vi.mocked(api.cloudConnections.verifySigningKey).mockRejectedValue(new Error('Replacement key not yet accepted; current key unchanged'));
    mount();const user=userEvent.setup();await user.click(await screen.findByRole('button',{name:'Rotate signing key'}));
    await user.click(await screen.findByLabelText('I applied this complete public key setup in the customer project'));
    await user.click(screen.getByRole('button',{name:'Verify replacement key'}));
    expect(await screen.findByText('Replacement key not yet accepted; current key unchanged')).toBeInTheDocument();
    expect(screen.getByText(/Current key: old/)).toBeInTheDocument();expect(screen.getByText('connected')).toBeInTheDocument();
    expect(screen.getByRole('button',{name:'Verify replacement key'})).toBeEnabled();
  });
  it('read-only members cannot view rotation controls',async()=>{
    mount(false);await screen.findByText('Google team');expect(screen.queryByRole('button',{name:'Rotate signing key'})).not.toBeInTheDocument();
    expect(api.cloudConnections.signingKey).not.toHaveBeenCalled();
  });
  it('reloads an ambiguous promotion and does not retain the stale current-key claim', async () => {
    vi.mocked(api.cloudConnections.verifySigningKey).mockImplementation(async () => {
      vi.mocked(api.cloudConnections.list).mockResolvedValue([{ ...gcp, signingKey: { ...gcp.signingKey, kid: 'next' } }]);
      throw Object.assign(new Error('Signing key may have been saved; reload its status.'), { code: 'signing-key-result-unknown' });
    });
    mount(); const user = userEvent.setup(); await user.click(await screen.findByRole('button', { name: 'Rotate signing key' }));
    await user.click(await screen.findByLabelText('I applied this complete public key setup in the customer project'));
    await user.click(screen.getByRole('button', { name: 'Verify replacement key' }));
    expect(await screen.findByText('Signing key: next (available)')).toBeInTheDocument();
    expect(screen.queryByText(/Current key: old/)).not.toBeInTheDocument();
    expect(screen.getByText('Signing key may have been saved; reload its status.')).toBeInTheDocument();
  });
});


describe('fresh read-only VM details', () => {
  const connected = { ...row, status: 'connected' as const };
  const alpha = { id: 'arn:aws:ec2:eu-west-2:123456789012:instance/i-0123456789abcdef0', name: 'VM alpha', location: 'eu-west-2', state: 'running', spot: true };
  const beta = { ...alpha, id: 'arn:aws:ec2:eu-west-2:123456789012:instance/i-0123456789abcdef1', name: 'VM beta' };
  const detail = (extra: Partial<CloudVmDetailsV1> = {}): CloudVmDetailsV1 => ({
    connectionId: row.id, generation: 1, provider: 'aws', id: alpha.id, name: 'Fresh alpha', state: 'running',
    location: 'eu-west-2a', machineType: 't3.small', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'absent',
    asOf: '2026-09-26T12:30:00.000Z', management: { power: 'not-enabled', eligibility: 'not-assessed' }, ...extra,
  });
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  }
  beforeEach(() => {
    vi.mocked(api.cloudConnections.list).mockResolvedValue([connected]);
    vi.mocked(api.cloudConnections.inventory).mockResolvedValue({ resources: [alpha, beta], complete: true, errors: [], asOf: '2026-09-26T12:00:00.000Z' });
    vi.mocked(api.cloudConnections.vm).mockResolvedValue(detail());
    vi.mocked(api.cloudConnections.disconnect).mockResolvedValue({ disconnected: true });
  });
  const openInventory = async (canManage = true) => {
    const view = mount(canManage); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Inventory' }));
    await screen.findByText(alpha.name);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Inventory' })).toBeEnabled());
    return { user, view };
  };
  const detailsButton = (name = alpha.name) => within(screen.getByText(name).closest('tr')!).getByRole('button', { name: 'Details' });
  const region = () => screen.getByRole('region', { name: 'Virtual machine details' });

  it('reads current facts for the clicked VM, including normalized machine type, without offering power actions', async () => {
    const gcpId = 'projects/123456789012/zones/europe-west2-a/instances/18446744073709551610';
    vi.mocked(api.cloudConnections.list).mockResolvedValue([{ ...connected, provider: 'gcp', name: 'Team Google' }]);
    vi.mocked(api.cloudConnections.inventory).mockResolvedValue({ resources: [{ ...alpha, id: gcpId, location: 'europe-west2-a' }], complete: true, errors: [], asOf: '2026-09-26T12:00:00.000Z' });
    vi.mocked(api.cloudConnections.vm).mockResolvedValue(detail({ provider: 'gcp', id: gcpId, location: 'europe-west2-a', machineType: 'e2-medium' }));
    const { user } = await openInventory(false);
    expect(api.cloudConnections.vm).not.toHaveBeenCalled();
    await user.click(detailsButton());
    expect(await within(region()).findByText('e2-medium')).toBeInTheDocument();
    expect(api.cloudConnections.vm).toHaveBeenCalledWith(row.id, gcpId);
    for (const text of ['Fresh alpha', 'running', 'europe-west2-a', 'Spot', 'Persistent', 'Absent']) expect(within(region()).getByText(text)).toBeInTheDocument();
    expect(within(region()).getByRole('row', { name: /Checked/ })).toHaveTextContent(new Date('2026-09-26T12:30:00.000Z').toLocaleString());
    expect(within(region()).getByText(/Power controls: Not enabled. Management eligibility: Not assessed/)).toBeInTheDocument();
    expect(within(region()).getByText(/do not establish that starting or stopping this VM is safe/)).toBeInTheDocument();
    expect(within(region()).queryByRole('button', { name: /^(Start|Stop)/ })).not.toBeInTheDocument();
  });

  it('renders unknown facts explicitly instead of guessing storage, machine type, or eligibility', async () => {
    vi.mocked(api.cloudConnections.vm).mockResolvedValue(detail({ machineType: null, provisioning: 'unknown', rootStorage: 'unknown', localStorage: 'unknown', state: 'unknown', location: '' }));
    const { user } = await openInventory(); await user.click(detailsButton());
    await within(region()).findByText('Fresh alpha');
    for (const label of ['Machine type', 'Provisioning', 'Root storage', 'Local storage', 'State', 'Location']) expect(within(region()).getByRole('row', { name: `${label} Unknown` })).toBeInTheDocument();
  });

  it.each([
    [{ spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'disabled' }, ['Persistent', 'Active', 'Disabled']],
    [{ spotRequestType: 'one-time', spotRequestState: 'cancelled', stopProtection: 'enabled' }, ['One-time', 'Cancelled', 'Enabled']],
    [undefined, ['Unknown', 'Unknown', 'Unknown']],
  ] as const)('shows fresh AWS request/protection facts without enabling power: %j', async (awsPowerFacts, labels) => {
    vi.mocked(api.cloudConnections.vm).mockResolvedValue(detail({ provider: 'aws', awsPowerFacts }));
    const { user } = await openInventory(); await user.click(detailsButton());
    await within(region()).findByText('Fresh alpha');
    for (const [index, label] of ['Spot request type', 'Spot request state', 'Stop protection'].entries()) {
      expect(within(region()).getByRole('row', { name: `${label} ${labels[index]}` })).toBeInTheDocument();
    }
    expect(within(region()).getByText(/Power controls: Not enabled. Management eligibility: Not assessed/)).toBeInTheDocument();
    expect(within(region()).queryByRole('button', { name: /^(Start|Stop)/ })).not.toBeInTheDocument();
  });

  it('shows an explicit read error and refreshes with a new provider request', async () => {
    vi.mocked(api.cloudConnections.vm).mockRejectedValueOnce(new Error('VM no longer exists')).mockResolvedValueOnce(detail({ state: 'stopped' }));
    const { user } = await openInventory(); await user.click(detailsButton());
    expect(await within(region()).findByRole('alert')).toHaveTextContent('VM no longer exists');
    expect(within(region()).queryByText('Fresh alpha')).not.toBeInTheDocument();
    await user.click(within(region()).getByRole('button', { name: 'Refresh details' }));
    expect(await within(region()).findByText('stopped')).toBeInTheDocument();
    expect(api.cloudConnections.vm).toHaveBeenCalledTimes(2);
    expect(within(region()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores the older row response after selecting a different VM', async () => {
    const old = deferred<CloudVmDetailsV1>();
    vi.mocked(api.cloudConnections.vm).mockReturnValueOnce(old.promise).mockResolvedValueOnce(detail({ id: beta.id, name: 'Fresh beta' }));
    const { user } = await openInventory(); await user.click(detailsButton());
    expect(within(region()).getByRole('status')).toHaveTextContent('Loading current VM details');
    await user.click(detailsButton(beta.name));
    expect(await within(region()).findByText('Fresh beta')).toBeInTheDocument();
    await act(async () => { old.resolve(detail()); await old.promise; });
    expect(within(region()).queryByText('Fresh alpha')).not.toBeInTheDocument();
    expect(within(region()).getByText('Fresh beta')).toBeInTheDocument();
  });

  it('refresh supersedes an unfinished detail read and cannot be overwritten by its late result', async () => {
    const old = deferred<CloudVmDetailsV1>();
    vi.mocked(api.cloudConnections.vm).mockReturnValueOnce(old.promise).mockResolvedValueOnce(detail({ state: 'stopped' }));
    const { user } = await openInventory(); await user.click(detailsButton());
    await user.click(within(region()).getByRole('button', { name: 'Refresh details' }));
    expect(await within(region()).findByText('stopped')).toBeInTheDocument();
    await act(async () => { old.resolve(detail({ state: 'running' })); await old.promise; });
    expect(within(region()).getByText('stopped')).toBeInTheDocument();
    expect(within(region()).queryByText('running')).not.toBeInTheDocument();
  });

  it('an older VM read failure cannot replace the newly selected VM with an error', async () => {
    const old = deferred<CloudVmDetailsV1>();
    vi.mocked(api.cloudConnections.vm).mockReturnValueOnce(old.promise).mockResolvedValueOnce(detail({ id: beta.id, name: 'Fresh beta' }));
    const { user } = await openInventory(); await user.click(detailsButton()); await user.click(detailsButton(beta.name));
    await within(region()).findByText('Fresh beta');
    await act(async () => { old.reject(new Error('Earlier VM read failed')); await old.promise.catch(() => undefined); });
    expect(within(region()).getByText('Fresh beta')).toBeInTheDocument();
    expect(within(region()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['close', 'disconnect', 'inventory refresh'] as const)('%s invalidates an in-flight detail response', async action => {
    const old = deferred<CloudVmDetailsV1>(); vi.mocked(api.cloudConnections.vm).mockReturnValueOnce(old.promise);
    const { user } = await openInventory(); await user.click(detailsButton());
    if (action === 'close') await user.click(within(region()).getByRole('button', { name: 'Close details' }));
    if (action === 'disconnect') await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    if (action === 'inventory refresh') await user.click(screen.getByRole('button', { name: 'Inventory' }));
    expect(screen.queryByRole('region', { name: 'Virtual machine details' })).not.toBeInTheDocument();
    await act(async () => { old.resolve(detail()); await old.promise; });
    expect(screen.queryByRole('region', { name: 'Virtual machine details' })).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh alpha')).not.toBeInTheDocument();
  });

  it('unmount invalidates the pending result even when a fresh panel mounts before it completes', async () => {
    const old = deferred<CloudVmDetailsV1>(); vi.mocked(api.cloudConnections.vm).mockReturnValueOnce(old.promise);
    const { user, view } = await openInventory(); await user.click(detailsButton()); view.unmount();
    mount(); await screen.findByText('Team AWS');
    await act(async () => { old.resolve(detail()); await old.promise; });
    expect(screen.queryByRole('region', { name: 'Virtual machine details' })).not.toBeInTheDocument();
  });

  it('connection generation reload discards previous details and rejects old-generation facts', async () => {
    const { user } = await openInventory(); await user.click(detailsButton()); await within(region()).findByText('Fresh alpha');
    vi.mocked(api.cloudConnections.list).mockResolvedValue([{ ...connected, generation: 2 }]);
    await user.click(screen.getByRole('button', { name: 'Inventory' }));
    expect(screen.queryByRole('region', { name: 'Virtual machine details' })).not.toBeInTheDocument();
    await waitFor(() => expect(detailsButton()).toBeEnabled());
    await user.click(detailsButton());
    expect(await within(region()).findByRole('alert')).toHaveTextContent('The connection or VM changed');
    expect(within(region()).queryByText('Fresh alpha')).not.toBeInTheDocument();
  });
});


describe('AWS operator power commands', () => {
  const connected = { ...row, status: 'connected' as const, generation: 4, capabilities: { ...row.capabilities, power: true } };
  const resourceId = 'arn:aws:ec2:eu-west-2:123456789012:instance/i-0123456789abcdef0';
  async function open(canOperate = true, state = 'stopped') {
    vi.mocked(api.cloudConnections.list).mockResolvedValue([connected]);
    vi.mocked(api.cloudConnections.inventory).mockResolvedValue({ resources: [{ id: resourceId, name: 'Power target', location: 'eu-west-2', state, spot: true }], complete: true, errors: [], asOf: new Date().toISOString() });
    vi.mocked(api.cloudConnections.vm).mockResolvedValue({ id: resourceId, connectionId: row.id, generation: 4, provider: 'aws', name: 'Power target', state, location: 'eu-west-2', machineType: 'm6i.large', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'absent', asOf: new Date().toISOString(), management: { power: 'enabled', eligibility: 'not-assessed' } });
    vi.mocked(api.cloudConnections.pendingPower).mockResolvedValue({ version: 7, pending: null });
    render(<MantineProvider><CloudConnectionsPanel canManage={false} canOperate={canOperate} /></MantineProvider>);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Inventory' }));
    await user.click(await screen.findByRole('button', { name: /Details/ }));
    await screen.findByText(/Power controls: Enabled/);
    return user;
  }
  it('requires charge acknowledgment and sends the current durable intent version exactly once', async () => {
    const user = await open();
    const start = screen.getByRole('button', { name: 'Check and start VM' });
    expect(start).toBeDisabled();
    await user.click(screen.getByLabelText('I understand starting this VM incurs ongoing AWS compute charges'));
    vi.mocked(api.cloudConnections.power).mockImplementation(async (_id, input) => ({ ...input, connectionId: row.id, status: 'accepted', code: null, observedState: 'pending', at: new Date().toISOString(), powerVersion: 8 }));
    await user.click(start);
    await screen.findByText(/Power request: accepted/);
    expect(api.cloudConnections.power).toHaveBeenCalledTimes(1);
    expect(api.cloudConnections.power).toHaveBeenCalledWith(row.id, expect.objectContaining({ resourceId, action: 'start', expectedGeneration: 4, expectedPowerVersion: 7, acknowledgeComputeCharges: true, requestId: expect.stringMatching(/^[a-f0-9]{32}$/) }));
    expect(start).toBeDisabled();
  });
  it('retains an ambiguous command and offers observation without another mutation', async () => {
    const user = await open(true, 'running');
    vi.mocked(api.cloudConnections.power).mockRejectedValue(new Error('Connection lost'));
    await user.click(screen.getByRole('button', { name: 'Check and stop VM' }));
    await screen.findByText(/Power request: outcome-unknown/);
    expect(screen.getByRole('button', { name: 'Check and stop VM' })).toBeDisabled();
    expect(api.cloudConnections.power).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Refresh power outcome' })).toBeEnabled();
  });
  it('does not show operator commands to a viewer', async () => {
    await open(false);
    expect(screen.queryByRole('button', { name: 'Check and start VM' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check and stop VM' })).not.toBeInTheDocument();
    expect(api.cloudConnections.power).not.toHaveBeenCalled();
  });
});
