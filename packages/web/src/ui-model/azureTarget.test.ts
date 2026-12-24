import { describe, expect, it } from 'vitest';
import { automationFor, describeAzureTarget, fitLength, subscriptionLabel } from './azureTarget';

const TENANT = 'AAAAAAAA-1111-2222-3333-444444444444';
const SUB = '0A0A0A01-1111-4111-8111-0A0A0A0A0A01';
const account = (over: Record<string, unknown> = {}) => ({ id: 'a1', cloud: 'azure' as const, source: 'express-app' as const,
  azureTenantId: TENANT.toLowerCase(), subscriptionId: SUB.toLowerCase(), scopeRg: 'spotctl-test-rg' as string | null, ...over });

describe('automationFor — one rule for "an automation account covers exactly these resources"', () => {
  it('matches directory, subscription and resource group, ignoring case as Azure does', () => {
    expect(automationFor([account()], TENANT, { subscriptionId: SUB, resourceGroup: 'SPOTCTL-TEST-RG' })?.id).toBe('a1');
  });
  it('treats a resource group and the whole subscription as different scopes, in both directions', () => {
    expect(automationFor([account()], TENANT, { subscriptionId: SUB })).toBeUndefined();
    expect(automationFor([account({ scopeRg: null })], TENANT, { subscriptionId: SUB })?.id).toBe('a1');
    expect(automationFor([account({ scopeRg: null })], TENANT, { subscriptionId: SUB, resourceGroup: 'spotctl-test-rg' })).toBeUndefined();
  });
  it('never matches across directories, subscriptions, clouds or non-automation sources', () => {
    const scope = { subscriptionId: SUB, resourceGroup: 'spotctl-test-rg' };
    expect(automationFor([account({ azureTenantId: 'bbbbbbbb-1111-2222-3333-444444444444' })], TENANT, scope)).toBeUndefined();
    expect(automationFor([account({ subscriptionId: '11111111-2222-3333-4444-555555555555' })], TENANT, scope)).toBeUndefined();
    expect(automationFor([account({ cloud: 'aws' })], TENANT, scope)).toBeUndefined();
    expect(automationFor([account({ source: 'sp-secret' })], TENANT, scope)).toBeUndefined();
  });
  it('matches nothing when the directory or the scope is missing (a sign-in still being set up)', () => {
    expect(automationFor([account()], undefined, { subscriptionId: SUB, resourceGroup: 'spotctl-test-rg' })).toBeUndefined();
    expect(automationFor([account()], '', { subscriptionId: SUB, resourceGroup: 'spotctl-test-rg' })).toBeUndefined();
    expect(automationFor([account()], TENANT, undefined)).toBeUndefined();
    expect(automationFor([account({ azureTenantId: null, subscriptionId: undefined })], TENANT, { subscriptionId: SUB })).toBeUndefined();
    // A blank subscription id names no target: two blank ids are not the same resources.
    expect(automationFor([account({ subscriptionId: '' })], TENANT, { subscriptionId: '', resourceGroup: 'spotctl-test-rg' })).toBeUndefined();
  });
});

describe('subscriptionLabel — Azure\'s own name, or the shortened id; never an invented name', () => {
  const connections = [{ subscriptions: [] }, { subscriptions: [{ id: SUB.toLowerCase(), name: '  Azure subscription 1 ' }] }];
  it('uses the name any sign-in listed, whatever the id case', () => {
    expect(subscriptionLabel(SUB, connections)).toBe('Azure subscription 1');
  });
  it('falls back to the shortened id when no sign-in listed it or the listed name is blank', () => {
    expect(subscriptionLabel('abcdef12-0000-0000-0000-000000000000', connections)).toBe('Subscription abcdef12…');
    expect(subscriptionLabel(SUB, [{ subscriptions: [{ id: SUB, name: '   ' }] }])).toBe('Subscription 0A0A0A01…');
  });
  it('says so when the account recorded no subscription', () => {
    expect(subscriptionLabel(undefined, connections)).toBe('Subscription not recorded');
    expect(subscriptionLabel('  ', connections)).toBe('Subscription not recorded');
    expect(subscriptionLabel(null, [])).toBe('Subscription not recorded');
  });
});

describe('describeAzureTarget — a connection name that says what it covers', () => {
  it('names the subscription and the resource group', () => {
    expect(describeAzureTarget('Azure subscription 1', 'spotctl-test-rg')).toBe('Azure subscription 1 · spotctl-test-rg');
  });
  it('says "all resource groups" for the whole subscription', () => {
    expect(describeAzureTarget('Azure subscription 1')).toBe('Azure subscription 1 · all resource groups');
    expect(describeAzureTarget('Azure subscription 1', '  ')).toBe('Azure subscription 1 · all resource groups');
  });
  it('never starts with a blank subscription part', () => {
    expect(describeAzureTarget('   ', 'rg')).toBe('Azure subscription · rg');
  });
  it('keeps the resource group within the length limit and shortens the subscription part first', () => {
    const long = 'S'.repeat(80);
    const production = describeAzureTarget(long, 'production');
    const staging = describeAzureTarget(long, 'staging');
    expect(production).toHaveLength(80); // UTF-16 units, the unit the name limit is checked in
    expect(production.endsWith(' · production')).toBe(true);
    expect(staging.endsWith(' · staging')).toBe(true);
    expect(production).not.toBe(staging);
    expect(production).toContain('…');
    expect(describeAzureTarget('Short', 'production')).toBe('Short · production');
  });
  it('treats a negative limit as "nothing fits" rather than returning a longer name', () => {
    expect(describeAzureTarget('S', 'g', -1)).toBe('');
    expect(describeAzureTarget('S', 'g', Number.NaN)).toBe('');
  });
  it('fitLength keeps whole characters within the unit budget', () => {
    expect(fitLength('S'.repeat(79) + '😀', 80)).toBe('S'.repeat(79)); // the emoji needs two units, only one is left
    expect(fitLength('abc', 80)).toBe('abc');
    expect(fitLength('abc', -2)).toBe('');
  });
  it('lets a group name that fills the limit stand alone, and never splits a two-unit character', () => {
    expect(describeAzureTarget('Subscription', 'g'.repeat(90))).toBe('g'.repeat(80));
    const emoji = '😀'.repeat(79); // 158 UTF-16 units
    const named = describeAzureTarget(emoji, 'rg');
    expect(named.length).toBeLessThanOrEqual(80);
    expect(named.endsWith('… · rg')).toBe(true);
    expect(named).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no half of a two-unit character
  });
});
