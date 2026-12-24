import { AllExceptionsFilter } from './all-exceptions.filter';
import { azureOperationError, SafeAzureError } from '../azure/azure-error';

/**
 * AN AZURE REFUSAL REACHES THE OPERATOR AS ITSELF, ON EVERY ROUTE (LIFE-1 review W23R2-01). A route that did not map
 * a SafeAzureError / AzureOperationError used to answer "Internal server error", hiding a missing permission, an
 * unregistered service or "not created by the app". The filter now maps both once; any other error stays a generic
 * 500 and never leaks its text.
 */
function answer(err: unknown): { status: number; body: Record<string, unknown> } {
  let status = 0;
  let body: Record<string, unknown> = {};
  const res = { status: (s: number) => { status = s; return { json: (b: Record<string, unknown>) => { body = b; } }; } };
  new AllExceptionsFilter().catch(err, {
    switchToHttp: () => ({ getRequest: () => ({ method: 'POST', originalUrl: '/api/mt/vms/v1/snapshots', headers: {} }), getResponse: () => res }),
  } as never);
  return { status, body };
}

describe('the global filter shows Azure refusals instead of "Internal server error"', () => {
  it('a typed step failure (403 on a snapshot list) → 502 naming the step and category', () => {
    const raw = Object.assign(new Error("The client 'app' does not have authorization to perform action 'Microsoft.Compute/snapshots/read'"), { statusCode: 403, code: 'AuthorizationFailed' });
    const { status, body } = answer(azureOperationError('list snapshots', raw));
    expect(status).toBe(502);
    expect(body).toMatchObject({ code: 'azure-forbidden', category: 'forbidden', step: 'list snapshots' });
    expect(body.message).toMatch(/^list snapshots failed: The account lacks permission/);
    expect(JSON.stringify(body)).not.toContain("'app'"); // never the raw Azure text
  });

  it('an already-safe refusal ("not created by the app") → 409 with its text', () => {
    const { status, body } = answer(new SafeAzureError('snapshot "s1" not created by the app — it was left in place; delete it in Azure if you want it gone'));
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'azure-refused' });
    expect(body.message).toMatch(/not created by the app/);
  });

  it('any other error is still a generic 500 that leaks nothing', () => {
    const { status, body } = answer(new Error('secret internal detail'));
    expect(status).toBe(500);
    expect(body.message).toBe('Internal server error');
  });
});
