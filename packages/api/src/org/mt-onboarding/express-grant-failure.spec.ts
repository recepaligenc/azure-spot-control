import { classifyGrantFailure } from './express-connect.service';
import { ExpressGrantError } from './express-grant-error';
import { ExpressGrantGatedError } from './express-grant-gate';

/**
 * WHY THIS FILE EXISTS AT ALL, said plainly: this function had no tests, and that is exactly how it came to be
 * wrong. It classified by matching `roleassignment` in the message — and the adapter's real refusal says "role
 * assignments", with a space, so a genuine "Azure said no" would have reached the customer as "Azure is having
 * trouble, try later". Nothing throws in that failure. Nobody is told. The customer simply waits for an outage
 * that is not happening while their permission problem stays unfixed.
 *
 * Each case below is one of those wrong turns.
 */
describe('what the customer is told when a grant fails', () => {
  it('reports a local identity mismatch without blaming Azure or the administrator permissions', () => {
    expect(classifyGrantFailure(new ExpressGrantError('refused', 'role-assignment',
      'an existing assignment has a different identity', 'grant-identity-mismatch'))).toBe('grant-identity-mismatch');
  });
  it('a REFUSED assignment is a refusal, not an outage', () => {
    // The exact message the adapter produces — the case the old substring match missed.
    const err = new ExpressGrantError('refused', 'role-assignment', 'the administrator is not allowed to write here — assigning the role was refused');
    expect(classifyGrantFailure(err)).toBe('assignment-refused');
  });

  it('a REFUSED role definition names the definition, because the remedy is different', () => {
    expect(classifyGrantFailure(new ExpressGrantError('refused', 'role-definition', 'Azure refused authoring the role (400)')))
      .toBe('role-definition-rejected');
  });

  it('a read-back mismatch is a refusal — we did NOT get the grant we asked for', () => {
    const err = new ExpressGrantError('refused', 'role-assignment', 'the role assignment at /subscriptions/x is not the one we asked for');
    expect(classifyGrantFailure(err)).toBe('assignment-refused');
  });

  it('UNREACHABLE is never reported as a refusal — retrying is the right advice, not finding an administrator', () => {
    expect(classifyGrantFailure(new ExpressGrantError('unreachable', 'transport', 'could not reach Azure to write the grant (timed out)')))
      .toBe('provider-unavailable');
  });

  it('THROTTLED is not a refusal either — Azure asked us to wait, it did not say no', () => {
    expect(classifyGrantFailure(new ExpressGrantError('throttled', 'role-assignment', 'Azure asked us to slow down (retry in 30s)')))
      .toBe('provider-unavailable');
  });

  it('the OWNER GATE is not a customer permissions problem', () => {
    // Nothing was attempted, so Azure refused nothing. Showing "your administrator is not allowed to do this"
    // would put an operator's decision on the customer's screen as their fault.
    expect(classifyGrantFailure(new ExpressGrantGatedError('express grant at /subscriptions/x')))
      .toBe('provider-unavailable');
  });

  it('an unknown error defaults to unavailable, never to a refusal', () => {
    // "We could not tell" is not "Azure said no". Defaulting the other way sends people to fix a permission that
    // was never the problem.
    for (const err of [new Error('something nobody anticipated'), 'a string', null, undefined, {}, 42]) {
      expect(classifyGrantFailure(err)).toBe('provider-unavailable');
    }
  });

  it('still reads an untyped ARM message, for anything thrown below us that is not ours to type', () => {
    expect(classifyGrantFailure(new Error('RoleAssignmentUpdateNotPermitted: AuthorizationFailed'))).toBe('assignment-refused');
    expect(classifyGrantFailure(new Error('RoleDefinition is invalid'))).toBe('role-definition-rejected');
  });
});
