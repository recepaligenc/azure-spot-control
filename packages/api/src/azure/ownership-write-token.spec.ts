/**
 * AC1 (design §13.13, OP-28): the ownership-writing Azure methods REQUIRE a ledger token and refuse without one — before
 * they read or write anything. Pinned per method, with the gate both ON and OFF (the seam is not the GATE-D flag), with
 * a forged token, and in the other direction: a removal of a NON-ownership tag (the project tag) needs no token.
 */
import { AzureComputeService } from './azure-compute.service';
import { AzureDiskService } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { LedgerTokenRequiredError, assertLedgerToken, touchesOwnershipKey } from './ownership-write-token';
import { LedgerToken, ledgerToken } from '../org/ownership/ownership-ledger';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';
import { fakeLedgerRegistry } from '../org/ownership/__test-support__/ledger-fake-registry';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const SCOPE = { subscriptionId: 's1', resourceGroup: 'rg' };
const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'n' + 'a'.repeat(24) };

const original = process.env.ALLOW_LIVE_TAG_WRITES;
afterEach(() => { jest.restoreAllMocks(); if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

/** Values that are NOT a ledger token: absent, empty, a look-alike, and the usual hostile shapes. */
const NOT_TOKENS: Array<[string, unknown]> = [
  ['undefined', undefined],
  ['null', null],
  ['an empty object', {}],
  ['a look-alike with the right methods', { recordIntent: async () => ({}), opId: 'x', attempt: 'y' }],
  ['a string', 'ledger-token'],
  ['a number', 1],
  ['an object whose prototype claims to be a token', Object.create(LedgerToken.prototype, { opId: { value: 'x' } }) as unknown],
];

describe('assertLedgerToken / touchesOwnershipKey', () => {
  it.each(NOT_TOKENS)('refuses %s', (_n, v) => {
    expect(() => assertLedgerToken(v, 'op')).toThrow(LedgerTokenRequiredError);
  });
  it('accepts a token minted by the test helper and a real minted one', () => {
    expect(() => assertLedgerToken(testOnlyLedgerToken(), 'op')).not.toThrow(); // proves the helper mints a genuine ledger token
    const reg = fakeLedgerRegistry();
    expect(() => assertLedgerToken(ledgerToken(reg.repo, reg.session), 'op')).not.toThrow();
  });
  it('a token cannot be constructed outside the ledger', () => {
    expect(() => new LedgerToken(Symbol('forged'), null as never)).toThrow();
  });
  it.each([
    [['managedBy'], true], [['ManagedBy'], true], [['MANAGEDBY'], true], [['spotOrg'], true], [['spotorg'], true],
    [['project', 'spotOrg'], true], [['project'], false], [[], false], [['managedBy2'], false], [[' managedBy'], false],
  ])('touchesOwnershipKey(%j) → %s (any casing; a near-miss is not an ownership key)', (keys, expected) => {
    expect(touchesOwnershipKey(keys)).toBe(expected);
  });
});

describe.each([['gate ON', 'true'], ['gate OFF', undefined]])('the seam refuses before anything is read or written (%s)', (_label, gate) => {
  beforeEach(() => { if (gate === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = gate; });

  function computeSpies() {
    const svc = new AzureComputeService();
    const clientFor = jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get: jest.fn(async () => ({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE }, priority: 'Spot' })) } } as never);
    const getManagementToken = jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '' } as never);
    return { svc, clientFor, getManagementToken, fetchSpy };
  }

  it.each(NOT_TOKENS)('claimUnmanagedVm without a token (%s) → LedgerTokenRequiredError; no client, no bearer token, no write', async (_n, token) => {
    const { svc, clientFor, getManagementToken, fetchSpy } = computeSpies();
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token as never)).rejects.toBeInstanceOf(LedgerTokenRequiredError);
    expect(clientFor).not.toHaveBeenCalled();
    expect(getManagementToken).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([[['managedBy']], [['ManagedBy']], [['spotOrg']], [['SPOTORG', 'project']]])('removeTags(%j) without a token → LedgerTokenRequiredError; nothing read or written', async (keys) => {
    const { svc, clientFor, fetchSpy } = computeSpies();
    await expect(svc.removeTags(account, 'rg', 'box', keys)).rejects.toBeInstanceOf(LedgerTokenRequiredError);
    await expect(svc.removeTags(account, 'rg', 'box', keys, {} as never)).rejects.toBeInstanceOf(LedgerTokenRequiredError);
    expect(clientFor).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(NOT_TOKENS)('stampOrgOnVmDisks without a token (%s) → LedgerTokenRequiredError; the disks are not even listed', async (_n, token) => {
    const svc = new AzureDiskService();
    const clientFor = jest.spyOn(svc as never, 'clientFor');
    const listDisks = jest.spyOn(svc, 'listDisks');
    await expect(svc.stampOrgOnVmDisks(account, 'rg', 'box', 'n', SCOPE, token as never)).rejects.toBeInstanceOf(LedgerTokenRequiredError);
    expect(clientFor).not.toHaveBeenCalled();
    expect(listDisks).not.toHaveBeenCalled();
  });

  it.each(NOT_TOKENS)('stampOrgOnPublicIp without a token (%s) → LedgerTokenRequiredError; the NIC is not even described', async (_n, token) => {
    const svc = new AzureNetworkService();
    const clientFor = jest.spyOn(svc as never, 'clientFor');
    const describe_ = jest.spyOn(svc, 'describe');
    await expect(svc.stampOrgOnPublicIp(account, '/nic', 'n', SCOPE, token as never)).rejects.toBeInstanceOf(LedgerTokenRequiredError);
    expect(clientFor).not.toHaveBeenCalled();
    expect(describe_).not.toHaveBeenCalled();
  });
});

describe('a removal of a NON-ownership tag needs no token (the project tag stays on its own path)', () => {
  it('removeTags([project]) with no token deletes the key and never touches the ledger', async () => {
    process.env.ALLOW_LIVE_TAG_WRITES = 'true';
    const svc = new AzureComputeService();
    const get = jest.fn(async () => ({ tags: { [TAG.project]: 'alpha', keep: 'me' } }));
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '' } as never);
    await svc.removeTags(account, 'rg', 'box', [TAG.project]);
    const body = JSON.parse((fetchSpy.mock.calls[0][1] as { body: string }).body) as { operation: string; properties: { tags: Record<string, string> } };
    expect(body).toEqual({ operation: 'Delete', properties: { tags: { [TAG.project]: 'alpha' } } });
    expect(get).toHaveBeenCalledTimes(1); // no post-removal verification read: that is the ownership path's
  });
  it('even a valid token passed with non-ownership keys is not used (no verification read)', async () => {
    process.env.ALLOW_LIVE_TAG_WRITES = 'true';
    const svc = new AzureComputeService();
    const get = jest.fn(async () => ({ tags: { [TAG.project]: 'alpha' } }));
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '' } as never);
    await svc.removeTags(account, 'rg', 'box', [TAG.project], testOnlyLedgerToken());
    expect(get).toHaveBeenCalledTimes(1);
  });
});
