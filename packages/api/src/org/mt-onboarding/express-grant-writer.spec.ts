import { assignmentIdFor, readGrantResponse, retryAfterMs, grantMatches } from './express-grant-writer';

/**
 * The grant writer's judgement, tested where it lives. Every case below is a way an ARM answer could be read
 * wrongly, and each wrong reading has a specific cost — a duplicate grant, a false success, a retry storm, or an
 * operator sent to investigate something that worked.
 */
const SCOPE = '/subscriptions/aaaaaaaa-1111-2222-3333-444444444444/resourceGroups/rg-prod';
const PRINCIPAL = 'bbbbbbbb-2222-3333-4444-555555555555';
const ROLE = '/subscriptions/aaaaaaaa-1111-2222-3333-444444444444/providers/Microsoft.Authorization/roleDefinitions/cccccccc';

describe('Azure role-definition address equivalence without changing assignment identity', () => {
  const roleGuid = '2b03faac-3527-a647-c1e9-de580eb54600';
  const canonical = `/subscriptions/aaaaaaaa-1111-2222-3333-444444444444/providers/Microsoft.Authorization/roleDefinitions/${roleGuid}`;
  const legacy = `${SCOPE}/providers/Microsoft.Authorization/roleDefinitions/${roleGuid}`;
  const intended = { scope: SCOPE, principalId: PRINCIPAL, roleDefinitionId: legacy };

  it('accepts the subscription address Azure returns for the same RG-scoped grant', () => {
    expect(grantMatches({ ...intended, roleDefinitionId: canonical }, intended)).toBe(true);
    expect(grantMatches({ ...intended, roleDefinitionId: canonical.toUpperCase() }, intended)).toBe(true);
    expect(grantMatches(intended, { ...intended, roleDefinitionId: canonical })).toBe(true);
    // Changing the hash input would lose the existing assignment. Alias handling is comparison only.
    expect(assignmentIdFor(SCOPE, PRINCIPAL, legacy)).not.toBe(assignmentIdFor(SCOPE, PRINCIPAL, canonical));
  });

  it.each([
    canonical.replace('aaaaaaaa-1111-2222-3333-444444444444', 'ffffffff-1111-2222-3333-444444444444'),
    canonical.replace(roleGuid, '3b03faac-3527-a647-c1e9-de580eb54600'),
    canonical.replace('Microsoft.Authorization', 'Microsoft.Other'),
    canonical.replace('roleDefinitions', 'roleAssignments'),
    legacy.replace('rg-prod', 'rg-other'),
    `${canonical}/extra`, `${canonical}?extra=1`, `${canonical}#extra`,
    canonical.replace('/providers/', '//providers/'),
    canonical.replace(roleGuid, 'not-a-guid'),
    `https://management.azure.com${canonical}`,
  ])('rejects a different or malformed role path: %s', roleDefinitionId => {
    expect(grantMatches({ ...intended, roleDefinitionId }, intended)).toBe(false);
  });

  it('still rejects a different principal or broader assignment scope', () => {
    expect(grantMatches({ ...intended, roleDefinitionId: canonical, principalId: 'another-principal' }, intended)).toBe(false);
    expect(grantMatches({ ...intended, roleDefinitionId: canonical, scope: SCOPE.split('/resourceGroups/')[0] }, intended)).toBe(false);
    expect(grantMatches({ ...intended, roleDefinitionId: canonical }, { ...intended, roleDefinitionId: legacy.replace('rg-prod', 'rg-other') })).toBe(false);
  });
});

describe('the assignment id is derived, never minted', () => {
  it('is the same every time for the same grant — which is what makes a retry idempotent', () => {
    // A random GUID would make a retry create a SECOND assignment granting the same access, indistinguishable
    // from the first and neither obviously safe to remove.
    expect(assignmentIdFor(SCOPE, PRINCIPAL, ROLE)).toBe(assignmentIdFor(SCOPE, PRINCIPAL, ROLE));
  });

  it('differs when ANY of the three coordinates differs', () => {
    const base = assignmentIdFor(SCOPE, PRINCIPAL, ROLE);
    expect(assignmentIdFor(`${SCOPE}-other`, PRINCIPAL, ROLE)).not.toBe(base);
    expect(assignmentIdFor(SCOPE, 'dddddddd-0000-0000-0000-000000000000', ROLE)).not.toBe(base);
    expect(assignmentIdFor(SCOPE, PRINCIPAL, `${ROLE}-other`)).not.toBe(base);
  });

  it('is shaped like a GUID, because ARM will not accept anything else', () => {
    expect(assignmentIdFor(SCOPE, PRINCIPAL, ROLE))
      .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('does not let two different grants collide by concatenation', () => {
    // 'a' + 'bc' and 'ab' + 'c' must not hash the same — a separator-free digest would make them equal, and the
    // collision would silently point two grants at one assignment name.
    expect(assignmentIdFor('a', 'bc', ROLE)).not.toBe(assignmentIdFor('ab', 'c', ROLE));
  });
});

describe('reading what ARM said about the write', () => {
  it('tells a creation from an update, because the evidence record says which happened', () => {
    // 201 is a creation; 200 is ARM saying it updated one that was already there. Reporting both as `created`
    // overstates what happened in a record somebody may later rely on.
    expect(readGrantResponse(201, {}, null)).toEqual({ ok: true, created: true });
    expect(readGrantResponse(200, {}, null)).toEqual({ ok: true, created: false });
  });

  it('derives the SAME id whatever casing Azure used — the retry must stay idempotent', () => {
    // `grantMatches` compares case-insensitively, so the id derivation has to agree with it. Otherwise the same
    // grant arriving in different casing writes a SECOND assignment granting the same access.
    expect(assignmentIdFor(SCOPE.toUpperCase(), PRINCIPAL.toUpperCase(), ROLE.toUpperCase()))
      .toBe(assignmentIdFor(SCOPE, PRINCIPAL, ROLE));
  });

  it('treats RoleAssignmentExists as SUCCESS — the state we wanted is the state that holds', () => {
    // This is what our own retry produces, and what a customer who ran the wizard twice produces. Reading it as
    // an error turns a correct outcome into something an operator is asked to investigate.
    expect(readGrantResponse(409, { error: { code: 'RoleAssignmentExists' } }, null))
      .toEqual({ ok: true, created: false });
  });

  it('does NOT treat every 409 as that case', () => {
    // A different conflict is a real one. Accepting any 409 would report success for a write that did not happen.
    expect(readGrantResponse(409, { error: { code: 'SomethingElse' } }, null))
      .toMatchObject({ ok: false, kind: 'failed' });
    expect(readGrantResponse(409, {}, null)).toMatchObject({ ok: false, kind: 'failed' });
    expect(readGrantResponse(409, null, null)).toMatchObject({ ok: false, kind: 'failed' });
  });

  it('names a permission problem as forbidden — a second administrator, not a retry', () => {
    expect(readGrantResponse(403, {}, null)).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(readGrantResponse(401, {}, null)).toMatchObject({ ok: false, kind: 'forbidden' });
  });

  it('names throttling distinctly, carrying what AZURE asked for', () => {
    expect(readGrantResponse(429, {}, '12')).toEqual({ ok: false, kind: 'throttled', retryAfterMs: 12_000 });
    expect(readGrantResponse(503, {}, '3')).toEqual({ ok: false, kind: 'throttled', retryAfterMs: 3_000 });
  });

  it('reports anything else as a plain failure with its status', () => {
    expect(readGrantResponse(500, {}, null)).toEqual({ ok: false, kind: 'failed', status: 500 });
  });
});

describe('how long to wait is Azure\'s answer, bounded', () => {
  it('uses the header when it is a usable number of seconds', () => {
    expect(retryAfterMs('30')).toBe(30_000);
  });

  it('falls back rather than trusting a header it cannot read', () => {
    // Azure may send an HTTP-date. Parsing that would be date arithmetic on a value we do not control, and the
    // default is safe.
    for (const h of [null, '', '   ', 'Wed, 21 Oct 2026 07:28:00 GMT', 'soon', '0', '-5', 'NaN']) {
      expect(retryAfterMs(h)).toBe(5_000);
    }
  });

  it('caps the wait, so a hostile or broken header cannot park a request', () => {
    expect(retryAfterMs('99999')).toBe(60_000);
  });
});

describe('reading the assignment back — "we asked" is not "it is so"', () => {
  const intended = { scope: SCOPE, principalId: PRINCIPAL, roleDefinitionId: ROLE };

  it('accepts an exact match', () => {
    expect(grantMatches({ ...intended }, intended)).toBe(true);
  });

  it('accepts Azure\'s own casing, which it does not preserve across surfaces', () => {
    expect(grantMatches(
      { scope: SCOPE.toUpperCase(), principalId: PRINCIPAL.toUpperCase(), roleDefinitionId: ROLE.toUpperCase() },
      intended,
    )).toBe(true);
  });

  it('refuses a PARTIAL match — the dangerous shape', () => {
    // A right principal at a wider scope, or a right scope with a different role, both look like success from
    // one field. Each is a real grant that is not the grant we meant to make.
    expect(grantMatches({ ...intended, scope: '/subscriptions/aaaaaaaa-1111-2222-3333-444444444444' }, intended)).toBe(false);
    expect(grantMatches({ ...intended, principalId: 'eeeeeeee-0000-0000-0000-000000000000' }, intended)).toBe(false);
    expect(grantMatches({ ...intended, roleDefinitionId: `${ROLE}-owner` }, intended)).toBe(false);
  });

  it('refuses an absent or hollow reading rather than assuming the write landed', () => {
    for (const observed of [null, {}, { scope: SCOPE }, { scope: '', principalId: '', roleDefinitionId: '' }]) {
      expect(grantMatches(observed, intended)).toBe(false);
    }
  });
});
