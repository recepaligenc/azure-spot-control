import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SCENARIOS, handle, resetMockState, setRole, setScenario, type Scenario } from '@idlezero/web-mock';
import {
  EXPRESS_MACHINE_BUNDLES, EXPRESS_PROVIDER_NAMESPACES, EXPRESS_SUBSCRIPTION_BUNDLES, expressRoleActions, providerResultLine,
  type CapabilityStatusV1, type ExpressConnectAttemptV1, type ExpressGrantPreviewV3, type MtAccountExpressStatusV1,
} from '@idlezero/contracts';

/**
 * GRANT-1 mock parity (W5 "the mock layer reproduces every new preview, result and account state"). The handlers are
 * exercised through the SAME dispatcher the running prototype uses, and every text the API owns is read from the API
 * SOURCE, so a change there fails here instead of leaving the mock describing a server that no longer exists.
 */
const API = resolve(__dirname, '../../api/src');
const source = (path: string) => readFileSync(resolve(API, path), 'utf8');
const literals = (text: string) => [...text.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"));
const roleSrc = source('org/mt-onboarding/express-role-definition.ts');
const API_SCOPE_REFUSED = literals(/class ExpressScopeRefused[\s\S]*?super\(([\s\S]*?)\);/.exec(roleSrc)![1]).join('');
const V1_CANNOT_CREATE = /EXPRESS_V1_CANNOT[\s\S]*?\bcreate: '((?:[^'\\]|\\.)*)'/.exec(roleSrc)![1];
// Both variants of the API's W4 reason (`expressV1Reason`): a resource-group connection and a whole-subscription one.
const W4_REASONS = [...source('org/capabilities/capability-status.ts').matchAll(/`(this connection's confirmed permissions do not include it \(\$\{cannot\}\)[^`]*)`/g)]
  .map((m) => m[1].replace('${cannot}', V1_CANNOT_CREATE));
const [W4_REASON, W4_REASON_WHOLE_SUB] = W4_REASONS;
const arrayOf = (name: string) => literals(new RegExp(`export const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\];`).exec(roleSrc)![1]);
const CURRENT = new Set([...expressRoleActions(EXPRESS_MACHINE_BUNDLES), ...expressRoleActions(EXPRESS_SUBSCRIPTION_BUNDLES)]);
const API_RETAINED = [...new Set([...arrayOf('EXPRESS_V1_MACHINE_ACTIONS'), ...arrayOf('EXPRESS_V1_COST_ACTIONS')])].filter((a) => !CURRENT.has(a)).sort();

const RG = '/subscriptions/cccccccc-1111-2222-3333-444444444444/resourceGroups/rg-dev';
type Express = { express?: MtAccountExpressStatusV1; id: string; name: string };
const accounts = () => handle('GET', '/mt/accounts', undefined).body as Express[];
function connect(name: string, scenario: Scenario = 'healthy'): ExpressConnectAttemptV1 {
  setScenario(scenario);
  const id = (handle('POST', '/mt/express/start', { name }).body as ExpressConnectAttemptV1).attemptId;
  expect(handle('POST', `/mt/express/${id}/discover`, {}).status).toBe(200);
  const reviewed = handle('POST', `/mt/express/${id}/scope`, { scope: RG }).body as ExpressConnectAttemptV1;
  const granted = handle('POST', `/mt/express/${id}/grant`, { previewDigest: reviewed.preview!.digest });
  expect(granted.status).toBe(200);
  return granted.body as ExpressConnectAttemptV1;
}

beforeEach(() => { resetMockState(); setRole('admin'); setScenario('healthy'); });
afterEach(() => { setScenario('healthy'); resetMockState(); });

describe('GRANT-1 mock — the manifest-v2 review and the SCOPE=RG refusal', () => {
  it('reviews a resource group with the current manifest, bound by a 64-hex digest', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Review' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const preview = (handle('POST', `/mt/express/${id}/scope`, { scope: RG }).body as ExpressConnectAttemptV1).preview as ExpressGrantPreviewV3;
    expect(preview).toMatchObject({ v: 3, manifestVersion: 2, scope: RG, costScope: '/subscriptions/cccccccc-1111-2222-3333-444444444444',
      machineBundles: [...EXPRESS_MACHINE_BUNDLES], subscriptionBundles: [...EXPRESS_SUBSCRIPTION_BUNDLES], providers: [...EXPRESS_PROVIDER_NAMESPACES],
      machineActions: expressRoleActions(EXPRESS_MACHINE_BUNDLES), costActions: expressRoleActions(EXPRESS_SUBSCRIPTION_BUNDLES), retainedBeyondCurrent: [] });
    expect(preview.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.machineRole.name).toMatch(/^Spot Gatekeeper v2 \(rg-dev\) [0-9a-f]{8}$/);
  });

  it('refuses a whole-subscription machine scope with the API’s own words (400)', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Whole' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const refused = handle('POST', `/mt/express/${id}/scope`, { scope: '/subscriptions/cccccccc-1111-2222-3333-444444444444' });
    expect(refused.status).toBe(400);
    expect((refused.body as { message: string }).message).toBe(API_SCOPE_REFUSED);
    expect((handle('GET', `/mt/express/${id}`, undefined).body as ExpressConnectAttemptV1).preview ?? null).toBeNull();
  });

  it('a review saved before GRANT-1 (v2) cannot be granted: the digest is recomputed (400)', () => {
    const attempt = handle('GET', '/mt/express/ea-partial-demo', undefined).body as ExpressConnectAttemptV1;
    expect(attempt.preview!.v).toBe(2);
    const refused = handle('POST', '/mt/express/ea-partial-demo/grant', { previewDigest: attempt.preview!.digest });
    expect(refused).toMatchObject({ status: 400, body: { message: 'the permission manifest changed; review a new preview' } });
  });

  it('re-authorizing an account connected before GRANT-1 states what its older role still grants (as the API computes it)', () => {
    setScenario('express-upgrade');
    const id = (handle('POST', '/mt/express/start', { accountId: 'express-v1' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, { subscriptionId: 'dddddddd-1111-2222-3333-444444444444' });
    const preview = (handle('POST', `/mt/express/${id}/scope`, { scope: '/subscriptions/dddddddd-1111-2222-3333-444444444444/resourceGroups/rg-legacy' }).body as ExpressConnectAttemptV1).preview as ExpressGrantPreviewV3;
    expect(API_RETAINED.length).toBeGreaterThan(0);
    expect(preview.retainedBeyondCurrent).toEqual(API_RETAINED);
  });
});

describe('GRANT-1 mock — provider registration results, by scenario', () => {
  it('healthy: Compute already registered, Network registering; the account needs nothing more', () => {
    const done = connect('Registered providers');
    expect(done.evidence!.manifest).toEqual({ version: 2, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(done.evidence!.providers!.map(providerResultLine)).toEqual(['Microsoft.Compute is registered.', 'Microsoft.Network is registering; Azure finishes this by itself.']);
    expect(done.operation!.providerJournal!.map((e) => `${e.namespace}:${e.dispatch}:${e.outcome}`))
      .toEqual(['Microsoft.Compute:none:registered', 'Microsoft.Network:none:not-registered', 'Microsoft.Network:sent:registering']);
    // as the API marks it (review R7A-B3): the fenced step just before the register request is `before-dispatch`
    expect(done.operation!.providerJournal!.map((e) => e.stage ?? '-')).toEqual(['-', 'before-dispatch', '-']);
    expect(providerResultLine(done.operation!.providerJournal![1])).toBe('Microsoft.Network is not registered; a register request was about to be sent.');
    expect(done.operation!.journal.every((e) => !('kind' in e))).toBe(true); // provider steps never enter the role journal
    expect(accounts().find((a) => a.id === done.accountId)!.express).toMatchObject({ installedManifestVersion: 2, permissionsNeedUpdate: false, providerActionNeeded: false });
  });

  it('provider-refused: discovery warns (advisory only) and the 403 leaves the account "setup incomplete"', () => {
    setScenario('provider-refused');
    const id = (handle('POST', '/mt/express/start', { name: 'Refused' }).body as ExpressConnectAttemptV1).attemptId;
    const discovered = handle('POST', `/mt/express/${id}/discover`, {}).body as { grantPermissionStatus: string; providerRegistration: unknown[] };
    expect(discovered.grantPermissionStatus).toBe('ready');
    expect(discovered.providerRegistration).toContainEqual({ namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: 'no' });
    const done = connect('Refused again', 'provider-refused');
    expect(providerResultLine(done.evidence!.providers![1])).toMatch(/^Microsoft\.Network: registration was refused/);
    const status = accounts().find((a) => a.id === done.accountId)!.express!;
    expect(status).toMatchObject({ permissionsNeedUpdate: false, providerActionNeeded: true });
    expect(status.providers.find((p) => p.namespace === 'Microsoft.Network')!.unresolvedRefusal).toBe('refused-forbidden');
  });

  it('provider-unknown: the advisory is unknown and a lost answer is "sent; outcome unknown", never "not registered"', () => {
    setScenario('provider-unknown');
    const id = (handle('POST', '/mt/express/start', { name: 'Unknown' }).body as ExpressConnectAttemptV1).attemptId;
    const discovered = handle('POST', `/mt/express/${id}/discover`, {}).body as { grantPermissionStatus: string; providerRegistration: Array<{ mayRegister: string }> };
    expect(discovered.grantPermissionStatus).toBe('unknown');
    expect(discovered.providerRegistration.every((p) => p.mayRegister === 'unknown')).toBe(true);
    const done = connect('Unknown again', 'provider-unknown');
    const line = providerResultLine(done.evidence!.providers![1]);
    expect(line).toBe('Microsoft.Network: a register request may have been sent; the outcome is unknown.');
    expect(line).not.toMatch(/is not registered/);
  });
});

describe('GRANT-1 mock — the express-upgrade accounts, their capabilities and box refusals', () => {
  it('lists the three fixtures first, each with the API summary for its case; hidden in other scenarios', () => {
    expect(accounts().some((a) => a.id === 'express-v1')).toBe(false);
    setScenario('express-upgrade');
    const [v1, whole, setup] = accounts();
    expect(v1).toMatchObject({ id: 'express-v1', express: { installedManifestVersion: 1, permissionsNeedUpdate: true, updateRequiresNewConnection: false } });
    expect(whole).toMatchObject({ id: 'express-whole-sub', express: { permissionsNeedUpdate: true, updateRequiresNewConnection: true } });
    expect(setup).toMatchObject({ id: 'express-setup', express: { installedManifestVersion: 2, permissionsNeedUpdate: false, providerActionNeeded: true } });
  });

  it('an account on manifest v1 reports create as missing with the API’s "update the permissions" reason', () => {
    setScenario('express-upgrade');
    const caps = handle('GET', '/mt/accounts/express-v1/capabilities', undefined).body as CapabilityStatusV1[];
    const create = caps.find((c) => c.key === 'create')!;
    expect(create).toMatchObject({ grantState: 'missing', effective: false, reason: W4_REASON });
    expect(caps.find((c) => c.key === 'run-command')).toMatchObject({ grantState: 'not-applicable', reason: 'not part of the permissions an express connection grants' });
    const current = handle('GET', '/mt/accounts/express-setup/capabilities', undefined).body as CapabilityStatusV1[];
    expect(current.find((c) => c.key === 'create')).toMatchObject({ effective: true });
  });

  it('a WHOLE-SUBSCRIPTION v1 account is told to connect again, never to update in place (the API’s second variant)', () => {
    expect(W4_REASONS).toHaveLength(2);
    setScenario('express-upgrade');
    const caps = handle('GET', '/mt/accounts/express-whole-sub/capabilities', undefined).body as CapabilityStatusV1[];
    expect(caps.find((c) => c.key === 'create')).toMatchObject({ grantState: 'missing', reason: W4_REASON_WHOLE_SUB });
    expect(W4_REASON_WHOLE_SUB).toMatch(/connect again and choose a resource group/);
  });

  it('a whole-subscription account cannot be re-authorized into the current set (the API refusal)', () => {
    setScenario('express-upgrade');
    const id = (handle('POST', '/mt/express/start', { accountId: 'express-whole-sub' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, { subscriptionId: 'dddddddd-1111-2222-3333-444444444444' });
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: '/subscriptions/dddddddd-1111-2222-3333-444444444444' }))
      .toMatchObject({ status: 400, body: { message: API_SCOPE_REFUSED } });
  });

  it('re-authorizing the v1 account installs the current set and clears its mark', () => {
    setScenario('express-upgrade');
    const id = (handle('POST', '/mt/express/start', { accountId: 'express-v1' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, { subscriptionId: 'dddddddd-1111-2222-3333-444444444444' });
    const reviewed = handle('POST', `/mt/express/${id}/scope`, { scope: '/subscriptions/dddddddd-1111-2222-3333-444444444444/resourceGroups/rg-legacy' }).body as ExpressConnectAttemptV1;
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: reviewed.preview!.digest }).status).toBe(200);
    expect(accounts().find((a) => a.id === 'express-v1')!.express).toMatchObject({ installedManifestVersion: 2, permissionsNeedUpdate: false });
  });

  it('the express box searches its bound group only, and Bastion and quota are refused as the API refuses them', () => {
    expect(handle('GET', '/mt/vms/vm3/network', undefined).body).toMatchObject({ bastionHostsAvailable: ['hub-bastion'], bastionSearch: { kind: 'subscription' } });
    setScenario('express-upgrade');
    expect(handle('GET', '/mt/vms/vm3/network', undefined).body).toMatchObject({ bastionHostsAvailable: [], bastionSearch: { kind: 'resource-group', resourceGroup: 'rg-legacy' } });
    const bastion = handle('POST', '/mt/vms/vm3/network/bastion', {});
    expect(bastion.status).toBe(403);
    expect((bastion.body as { message: string }).message).toMatch(/^outside-connection-scope: Azure Bastion would be created .* "rg-legacy"/);
    const quota = handle('POST', '/mt/vms/vm3/quota-increase', { newLimit: 16 });
    expect(quota.status).toBe(403);
    expect((quota.body as { message: string }).message).toMatch(/^capability-unavailable: /);
    expect((handle('GET', '/mt/vms', undefined).body as Array<{ id: string; accountId: string }>).find((v) => v.id === 'vm3')!.accountId).toBe('express-v1');
  });
});

describe('GRANT-1 mock — failure-reason demo setups', () => {
  it('serves a superseded and a timed-out setup', () => {
    expect(handle('GET', '/mt/express/ea-superseded-demo', undefined).body).toMatchObject({ state: 'recovery-required', failureReason: 'superseded', resumable: false });
    expect(handle('GET', '/mt/express/ea-timed-out-demo', undefined).body).toMatchObject({ state: 'recovery-required', failureReason: 'timed-out', resumable: true });
    expect(handle('GET', '/mt/express/ea-taken-over-demo', undefined).body).toMatchObject({ state: 'recovery-required', failureReason: 'taken-over', resumable: true });
  });
});

describe('permissions rows — the mock copy equals the API table', () => {
  it('evaluates the API’s AZURE_LEAST_PRIV and finds the mock rows identical', () => {
    const body = /const AZURE_LEAST_PRIV: MtPermissionRow\[\] = \[([\s\S]*?)\n\];/.exec(source('org/mt-permissions/mt-permissions.module.ts'))![1];
    const apiRows = new Function(`return [${body}];`)() as unknown[];
    expect(apiRows.length).toBeGreaterThan(10);
    expect(handle('GET', '/mt/permissions', undefined).body).toEqual(apiRows);
  });
});

describe('round 5 (codex 5W2) — the mock keeps an existing connection on its bound scope, and demo grants land in the account store', () => {
  const DDDD = 'dddddddd-1111-2222-3333-444444444444';
  const BOUND_REFUSAL = 'The existing connection changed or this older attempt has no identity binding. Restart permission setup from the saved connection.';
  const reauth = (accountId: string) => {
    const id = (handle('POST', '/mt/express/start', { accountId }).body as ExpressConnectAttemptV1).attemptId;
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: DDDD }).status).toBe(200);
    return id;
  };

  it('5W2-B1: a whole-subscription account cannot be re-authorized into a resource group (409, the API refusal)', () => {
    setScenario('express-upgrade');
    const id = reauth('express-whole-sub');
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${DDDD}/resourceGroups/rg-dev` })).toMatchObject({ status: 409, body: { message: BOUND_REFUSAL } });
    expect(accounts().find((a) => a.id === 'express-whole-sub')).toMatchObject({ scopeRg: null, express: { installedManifestVersion: 1 } });
  });

  it('5W2-B1: a resource-group account cannot be moved to another resource group (409)', () => {
    setScenario('express-upgrade');
    const id = reauth('express-v1');
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${DDDD}/resourceGroups/rg-dev` })).toMatchObject({ status: 409, body: { message: BOUND_REFUSAL } });
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${DDDD}/resourceGroups/rg-legacy` }).status).toBe(200);
  });

  it('5W2-B1: the grant re-checks the binding — an account removed after the review is not re-created', () => {
    // The current-manifest account (express-setup) keeps the same review digest whether or not it exists, so the grant
    // reaches the binding check exactly as the API's does (for a v1 account the recomputed digest already differs: 400).
    setScenario('express-upgrade');
    const id = reauth('express-setup');
    const reviewed = handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${DDDD}/resourceGroups/rg-setup` }).body as ExpressConnectAttemptV1;
    expect(handle('DELETE', '/mt/accounts/express-setup', undefined).status).toBe(204);
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: reviewed.preview!.digest })).toMatchObject({ status: 409, body: { message: BOUND_REFUSAL } });
    expect(accounts().some((a) => a.id === 'express-setup')).toBe(false);
  });

  it('API mirror: a NEW connection for a target that already has an account is refused at grant (409 express-account-conflict)', () => {
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    const reviewed = handle('POST', '/mt/express/ea-review-demo/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).body as ExpressConnectAttemptV1;
    expect(handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: reviewed.preview!.digest }).status).toBe(200);
    // The administrator's page (same target, same name) may not create a second account — the NAME is checked first.
    handle('POST', '/mt/express/handoff/authorize', {});
    handle('POST', '/mt/express/handoff/discover', {});
    const guestReview = handle('POST', '/mt/express/handoff/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).body as ExpressConnectAttemptV1;
    expect(handle('POST', '/mt/express/handoff/grant', { previewDigest: guestReview.preview!.digest })).toMatchObject({ status: 409, body: { code: 'express-account-conflict', reason: 'name' } });
  });

  it('5W2-B2: a demo grant saves an account with its express summary, so the wizard can check it', () => {
    handle('POST', '/mt/express/ea-review-demo/discover', { subscriptionId: '11111111-2222-3333-4444-555555555555' });
    const reviewed = handle('POST', '/mt/express/ea-review-demo/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).body as ExpressConnectAttemptV1;
    const done = handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: reviewed.preview!.digest }).body as ExpressConnectAttemptV1;
    expect(done.state).toBe('granted');
    expect(done.accountId).not.toBe('');
    const saved = accounts().find((a) => a.id === done.accountId)!;
    expect(saved).toMatchObject({ name: 'Development (mock)', express: { installedManifestVersion: 2, permissionsNeedUpdate: false } });
    expect(handle('POST', `/mt/accounts/${done.accountId}/recheck`, {}).status).toBe(200);
  });

  it('API mirror: finishing a NEW connection whose target is already saved marks it superseded in place (state unchanged)', () => {
    // Save a connection for 1111…/rg-dev through the review demo, then finish the older half-done setup for that target.
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    const reviewed = handle('POST', '/mt/express/ea-review-demo/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).body as ExpressConnectAttemptV1;
    handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: reviewed.preview!.digest });
    const finished = handle('POST', '/mt/express/ea-partial-demo/resume-setup', {});
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ attemptId: 'ea-partial-demo', state: 'partial', failureReason: 'superseded', resumable: false, retryable: false });
    expect(handle('GET', '/mt/express/ea-partial-demo', undefined).body).toMatchObject({ failureReason: 'superseded', resumable: false });
  });

  it('API mirror: the named demo reaches it directly under express-upgrade; a target with nothing saved still resumes', () => {
    setScenario('express-upgrade');
    expect(handle('POST', '/mt/express/ea-already-connected-demo/resume-setup', {}).body).toMatchObject({ failureReason: 'superseded', resumable: false, retryable: false });
    setScenario('healthy');
    expect(handle('POST', '/mt/express/ea-partial-demo/resume-setup', {}).body).toMatchObject({ state: 'granting', resumeOf: 'ea-partial-demo' });
  });
});

describe('round 7W (codex) — the create preflight, discovery snapshots and admin-required, as the API answers them', () => {
  const SUB_C = 'cccccccc-1111-2222-3333-444444444444';
  const RG_DEV = `/subscriptions/${SUB_C}/resourceGroups/rg-dev`;
  const RG_TEST = `/subscriptions/${SUB_C}/resourceGroups/rg-test`;
  const NAME_MSG = 'An account with this name already exists. Open that account in Manage, or choose a different connection name before starting again.';
  const SCOPE_MSG = 'An Express account already exists for this Azure scope. Open that account in Manage to verify or reconnect it.';
  const started = (name: string) => {
    const r = handle('POST', '/mt/express/start', { name });
    expect(r.status).toBe(201);
    return (r.body as ExpressConnectAttemptV1).attemptId;
  };
  const review = (id: string, scope: string) => {
    expect(handle('POST', `/mt/express/${id}/discover`, {}).status).toBe(200);
    return (handle('POST', `/mt/express/${id}/scope`, { scope }).body as ExpressConnectAttemptV1).preview!.digest;
  };

  it('R7W-B1: a name already used by ANY account (here the WIF account acme-prod) is refused at start, structured as the API', () => {
    expect(handle('POST', '/mt/express/start', { name: 'acme-prod' })).toMatchObject({ status: 409,
      body: { code: 'express-account-conflict', reason: 'name', accountId: 'ac1', message: NAME_MSG } });
  });

  it('R7W-B1: the name comparison is exact and binary, like the unique index ("Acme-Prod" is another name)', () => {
    expect(handle('POST', '/mt/express/start', { name: 'Acme-Prod' }).status).toBe(201);
  });

  it('R7W-B1: at grant the NAME is checked before the scope, against accounts saved since the start', () => {
    const first = started('Twin'), second = started('Twin'), third = started('Other name');
    const d1 = review(first, RG_DEV), d2 = review(second, RG_DEV), d3 = review(third, RG_DEV);
    expect(handle('POST', `/mt/express/${first}/grant`, { previewDigest: d1 }).status).toBe(200);
    const saved = (handle('GET', `/mt/express/${first}`, undefined).body as ExpressConnectAttemptV1).accountId;
    // same name AND same scope → the name wins the precedence
    expect(handle('POST', `/mt/express/${second}/grant`, { previewDigest: d2 })).toMatchObject({ status: 409, body: { reason: 'name', accountId: saved, message: NAME_MSG } });
    // another name, same scope → the scope
    expect(handle('POST', `/mt/express/${third}/grant`, { previewDigest: d3 })).toMatchObject({ status: 409, body: { reason: 'scope', accountId: saved, message: SCOPE_MSG } });
    // another name, another scope → free
    const fourth = started('Fourth');
    expect(handle('POST', `/mt/express/${fourth}/grant`, { previewDigest: review(fourth, RG_TEST) }).status).toBe(200);
  });

  it('R7W-B2: owner route — a scope needs a discovery snapshot, and re-discovery voids the earlier review', () => {
    const id = started('Snapshot owner');
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: RG_DEV }).status).toBe(400);
    const digest = review(id, RG_DEV);
    handle('POST', `/mt/express/${id}/discover`, {});
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest })).toMatchObject({ status: 400, body: { message: 'review the current grant preview before granting' } });
  });

  it('R7W-B2: remediation route — the same two rules', () => {
    expect(handle('POST', '/mt/express/ea-review-demo/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).status).toBe(400);
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    const digest = (handle('POST', '/mt/express/ea-review-demo/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).body as ExpressConnectAttemptV1).preview!.digest;
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    expect(handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: digest })).toMatchObject({ status: 400, body: { message: 'review the current grant preview before granting' } });
  });

  it('R7W-B2: administrator page — no scope without discovery, and a review from before re-discovery is not grantable', () => {
    const scope = '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev';
    expect(handle('POST', '/mt/express/handoff/authorize', {}).status).toBe(201);
    expect(handle('POST', '/mt/express/handoff/scope', { scope }).status).toBe(400);
    expect(handle('POST', '/mt/express/handoff/discover', {}).status).toBe(201);
    const digest = (handle('POST', '/mt/express/handoff/scope', { scope }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', '/mt/express/handoff/discover', {}).status).toBe(201);
    expect((handle('GET', '/mt/express/handoff/session', undefined).body as ExpressConnectAttemptV1).preview ?? null).toBeNull();
    expect(handle('POST', '/mt/express/handoff/grant', { previewDigest: digest })).toMatchObject({ status: 400, body: { message: 'review the current grant preview before granting' } });
    expect((handle('GET', '/mt/express/handoff/session', undefined).body as ExpressConnectAttemptV1).state).toBe('granting');
  });

  it('R7W-B3: a named scenario reaches admin-required on both surfaces, and a grant sent anyway stops at the role definition', () => {
    expect(SCENARIOS).toContain('admin-required');
    setScenario('admin-required');
    // owner surface
    const id = started('Needs an administrator');
    expect(handle('POST', `/mt/express/${id}/discover`, {}).body).toMatchObject({ grantPermissionStatus: 'admin-required', signerCanAssignRoles: false });
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: RG_DEV }).body as ExpressConnectAttemptV1).preview!.digest;
    const before = accounts().length;
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest })).toMatchObject({ status: 200,
      body: { state: 'partial', failureReason: 'role-definition-rejected', accountId: '', operation: { status: 'partial', journal: [{ stage: 'planned', ownership: 'unknown' }] } } });
    expect(accounts().length).toBe(before); // nothing was written, nothing saved
    // administrator page
    handle('POST', '/mt/express/handoff/authorize', {});
    expect(handle('POST', '/mt/express/handoff/discover', {}).body).toMatchObject({ grantPermissionStatus: 'admin-required', signerCanAssignRoles: false });
    const guestDigest = (handle('POST', '/mt/express/handoff/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev' }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', '/mt/express/handoff/grant', { previewDigest: guestDigest })).toMatchObject({ status: 201, body: { state: 'partial', failureReason: 'role-definition-rejected' } });
    // the only scenario that reaches it
    expect(SCENARIOS.filter((sc) => { setScenario(sc); const a = started(`probe ${sc}`); return (handle('POST', `/mt/express/${a}/discover`, {}).body as { grantPermissionStatus?: string }).grantPermissionStatus === 'admin-required'; }))
      .toEqual(['admin-required']);
  });
});

describe('round 8W (codex) — a re-authorization keeps its subscription; every resumable setup can be finished', () => {
  const DDDD = 'dddddddd-1111-2222-3333-444444444444';
  const CCCC = 'cccccccc-1111-2222-3333-444444444444';
  const KEEP = 'Reauthorization must keep the saved subscription and machine scope';

  it('R8W-B1: discovery for a bound account refuses another subscription BEFORE replacing the snapshot (400, the API words)', () => {
    setScenario('express-upgrade');
    const id = (handle('POST', '/mt/express/start', { accountId: 'express-v1' }).body as ExpressConnectAttemptV1).attemptId;
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: DDDD }).status).toBe(200);
    const reviewed = handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${DDDD}/resourceGroups/rg-legacy` }).body as ExpressConnectAttemptV1;
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: CCCC })).toMatchObject({ status: 400, body: { message: KEEP } });
    // the earlier snapshot and review are untouched by the refused discovery
    expect((handle('GET', `/mt/express/${id}`, undefined).body as ExpressConnectAttemptV1).preview!.digest).toBe(reviewed.preview!.digest);
    // with no subscription named, the saved one is used
    expect(handle('POST', `/mt/express/${id}/discover`, {}).body).toMatchObject({ subscriptionId: DDDD });
  });

  it('R8W-B1: a bound account whose saved connection is gone is refused before discovery (409)', () => {
    setScenario('express-upgrade');
    const id = (handle('POST', '/mt/express/start', { accountId: 'express-setup' }).body as ExpressConnectAttemptV1).attemptId;
    expect(handle('DELETE', '/mt/accounts/express-setup', undefined).status).toBe(204);
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: DDDD })).toMatchObject({ status: 409 });
  });

  it('R8W-B1 sweep: a scope is accepted only from the groups the CURRENT snapshot listed', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Snapshot groups' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${CCCC}/resourceGroups/rg-legacy` }).status).toBe(400);
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${CCCC}/resourceGroups/rg-dev` }).status).toBe(200);
  });

  it('R8W-B2: an owner-made setup that stopped partial is finished through the same resume handling (not 404)', () => {
    setScenario('admin-required');
    const id = (handle('POST', '/mt/express/start', { name: 'Owner made' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${CCCC}/resourceGroups/rg-dev` }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest }).body).toMatchObject({ state: 'partial', resumable: true });
    const resumed = handle('POST', `/mt/express/${id}/resume-setup`, {});
    expect(resumed.status).toBe(200);
    // the linked setup keeps the original target and name
    expect(resumed.body).toMatchObject({ state: 'granting', resumeOf: id, suggestedScope: `/subscriptions/${CCCC}/resourceGroups/rg-dev`, pendingAccount: { name: 'Owner made' } });
    expect(handle('GET', `/mt/express/${id}`, undefined).body).toMatchObject({ state: 'abandoned', resumable: false, resumedBy: (resumed.body as ExpressConnectAttemptV1).attemptId });
    // the reservation is single-use
    expect(handle('POST', `/mt/express/${id}/resume-setup`, {}).status).toBe(400);
  });

  it('R8W-B2: a re-authorization that stopped resumes BOUND to its account', () => {
    setScenario('express-upgrade');
    const id = (handle('POST', '/mt/express/start', { accountId: 'express-v1' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, { subscriptionId: DDDD });
    handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${DDDD}/resourceGroups/rg-legacy` });
    // Leave it as a refused grant would (the shared resume reads only the stored attempt; the dispatcher returns it by
    // reference, as for every mock record).
    Object.assign(handle('GET', `/mt/express/${id}`, undefined).body as ExpressConnectAttemptV1,
      { state: 'partial', resumable: true, retryable: false, failureReason: 'role-definition-rejected', operation: { status: 'partial', journal: [] } });
    expect(handle('POST', `/mt/express/${id}/resume-setup`, {})).toMatchObject({ status: 200,
      body: { state: 'granting', accountId: 'express-v1', pendingAccount: null, resumeOf: id, suggestedScope: `/subscriptions/${DDDD}/resourceGroups/rg-legacy` } });
  });

  it('R8W-B2 sweep: in every named scenario, every setup the dispatcher reports resumable resumes without 404', () => {
    const misses: string[] = [];
    for (const sc of SCENARIOS) {
      resetMockState(); setRole('admin'); setScenario(sc);
      if (sc === 'admin-required') {
        const id = (handle('POST', '/mt/express/start', { name: 'Sweep owner' }).body as ExpressConnectAttemptV1).attemptId;
        handle('POST', `/mt/express/${id}/discover`, {});
        const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${CCCC}/resourceGroups/rg-dev` }).body as ExpressConnectAttemptV1).preview!.digest;
        handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest });
      }
      const listed = handle('GET', '/mt/express', undefined).body as ExpressConnectAttemptV1[];
      const resumable = listed.filter((a) => a.resumable);
      expect(resumable.length).toBeGreaterThan(0);
      if (sc === 'admin-required') expect(resumable.some((a) => a.pendingAccount?.name === 'Sweep owner')).toBe(true);
      for (const a of resumable) {
        const r = handle('POST', `/mt/express/${a.attemptId}/resume-setup`, {});
        if (r.status === 404 || r.status >= 500) misses.push(`${sc}:${a.attemptId}:${r.status}`);
        else expect(r.status).toBe(200);
      }
    }
    expect(misses).toEqual([]);
  });

  it('R8W-B2 sweep: the attempt list shows every setup the dispatcher answers for (owner, demos, administrator page)', () => {
    const ids = (handle('GET', '/mt/express', undefined).body as ExpressConnectAttemptV1[]).map((a) => a.attemptId);
    for (const id of ['ea-handoff-demo', 'ea-partial-demo', 'ea-review-demo', 'ea-guest-demo']) expect(ids).toContain(id);
  });
});

describe('round 9W (codex) — discovery validates the subscription first; cancellation and resumability follow the API', () => {
  const CCCC = 'cccccccc-1111-2222-3333-444444444444';
  const UNKNOWN = '99999999-9999-9999-9999-999999999999';
  const REMEDIATION_RG = '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev';
  // The API's adapter throws a plain Error ("choose a subscription from the discovered list"); the global filter turns
  // any non-HTTP error into a generic 500 — the text never reaches the client.
  const INTERNAL = { status: 500, body: { message: 'Internal server error' } };

  it('R9W-B1/B4: owner route — an unknown subscription is refused BEFORE the snapshot changes (500, as the API)', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Unknown subscription' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${CCCC}/resourceGroups/rg-dev` }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: UNKNOWN })).toMatchObject(INTERNAL);
    expect((handle('GET', `/mt/express/${id}`, undefined).body as ExpressConnectAttemptV1).preview!.digest).toBe(digest);
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest }).status).toBe(200);
  });

  it('R9W-B1: remediation and administrator routes — the same refusal, and the review survives it', () => {
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    const digest = (handle('POST', '/mt/express/ea-review-demo/scope', { scope: REMEDIATION_RG }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', '/mt/express/ea-review-demo/discover', { subscriptionId: UNKNOWN })).toMatchObject(INTERNAL);
    expect((handle('GET', '/mt/express/ea-review-demo', undefined).body as ExpressConnectAttemptV1).preview!.digest).toBe(digest);
    handle('POST', '/mt/express/handoff/authorize', {});
    handle('POST', '/mt/express/handoff/discover', {});
    const guestDigest = (handle('POST', '/mt/express/handoff/scope', { scope: REMEDIATION_RG }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', '/mt/express/handoff/discover', { subscriptionId: UNKNOWN })).toMatchObject(INTERNAL);
    expect((handle('GET', '/mt/express/handoff/session', undefined).body as ExpressConnectAttemptV1).preview!.digest).toBe(guestDigest);
  });

  it('R9W-B1: a subscription id that is not an id is a 400 from the request check, on every route', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Malformed id' }).body as ExpressConnectAttemptV1).attemptId;
    for (const path of [`/mt/express/${id}/discover`, '/mt/express/ea-review-demo/discover']) {
      const r = handle('POST', path, { subscriptionId: 'not-a-subscription' });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toMatch(/subscriptionId must match/);
    }
  });

  it('R9W-B2: stopping a setup with recorded progress keeps it recovery-required and finishable', () => {
    expect(handle('POST', '/mt/express/ea-partial-demo/abandon', { reason: 'user-abandoned' }).body).toMatchObject({ state: 'recovery-required', resumable: true, retryable: false });
    expect(handle('GET', '/mt/express/ea-partial-demo', undefined).body).toMatchObject({ state: 'recovery-required', resumable: true });
    expect(handle('POST', '/mt/express/ea-partial-demo/resume-setup', {})).toMatchObject({ status: 200, body: { resumeOf: 'ea-partial-demo' } });
  });

  it('R9W-B2: stopping a setup with nothing recorded abandons it, and an abandoned setup is not resumable', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Nothing recorded' }).body as ExpressConnectAttemptV1).attemptId;
    expect(handle('POST', `/mt/express/${id}/abandon`, { reason: 'user-abandoned' }).body).toMatchObject({ state: 'abandoned', resumable: false, retryable: false });
    expect(handle('POST', `/mt/express/${id}/resume-setup`, {})).toMatchObject({ status: 400, body: { message: 'this setup cannot be finished here; start a new connection' } });
    // the same on a demo setup
    expect(handle('POST', '/mt/express/ea-review-demo/abandon', { reason: 'user-abandoned' }).body).toMatchObject({ state: 'abandoned', resumable: false });
  });

  it('R9W-B2: a stopped grant keeps the setup retryable only while it still holds its authorization', () => {
    setScenario('admin-required');
    const id = (handle('POST', '/mt/express/start', { name: 'Retry window' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: `/subscriptions/${CCCC}/resourceGroups/rg-dev` }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest }).body).toMatchObject({ state: 'partial', retryable: true, resumable: true });
    // stopping it clears the held authorization (the API cancel clears azureToken): no longer retryable, still finishable
    expect(handle('POST', `/mt/express/${id}/abandon`, { reason: 'user-abandoned' }).body).toMatchObject({ state: 'recovery-required', retryable: false, resumable: true });
  });

  it('R9W-B3: a live resume reservation hides Finish setup; a lapsed one shows it again', () => {
    expect(handle('GET', '/mt/express/ea-resume-pending-demo', undefined).body).toMatchObject({ state: 'partial', resumable: false, resumedBy: null });
    expect(handle('POST', '/mt/express/ea-resume-pending-demo/resume-setup', {})).toMatchObject({ status: 400, body: { message: 'this setup cannot be finished here; start a new connection' } });
    expect(handle('GET', '/mt/express/ea-resume-lapsed-demo', undefined).body).toMatchObject({ state: 'partial', resumable: true, resumedBy: null });
    expect(handle('POST', '/mt/express/ea-resume-lapsed-demo/resume-setup', {})).toMatchObject({ status: 200, body: { resumeOf: 'ea-resume-lapsed-demo' } });
  });

  it('R9W-B2 sweep: every listed setup reports resumable exactly as the API predicate decides from its visible facts', () => {
    for (const sc of SCENARIOS) {
      resetMockState(); setRole('admin'); setScenario(sc);
      for (const a of handle('GET', '/mt/express', undefined).body as ExpressConnectAttemptV1[]) {
        if (a.attemptId === 'ea-resume-pending-demo') continue; // its reservation is not part of the view
        const expected = (a.state === 'partial' || a.state === 'recovery-required') && !a.resumedBy && a.failureReason !== 'superseded'
          && a.operation?.status !== 'running' && !!a.scope && !!a.consentedTenantId;
        expect([sc, a.attemptId, a.resumable]).toEqual([sc, a.attemptId, expected]);
      }
    }
  });
});

describe('round 10W (codex) — the grant claim and the request checks, as the API applies them', () => {
  const CCCC = 'cccccccc-1111-2222-3333-444444444444';
  const RG = `/subscriptions/${CCCC}/resourceGroups/rg-dev`;
  const REMEDIATION_RG = '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-dev';
  const NOT_READY = { status: 400, body: { message: 'grant is already running, cancelled, expired or not ready' } };
  const badRequest = (...message: string[]) => ({ status: 400, body: { statusCode: 400, error: 'Bad Request', message } });
  const stoppedOwnerGrant = () => {
    setScenario('admin-required');
    const id = (handle('POST', '/mt/express/start', { name: 'Claim check' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: RG }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest }).body).toMatchObject({ state: 'partial', retryable: true });
    return { id, digest };
  };

  it('R10W-B1: a cancelled setup cannot be granted again — with or without switching scenario (400, the claim refusal)', () => {
    const { id, digest } = stoppedOwnerGrant();
    expect(handle('POST', `/mt/express/${id}/abandon`, { reason: 'user-abandoned' }).body).toMatchObject({ state: 'recovery-required', retryable: false });
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest })).toMatchObject(NOT_READY);
    setScenario('healthy');
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest })).toMatchObject(NOT_READY);
    expect((handle('GET', `/mt/express/${id}`, undefined).body as ExpressConnectAttemptV1).state).toBe('recovery-required');
  });

  it('R10W-B1: the same on the demo route; and a setup whose authorization is held may retry', () => {
    setScenario('admin-required');
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    const digest = (handle('POST', '/mt/express/ea-review-demo/scope', { scope: REMEDIATION_RG }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: digest }).body).toMatchObject({ state: 'partial', retryable: true });
    // still held → the retry is claimed (and refused again by Azure in this scenario)
    expect(handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: digest })).toMatchObject({ status: 200, body: { state: 'partial' } });
    handle('POST', '/mt/express/ea-review-demo/abandon', { reason: 'user-abandoned' });
    expect(handle('POST', '/mt/express/ea-review-demo/grant', { previewDigest: digest })).toMatchObject(NOT_READY);
  });

  it('R10W-B1: an expired window and a stopped setup without authorization are not claimable either', () => {
    // ea-partial-demo: its window lapsed (failureReason expired) and it holds no authorization
    const partial = handle('GET', '/mt/express/ea-partial-demo', undefined).body as ExpressConnectAttemptV1;
    expect(partial.retryable).toBe(false);
    // its saved review is a pre-GRANT-1 one; a current review cannot be made without a new sign-in, so the claim is
    // reached only through the digest the API would recompute — refused before the claim as "manifest changed".
    expect(handle('POST', '/mt/express/ea-partial-demo/grant', { previewDigest: partial.preview!.digest }).status).toBe(400);
  });

  it('R10W-B1 sweep: for every stopped setup, retryable and the grant answer agree, in every scenario', () => {
    for (const sc of SCENARIOS) {
      resetMockState(); setRole('admin'); setScenario(sc);
      if (sc === 'admin-required') stoppedOwnerGrant();
      for (const a of handle('GET', '/mt/express', undefined).body as ExpressConnectAttemptV1[]) {
        if (!['partial', 'recovery-required'].includes(a.state) || !a.preview) continue;
        const path = a.attemptId === 'ea-guest-demo' ? '/mt/express/handoff/grant' : `/mt/express/${a.attemptId}/grant`;
        const r = handle('POST', path, { previewDigest: a.preview.digest });
        if (a.retryable) expect([sc, a.attemptId, r.status]).not.toEqual([sc, a.attemptId, 400]);
        else expect([sc, a.attemptId, r.status === 200]).toEqual([sc, a.attemptId, false]);
      }
    }
  });

  it('R10W-B2: an EMPTY subscription id is checked like any other value — 400 on all three discover routes, review intact', () => {
    const id = (handle('POST', '/mt/express/start', { name: 'Empty id' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: RG }).body as ExpressConnectAttemptV1).preview!.digest;
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: '' })).toMatchObject(badRequest('subscriptionId must match /^[0-9a-f-]{36}$/i regular expression'));
    expect((handle('GET', `/mt/express/${id}`, undefined).body as ExpressConnectAttemptV1).preview!.digest).toBe(digest);
    handle('POST', '/mt/express/ea-review-demo/discover', {});
    handle('POST', '/mt/express/ea-review-demo/scope', { scope: REMEDIATION_RG });
    expect(handle('POST', '/mt/express/ea-review-demo/discover', { subscriptionId: '' }).status).toBe(400);
    expect((handle('GET', '/mt/express/ea-review-demo', undefined).body as ExpressConnectAttemptV1).preview).toBeTruthy();
    handle('POST', '/mt/express/handoff/authorize', {});
    handle('POST', '/mt/express/handoff/discover', {});
    handle('POST', '/mt/express/handoff/scope', { scope: REMEDIATION_RG });
    expect(handle('POST', '/mt/express/handoff/discover', { subscriptionId: '' }).status).toBe(400);
    expect((handle('GET', '/mt/express/handoff/session', undefined).body as ExpressConnectAttemptV1).preview).toBeTruthy();
    // only null and undefined skip the check
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: null }).status).toBe(200);
    expect(handle('POST', `/mt/express/${id}/discover`, { subscriptionId: 12 })).toMatchObject(badRequest(
      'subscriptionId must match /^[0-9a-f-]{36}$/i regular expression', 'subscriptionId must be a string'));
  });

  it('R10W-B2 sweep: the other request checks on these routes (start, scope, grant, abandon, unknown fields)', () => {
    expect(handle('POST', '/mt/express/start', { name: '' })).toMatchObject(badRequest('name must be longer than or equal to 1 characters'));
    expect(handle('POST', '/mt/express/start', { name: 'x'.repeat(81) })).toMatchObject(badRequest('name must be shorter than or equal to 80 characters'));
    expect(handle('POST', '/mt/express/start', { name: 'Two', accountId: 'express-v1' })).toMatchObject({ status: 400, body: { message: 'Select exactly one existing account, name, or Microsoft connection' } });
    expect(handle('POST', '/mt/express/start', { name: 'Extra', colour: 'red' })).toMatchObject(badRequest('property colour should not exist'));
    expect(handle('POST', '/mt/express/start', { name: 'Bad directory', tenantId: 'not a domain' })).toMatchObject(badRequest('tenantId must be a GUID or a verified domain name'));
    expect(handle('POST', '/mt/express/start', { name: 'Created' }).status).toBe(201); // the API's @HttpCode(CREATED)
    const id = (handle('POST', '/mt/express/start', { name: 'Checks' }).body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    expect(handle('POST', `/mt/express/${id}/scope`, { scope: 'rg-dev' })).toMatchObject(badRequest('scope must be a subscription or resource-group ARM id'));
    expect(handle('POST', `/mt/express/${id}/grant`, { previewDigest: 'not-hex' })).toMatchObject(badRequest('previewDigest must match /^[0-9a-f]{64}$/ regular expression'));
    expect(handle('POST', `/mt/express/${id}/grant`, {})).toMatchObject(badRequest('previewDigest must match /^[0-9a-f]{64}$/ regular expression', 'previewDigest must be a string'));
    expect(handle('POST', `/mt/express/${id}/abandon`, { reason: 'bored' })).toMatchObject(badRequest('reason must be one of the following values: expired, user-abandoned'));
    // the administrator page's scope check is only a string of at most 300 characters (the service checks the rest)
    handle('POST', '/mt/express/handoff/authorize', {});
    expect(handle('POST', '/mt/express/handoff/scope', { scope: 'x'.repeat(301) })).toMatchObject(badRequest('scope must be shorter than or equal to 300 characters'));
    expect(handle('POST', '/mt/express/handoff/grant', { previewDigest: 'not-hex' })).toMatchObject(badRequest('previewDigest must match /^[0-9a-f]{64}$/ regular expression'));
  });
});

describe('round 11W (codex) — controller checks, character counting, success statuses and the lapsed-lease claim', () => {
  it('11W-1: after the request check, the controller refuses a start that names nothing usable ({ name: null } and kin)', () => {
    const GIVE = { status: 400, body: { message: 'give either an accountId, or a name for the new account' } };
    expect(handle('POST', '/mt/express/start', { name: null })).toMatchObject(GIVE);
    expect(handle('POST', '/mt/express/start', { accountId: null })).toMatchObject(GIVE);
    expect(handle('POST', '/mt/express/start', { interactiveConnection: null })).toMatchObject(GIVE);
    expect(handle('POST', '/mt/express/start', {})).toMatchObject({ status: 400, body: { message: 'Select exactly one existing account, name, or Microsoft connection' } });
    expect(handle('POST', '/mt/express/start', { name: null, accountId: null })).toMatchObject({ status: 400, body: { message: 'Select exactly one existing account, name, or Microsoft connection' } });
    expect(handle('POST', '/mt/express/start', { interactiveConnection: 'c0ffee'.repeat(8), tenantId: null })).toMatchObject({ status: 400, body: { message: 'A Microsoft connection already identifies its Azure directory' } });
  });

  it('11W-2: lengths are counted as validator.js isLength counts them (a surrogate pair, a presentation sequence = one)', () => {
    expect(handle('POST', '/mt/express/start', { name: '😀'.repeat(41) }).status).toBe(201); // 82 UTF-16 units, 41 characters
    expect(handle('POST', '/mt/express/start', { name: '😀'.repeat(81) })).toMatchObject({ status: 400, body: { message: ['name must be shorter than or equal to 80 characters'] } });
    expect(handle('POST', '/mt/express/start', { name: '☺️'.repeat(80) }).status).toBe(201); // a character + variation selector counts once
    expect(handle('POST', '/mt/express/start', { accountId: '😀'.repeat(64) })).toMatchObject({ status: 404, body: { message: 'no such account' } });
    expect(handle('POST', '/mt/express/start', { accountId: '😀'.repeat(65) })).toMatchObject({ status: 400, body: { message: ['accountId must be shorter than or equal to 64 characters'] } });
    // 300 characters (600 UTF-16 units) pass the administrator page's check; the SERVICE then refuses the scope with its
    // own one-line message, never the request check's list.
    handle('POST', '/mt/express/handoff/authorize', {});
    const scoped = handle('POST', '/mt/express/handoff/scope', { scope: '😀'.repeat(300) });
    expect(scoped.status).toBe(400);
    expect(typeof (scoped.body as { message: unknown }).message).toBe('string');
    expect(handle('POST', '/mt/express/handoff/scope', { scope: '😀'.repeat(301) })).toMatchObject({ status: 400, body: { message: ['scope must be shorter than or equal to 300 characters'] } });
  });

  it('11W-3: every express route the mock serves answers success with the status its controller declares (read from the API source)', () => {
    // The API's success status per route, read from the two controllers: a route's own @HttpCode, else Nest's default
    // (GET 200, POST 201). Decorators are taken from the route's whole decorator block, wherever @HttpCode sits in it.
    const HTTP_STATUS: Record<string, number> = { OK: 200, CREATED: 201, ACCEPTED: 202, NO_CONTENT: 204 };
    const apiStatus = new Map<string, number>();
    for (const file of ['org/mt-onboarding/express-connect.controller.ts', 'org/mt-onboarding/express-handoff.controller.ts']) {
      const text = source(file);
      const prefix = /@Controller\('([^']*)'\)/.exec(text)![1];
      const lines = text.split('\n');
      const decorator = (i: number) => i >= 0 && i < lines.length && lines[i].trim().startsWith('@');
      lines.forEach((line, i) => {
        const route = /^\s*@(Get|Post)\((?:'([^']*)')?\)/.exec(line);
        if (!route) return;
        let first = i, last = i;
        while (decorator(first - 1)) first -= 1;
        while (decorator(last + 1)) last += 1;
        const code = /@HttpCode\(HttpStatus\.(\w+)\)/.exec(lines.slice(first, last + 1).join('\n'))?.[1];
        if (code && !(code in HTTP_STATUS)) throw new Error(`unmapped HttpStatus.${code}`);
        apiStatus.set(`${route[1].toUpperCase()} /${prefix}${route[2] ? `/${route[2]}` : ''}`, code ? HTTP_STATUS[code] : route[1] === 'Get' ? 200 : 201);
      });
    }
    const start = handle('POST', '/mt/express/start', { name: 'Statuses' });
    const id = (start.body as ExpressConnectAttemptV1).attemptId;
    handle('POST', `/mt/express/${id}/discover`, {});
    const digest = (handle('POST', `/mt/express/${id}/scope`, { scope: RG }).body as ExpressConnectAttemptV1).preview!.digest;
    const second = (handle('POST', '/mt/express/start', { name: 'Statuses handoff' }).body as ExpressConnectAttemptV1).attemptId;
    const observed: Array<[string, number]> = [
      ['POST /mt/express/start', start.status],
      ['GET /mt/express/availability', handle('GET', '/mt/express/availability', undefined).status],
      ['GET /mt/express/directories', handle('GET', '/mt/express/directories', undefined).status],
      ['GET /mt/express', handle('GET', '/mt/express', undefined).status],
      ['GET /mt/express/:attemptId', handle('GET', `/mt/express/${id}`, undefined).status],
      ['POST /mt/express/:attemptId/discover', handle('POST', `/mt/express/${second}/discover`, {}).status],
      ['POST /mt/express/:attemptId/scope', handle('POST', `/mt/express/${second}/scope`, { scope: RG.replace('rg-dev', 'rg-test') }).status],
      ['POST /mt/express/:attemptId/grant', handle('POST', `/mt/express/${id}/grant`, { previewDigest: digest }).status],
      ['POST /mt/express/:attemptId/handoff', handle('POST', `/mt/express/${second}/handoff`, {}).status],
      ['POST /mt/express/:attemptId/abandon', handle('POST', `/mt/express/${second}/abandon`, { reason: 'user-abandoned' }).status],
      ['POST /mt/express/:attemptId/reauthorize', handle('POST', '/mt/express/ea-lost-link-demo/reauthorize', {}).status],
      ['POST /mt/express/:attemptId/resume-setup', handle('POST', '/mt/express/ea-partial-demo/resume-setup', {}).status],
      ['GET /mt/express/handoff/session', handle('GET', '/mt/express/handoff/session', undefined).status],
      ['POST /mt/express/handoff/authorize', handle('POST', '/mt/express/handoff/authorize', {}).status],
      ['POST /mt/express/handoff/discover', handle('POST', '/mt/express/handoff/discover', {}).status],
      ['POST /mt/express/handoff/scope', handle('POST', '/mt/express/handoff/scope', { scope: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-test' }).status],
    ];
    const guestDigest = (handle('GET', '/mt/express/handoff/session', undefined).body as ExpressConnectAttemptV1).preview!.digest;
    observed.push(['POST /mt/express/handoff/grant', handle('POST', '/mt/express/handoff/grant', { previewDigest: guestDigest }).status]);
    // Routes the mock deliberately does not serve: each needs a real Microsoft return or a real emailed link (the mock
    // starts every setup after a SIMULATED sign-in and seeds the administrator page's session instead).
    const NOT_SIMULATED = ['POST /mt/express/:attemptId/consent-return', 'POST /mt/express/:attemptId/resume',
      'POST /mt/express/handoff/redeem', 'GET /mt/express/handoff/code-callback'];
    // Every API route is either pinned here or named as not simulated — a new route fails until it is one or the other.
    expect([...apiStatus.keys()].sort()).toEqual([...observed.map(([route]) => route), ...NOT_SIMULATED].sort());
    expect(observed).toEqual(observed.map(([route]) => [route, apiStatus.get(route)]));
    // The derivation itself, spot-checked against the controller lines codex cited.
    expect([apiStatus.get('POST /mt/express/start'), apiStatus.get('POST /mt/express/:attemptId/handoff'), apiStatus.get('POST /mt/express/handoff/discover')]).toEqual([201, 201, 201]);
  });

  it('11W-4: a running grant whose lease lapsed is reclaimed; one whose lease is live is not — and neither is shown retryable', () => {
    const lapsed = handle('GET', '/mt/express/ea-running-lapsed-demo', undefined).body as ExpressConnectAttemptV1;
    const live = handle('GET', '/mt/express/ea-running-live-demo', undefined).body as ExpressConnectAttemptV1;
    expect(lapsed).toMatchObject({ state: 'granting', operation: { status: 'running' }, retryable: false });
    expect(live).toMatchObject({ state: 'granting', operation: { status: 'running' }, retryable: false });
    expect(handle('POST', '/mt/express/ea-running-live-demo/grant', { previewDigest: live.preview!.digest })).toMatchObject({ status: 400, body: { message: 'grant is already running, cancelled, expired or not ready' } });
    expect(handle('POST', '/mt/express/ea-running-lapsed-demo/grant', { previewDigest: lapsed.preview!.digest })).toMatchObject({ status: 200, body: { state: 'granted' } });
  });
});

describe('round 12W (codex) — the service-level refusals of start, handoff, reauthorize and resume-setup', () => {
  const MSA = '9188040d-6c67-4c5b-b112-36a304b66dad'; // Microsoft's personal-account pseudo-directory
  const DIRECTORY = 'aaaaaaaa-1111-2222-3333-444444444444';
  const NOT_HANDED_OFF = { status: 400, body: { message: 'this attempt cannot be handed off' } };
  const started = (name: string) => handle('POST', '/mt/express/start', { name }).body as ExpressConnectAttemptV1;

  it('12W-1: start refuses the personal-account directory after the account checks and before the name preflight', () => {
    const PERSONAL = { status: 400, body: { message: 'Enter an Azure directory ID or verified domain' } };
    expect(handle('POST', '/mt/express/start', { name: 'Personal', tenantId: MSA })).toMatchObject(PERSONAL);
    expect(handle('POST', '/mt/express/start', { name: 'Personal', tenantId: MSA.toUpperCase() })).toMatchObject(PERSONAL);
    const taken = (handle('GET', '/mt/accounts', undefined).body as Array<{ name: string }>)[0].name;
    expect(handle('POST', '/mt/express/start', { name: taken, tenantId: MSA })).toMatchObject(PERSONAL); // tenant before the name preflight
    expect(handle('POST', '/mt/express/start', { name: taken }).status).toBe(409);
    expect(handle('POST', '/mt/express/start', { accountId: 'no-such-account', tenantId: MSA })).toMatchObject({ status: 404, body: { message: 'no such account' } });
    setScenario('express-upgrade');
    expect(handle('POST', '/mt/express/start', { accountId: 'express-v1', tenantId: MSA })).toMatchObject(PERSONAL);
  });

  it('12W-1 sweep: a directory reference resolves as the API resolves it — a GUID to itself, a domain through the (simulated) lookup', () => {
    expect(handle('POST', '/mt/express/start', { name: 'Guid', tenantId: 'BBBBBBBB-1111-2222-3333-444444444444' })).toMatchObject({ status: 201, body: { consentedTenantId: 'bbbbbbbb-1111-2222-3333-444444444444' } });
    expect(handle('POST', '/mt/express/start', { name: 'Domain', tenantId: 'Contoso.COM' })).toMatchObject({ status: 201, body: { consentedTenantId: DIRECTORY } });
    expect(handle('POST', '/mt/express/start', { name: 'Unknown', tenantId: 'nowhere.invalid' })).toMatchObject({ status: 400, body: { message: 'that Azure directory could not be resolved' } });
  });

  it('12W-1 sweep: a start from a Microsoft connection — an unknown one, and one whose name and scope are not saved', () => {
    expect(handle('POST', '/mt/express/start', { interactiveConnection: 'ab'.repeat(24) })).toMatchObject({ status: 403,
      body: { code: 'azure-connection-unavailable', message: 'Reconnect Microsoft for this session and workspace' } });
    expect(handle('POST', '/mt/express/start', { interactiveConnection: 'c0ffee'.repeat(8) })).toMatchObject({ status: 400,
      body: { message: 'Choose and save the connection name and Azure resource scope first' } });
  });

  it('12W-2/3: handoff — only a granting or waiting setup, with no grant recorded and a known directory', () => {
    const abandoned = started('Handoff abandoned');
    handle('POST', `/mt/express/${abandoned.attemptId}/abandon`, { reason: 'user-abandoned' });
    expect(handle('POST', `/mt/express/${abandoned.attemptId}/handoff`, {})).toMatchObject(NOT_HANDED_OFF);
    const noDirectory = started('Handoff without directory');
    (handle('GET', `/mt/express/${noDirectory.attemptId}`, undefined).body as ExpressConnectAttemptV1).consentedTenantId = null;
    expect(handle('POST', `/mt/express/${noDirectory.attemptId}/handoff`, {})).toMatchObject(NOT_HANDED_OFF);
    const live = started('Handoff live');
    expect(handle('POST', `/mt/express/${live.attemptId}/handoff`, {})).toMatchObject({ status: 201, body: { attempt: { state: 'awaiting-subscription-admin' } } });
    expect(handle('POST', `/mt/express/${live.attemptId}/handoff`, {}).status).toBe(201); // a new link for a waiting setup
    expect(handle('POST', '/mt/express/no-such-attempt/handoff', {})).toMatchObject({ status: 404, body: { message: 'no such attempt' } });
  });

  it('12W-2/3 sweep: the demo setups are handed off through the same rule (a recorded grant refuses; a fresh review does not)', () => {
    expect(handle('POST', '/mt/express/ea-running-live-demo/handoff', {})).toMatchObject(NOT_HANDED_OFF);
    expect(handle('POST', '/mt/express/ea-timed-out-demo/handoff', {})).toMatchObject(NOT_HANDED_OFF);
    expect(handle('POST', '/mt/express/ea-lost-link-demo/handoff', {})).toMatchObject(NOT_HANDED_OFF);
    expect(handle('POST', '/mt/express/ea-review-demo/handoff', {})).toMatchObject({ status: 201, body: { attempt: { state: 'awaiting-subscription-admin', retryable: false } } });
  });

  it('12W-4 sweep: reauthorize — a lapsed window first, then "not waiting for Microsoft", on every route', () => {
    expect(handle('POST', '/mt/express/ea-partial-demo/reauthorize', {})).toMatchObject({ status: 400,
      body: { message: 'this authorization belongs to a different or expired application session' } });
    const owner = started('Reauthorize owner');
    expect(handle('POST', `/mt/express/${owner.attemptId}/reauthorize`, {})).toMatchObject({ status: 400, body: { message: 'this setup is not waiting for Microsoft' } });
    expect(handle('POST', '/mt/express/no-such-attempt/reauthorize', {})).toMatchObject({ status: 404, body: { message: 'no such attempt' } });
    expect(handle('POST', '/mt/express/ea-lost-link-demo/reauthorize', {}).status).toBe(200);
  });

  it('12W-5 sweep: resume-setup — an unknown setup is 404, one that is not stopped is 400', () => {
    expect(handle('POST', '/mt/express/no-such-attempt/resume-setup', {})).toMatchObject({ status: 404, body: { message: 'no such attempt' } });
    const owner = started('Resume owner');
    expect(handle('POST', `/mt/express/${owner.attemptId}/resume-setup`, {})).toMatchObject({ status: 400, body: { message: 'this setup cannot be finished here; start a new connection' } });
    expect(handle('POST', '/mt/express/ea-running-lapsed-demo/resume-setup', {})).toMatchObject({ status: 400, body: { message: 'this setup cannot be finished here; start a new connection' } });
  });
});
