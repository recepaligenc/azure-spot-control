import { AzureOperationError, SafeAzureError, azureOperationError, classifyAzureError, safeAzureMessage } from './azure-error';
import { classifyProviderError } from '../providers/provider-error';

const e = (over: { code?: string; statusCode?: number; message?: string }) => over;

describe('classifyAzureError', () => {
  it('QUOTA failures are distinct from capacity (operator must RAISE quota, not wait)', () => {
    expect(classifyAzureError(e({ message: 'QuotaExceeded' }))).toBe('quota');
    expect(
      classifyAzureError(e({ message: 'Operation could not be completed as it results in exceeding approved standardDSv3Family Cores quota' })),
    ).toBe('quota');
    expect(classifyAzureError(e({ message: 'Regional vCPU quota limit reached' }))).toBe('quota');
  });

  it('genuine spot CAPACITY/allocation failures → capacity', () => {
    expect(classifyAzureError(e({ message: 'Allocation failed. We do not have capacity' }))).toBe('capacity');
    expect(classifyAzureError(e({ message: 'OverconstrainedAllocationRequest' }))).toBe('capacity');
    expect(classifyAzureError(e({ message: 'ZonalAllocationFailed' }))).toBe('capacity');
  });

  it('SKU-not-offered-in-region is DISTINCT from capacity (operator changes SKU/region — retrying never helps)', () => {
    expect(classifyAzureError(e({ message: 'The requested SKU is not available in zone' }))).toBe('sku_region_unavailable');
    expect(classifyAzureError(e({ message: 'SkuNotAvailable: not available for subscription in location eastus' }))).toBe('sku_region_unavailable');
    expect(classifyAzureError(e({ message: 'This size is not available in the region' }))).toBe('sku_region_unavailable');
  });

  it('spot max-price below market is DISTINCT (operator raises max-price — a retry/another-zone will not help)', () => {
    expect(classifyAzureError(e({ message: 'OverbudgetException: the spot price exceeds the max price you set' }))).toBe('spot_price_too_low');
    expect(classifyAzureError(e({ message: 'MaxBillingPrice is lower than the current spot price' }))).toBe('spot_price_too_low');
  });

  it('the four spot failure modes never cross-classify (DOMAIN §4 — distinct concepts, distinct actions)', () => {
    expect(classifyAzureError(e({ message: 'Cores quota exceeded' }))).not.toBe('capacity');
    expect(classifyAzureError(e({ message: 'Allocation failed' }))).not.toBe('quota');
    expect(classifyAzureError(e({ message: 'SKU not available in region' }))).not.toBe('capacity'); // not a wait-for-capacity
    expect(classifyAzureError(e({ message: 'OverbudgetException max price' }))).not.toBe('capacity'); // not a wait-for-capacity
  });

  /**
   * Same-model falsification S1 (2026-09-22): Entra's TEMPORARY refusals arrive inside authentication errors with AADSTS
   * codes, and read as bad credentials — the access watch then told customers their sign-in was no longer permitted.
   */
  it('a TEMPORARY refusal (throttling, transient AADSTS, 429/503) is transient — never auth_failed', () => {
    expect(classifyAzureError(e({ message: 'temporarily_unavailable: AADSTS90033: A transient error has occurred. Please try again.' }))).toBe('network');
    expect(classifyAzureError(e({ message: 'AADSTS90055: The tenant is throttled. Too many requests.' }))).toBe('network');
    expect(classifyAzureError(e({ statusCode: 429, message: 'authentication request throttled' }))).toBe('network');
    expect(classifyAzureError(e({ statusCode: 503 }))).toBe('network');
    // … while a real refusal of the credential still is one
    expect(classifyAzureError(e({ message: 'AADSTS7000215: Invalid client secret provided.' }))).toBe('auth_failed');
    expect(classifyAzureError(e({ message: 'AADSTS7000222: The provided client secret keys are expired.' }))).toBe('auth_failed');
  });

  it('auth failures (status + AADSTS + login) → auth_failed', () => {
    expect(classifyAzureError(e({ statusCode: 401 }))).toBe('auth_failed');
    expect(classifyAzureError(e({ message: 'AADSTS50076: MFA required' }))).toBe('auth_failed');
    expect(classifyAzureError(e({ message: 'Please run az login' }))).toBe('auth_failed');
  });

  it('403 / AuthorizationFailed → forbidden', () => {
    expect(classifyAzureError(e({ statusCode: 403 }))).toBe('forbidden');
    expect(classifyAzureError(e({ message: 'AuthorizationFailed' }))).toBe('forbidden');
  });

  it('404 / not found → not_found', () => {
    expect(classifyAzureError(e({ statusCode: 404 }))).toBe('not_found');
    expect(classifyAzureError(e({ message: 'Subscription could not be found' }))).toBe('not_found');
  });

  it('network + cli + unknown', () => {
    expect(classifyAzureError(e({ code: 'ETIMEDOUT' }))).toBe('network');
    expect(classifyAzureError(e({ message: 'getaddrinfo ENOTFOUND' }))).toBe('network');
    expect(classifyAzureError(e({ code: 'ENOENT' }))).toBe('cli_unavailable');
    expect(classifyAzureError(e({ message: 'something weird' }))).toBe('unknown');
  });

  it('safeAzureMessage returns a fixed safe string per category (no raw leak)', () => {
    expect(safeAzureMessage(e({ message: 'QuotaExceeded for sub 11111111-aaaa' }))).toMatch(/quota/i);
    expect(safeAzureMessage(e({ message: 'QuotaExceeded for sub 11111111-aaaa' }))).not.toContain('11111111');
  });
});

/**
 * A CONNECTIVITY fault reported INSIDE an authentication error is not a refused credential (independent pass S-F1,
 * 2026-09-24). @azure/identity wraps a DNS/socket failure in "<Credential>: Authentication failed …", and the broad
 * `authentication` test sat ABOVE the connectivity patterns — so the access watch told a customer their sign-in was no
 * longer permitted because the host could not resolve login.microsoftonline.com. The 2026-09-22 fix hoisted throttling
 * only; this is the same defect for the other inconclusive half.
 */
describe('a network fault wearing an authentication message is inconclusive, not a refusal', () => {
  it.each([
    'ClientSecretCredential: Authentication failed. getaddrinfo ENOTFOUND login.microsoftonline.com',
    'ClientCertificateCredential authentication failed: connect ECONNREFUSED 20.190.1.1:443',
    'Authentication failed. Error: socket hang up',
    'AggregateAuthenticationError: authentication failed — request to https://login.microsoftonline.com failed, reason: read ETIMEDOUT',
    'authentication failed: network_error while acquiring token',
  ])('%s → network', (message) => {
    expect(classifyAzureError({ message })).toBe('network');
  });

  it('a real credential refusal is still auth_failed — the fix must not swallow the definitive case', () => {
    expect(classifyAzureError({ message: 'AADSTS7000215: Invalid client secret provided.' })).toBe('auth_failed');
    expect(classifyAzureError({ message: 'ClientSecretCredential authentication failed: AADSTS700016 application not found' })).toBe('auth_failed');
    expect(classifyAzureError({ statusCode: 401, message: 'Unauthorized' })).toBe('auth_failed');
  });
});

/**
 * AN AZURE ANSWER IS NEVER READ AS "COULD NOT REACH AZURE" (test-box readiness F3, 2026-10-07).
 *
 * The connectivity patterns include a bare `network`, and they ran on every message — including Azure's own verdicts,
 * which name resource types such as `Microsoft.Network/networkInterfaces/write`. So the two refusals a first live create
 * meets were both reported as a temporary fault to retry: a missing network permission (a 403), and a subscription that
 * has not switched on the network service (a 409, `MissingSubscriptionRegistration`). Captured shapes below are the
 * documented Azure Resource Manager error bodies, sanitized (ids replaced).
 */
describe('an Azure verdict naming Microsoft.Network is never a connectivity fault', () => {
  const missingNetworkGrant = e({
    statusCode: 403, code: 'AuthorizationFailed',
    message: "The client 'app-id' with object id 'object-id' does not have authorization to perform action 'Microsoft.Network/networkInterfaces/write' over scope '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/devbox-nic' or the scope is invalid. If access was recently granted, please refresh your credentials.",
  });
  const unregistered = (namespace: string) => e({
    statusCode: 409, code: 'MissingSubscriptionRegistration',
    message: `The subscription is not registered to use namespace '${namespace}'. See https://aka.ms/rps-not-found for how to register subscriptions.`,
  });

  it('a 403 on a network action is forbidden, not "retry shortly"', () => {
    expect(classifyAzureError(missingNetworkGrant)).toBe('forbidden');
  });
  it('a service the subscription has not switched on is its own category, for Network and Compute alike', () => {
    expect(classifyAzureError(unregistered('Microsoft.Network'))).toBe('provider_not_registered');
    expect(classifyAzureError(unregistered('Microsoft.Compute'))).toBe('provider_not_registered');
    expect(classifyAzureError(e({ code: 'MissingSubscriptionRegistration', message: 'x' }))).toBe('provider_not_registered');
    expect(classifyAzureError(e({ message: "The subscription is not registered to use namespace 'Microsoft.Compute'." }))).toBe('provider_not_registered');
  });
  it('another Azure answer that merely names the network is not a connectivity fault either', () => {
    expect(classifyAzureError(e({ statusCode: 400, code: 'InvalidParameter', message: 'The value of parameter networkProfile.networkInterfaces is invalid.' }))).toBe('unknown');
  });
  it('a fault with no Azure answer is still network — the S-F1 and S-1 cases are preserved', () => {
    expect(classifyAzureError(e({ message: 'getaddrinfo ENOTFOUND management.azure.com' }))).toBe('network');
    expect(classifyAzureError(e({ code: 'ETIMEDOUT', message: 'connect' }))).toBe('network');
    expect(classifyAzureError(e({ message: 'network request failed' }))).toBe('network');
    expect(classifyAzureError(e({ statusCode: 429, message: 'Too Many Requests' }))).toBe('network');
    expect(classifyAzureError(e({ statusCode: 503, message: 'Service Unavailable' }))).toBe('network');
  });
  it('a gateway timeout or bad gateway from Azure stays a temporary fault', () => {
    expect(classifyAzureError(e({ statusCode: 504, message: 'GatewayTimeout: the gateway did not receive a response within the specified time period' }))).toBe('network');
    expect(classifyAzureError(e({ statusCode: 502, message: 'Bad Gateway' }))).toBe('network');
    expect(classifyAzureError(e({ statusCode: 408, message: 'Request Timeout' }))).toBe('network');
  });
  it('the safe message names the service and who acts, and nothing else from the raw text', () => {
    const msg = safeAzureMessage(unregistered('Microsoft.Network'));
    expect(msg).toContain('Microsoft.Network');
    expect(msg).toMatch(/subscription owner/i);
    expect(msg).toMatch(/Resource providers/);
    expect(msg).not.toContain('aka.ms');
    // A namespace outside the allow-listed shape is not echoed — the category text stands alone.
    const odd = safeAzureMessage(e({ code: 'MissingSubscriptionRegistration', message: "namespace 'Microsoft.<b>x</b>' secret=abc" }));
    expect(odd).not.toContain('<b>');
    expect(odd).not.toContain('secret');
    expect(odd).toMatch(/resource provider not registered/);
  });
});

describe('azureOperationError — a failed Azure step keeps its category and a safe message', () => {
  const unregistered = e({ statusCode: 409, code: 'MissingSubscriptionRegistration', message: "The subscription is not registered to use namespace 'Microsoft.Network'. See https://aka.ms/rps-not-found" });
  it('names the step, carries the category, and is a SafeAzureError (callers already surface those verbatim)', () => {
    const err = azureOperationError('create NIC', unregistered);
    expect(err).toBeInstanceOf(AzureOperationError);
    expect(err).toBeInstanceOf(SafeAzureError);
    expect(err.category).toBe('provider_not_registered');
    expect(err.step).toBe('create NIC');
    expect(err.message).toBe(`create NIC failed: ${safeAzureMessage(unregistered)}`);
  });
  it('appends an already-safe suffix unchanged', () => {
    expect(azureOperationError('attach public ip', unregistered, ' — AND x').message.endsWith(' — AND x')).toBe(true);
  });
  it('the provider seam reads its category directly rather than re-parsing the sanitized text', () => {
    expect(classifyProviderError(azureOperationError('create VM', e({ statusCode: 403, message: 'AuthorizationFailed Microsoft.Network' })))).toBe('forbidden');
  });
  it('never carries the raw Azure text', () => {
    const err = azureOperationError('create VM', e({ statusCode: 403, message: "client 'secret-app-id' lacks Microsoft.Compute/virtualMachines/write" }));
    expect(err.message).not.toContain('secret-app-id');
  });
});
