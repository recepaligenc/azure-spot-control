import { OwnershipRollbackObserver } from './ownership-rollback-observer';
import type { ClaimView } from './ownership-record';

const ID = '/subscriptions/sub/resourcegroups/rg/providers/microsoft.compute/virtualmachines/box';
const nonce = 'n' + 'a'.repeat(24);
function setup() {
  const mongo = { registryCollection: jest.fn(() => ({ findOne: jest.fn(async () => ({ _id: 'orgA' })) })) };
  const account = { _id: 'acct', orgId: 'orgA', subscriptionId: 'sub', scopeRg: 'rg', spOrgNonce: nonce };
  const accounts = { get: jest.fn(async () => account) };
  const credentials = { toAccountRef: jest.fn(async () => ({ subscriptionId: 'sub' })) };
  const compute = { getVmIdentityTags: jest.fn(async () => ({ azureId: ID, name: 'box', tags: { managedBy: 'spot-gatekeeper', spotOrg: nonce }, instanceId: 'instance' })) };
  const claim = { _id: ID, orgId: 'orgA', accountId: 'acct' } as ClaimView;
  const observer = new OwnershipRollbackObserver(mongo as never, accounts as never, credentials as never, compute as never);
  return { observer, mongo, account, accounts, credentials, compute, claim };
}
describe('offline rollback read-only credential and resource binding', () => {
  it('uses the server organization registry and its own account credential for a direct read', async () => {
    const h = setup();
    expect(await h.observer.read(h.claim)).toMatchObject({ orgId: 'orgA', accountId: 'acct', resourceId: ID, observed: 'ours', instanceId: 'instance', readAt: expect.any(Date) });
    expect(h.credentials.toAccountRef).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'orgA', origin: 'worker-iteration' }), h.account);
    expect(h.compute.getVmIdentityTags).toHaveBeenCalledWith({ subscriptionId: 'sub' }, 'rg', 'box');
  });
  it.each(['subscription', 'resource-group', 'nonce'] as const)('refuses bad %s before any credential/provider call', async why => {
    const h = setup();
    if (why === 'subscription') h.account.subscriptionId = 'foreign';
    if (why === 'resource-group') h.account.scopeRg = 'foreign';
    if (why === 'nonce') h.account.spOrgNonce = '';
    await expect(h.observer.read(h.claim)).rejects.toThrow('scope unavailable');
    expect(h.credentials.toAccountRef).not.toHaveBeenCalled(); expect(h.compute.getVmIdentityTags).not.toHaveBeenCalled();
  });
  it('missing organization is refused before an account or credential lookup', async () => {
    const h = setup(); h.mongo.registryCollection.mockReturnValue({ findOne: jest.fn(async () => null) } as never);
    await expect(h.observer.read(h.claim)).rejects.toThrow('organization unavailable'); expect(h.accounts.get).not.toHaveBeenCalled();
  });
  it('an unreadable VM propagates refusal; a successful absent read is explicitly different', async () => {
    const h = setup(); h.compute.getVmIdentityTags.mockRejectedValueOnce(new Error('provider denied'));
    await expect(h.observer.read(h.claim)).rejects.toThrow('provider denied');
    h.compute.getVmIdentityTags.mockResolvedValueOnce(null as never);
    expect(await h.observer.read(h.claim)).toMatchObject({ observed: 'absent' });
  });
  it('another resource returned by the provider cannot be accepted as fresh evidence', async () => {
    const h = setup(); h.compute.getVmIdentityTags.mockResolvedValueOnce({ azureId: ID + '-other' } as never);
    await expect(h.observer.read(h.claim)).rejects.toThrow('identity mismatch');
  });
});
