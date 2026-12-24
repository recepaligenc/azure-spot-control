import { HttpStatus } from '@nestjs/common';
import { NetworkError, GateDRequiredError } from './access-errors';

// §3.7 typed error taxonomy — carries op + ids, sanitized (no secret, no cross-org name). Distinct categories drive
// distinct operator actions (anti-collapse). It IS an HttpException so Nest maps the right client status, not a 500.

describe('NetworkError — the typed taxonomy', () => {
  it('maps cross_org → 404 with a generic "not found" (IDOR closed, never confirms existence)', () => {
    const e = new NetworkError('cross_org', 'getAccess', { orgId: 'o1' });
    expect(e.httpStatus).toBe(HttpStatus.NOT_FOUND);
    expect((e.getResponse() as { error: string }).error).toBe('not found');
    expect((e.getResponse() as { code: string }).code).toBe('cross_org');
  });

  it('maps nsg_forbidden → 403 (the role lacks network read)', () => {
    expect(new NetworkError('nsg_forbidden', 'observe').httpStatus).toBe(HttpStatus.FORBIDDEN);
  });

  it('maps cidr_too_broad → 400', () => {
    expect(new NetworkError('cidr_too_broad', 'setDefaults').httpStatus).toBe(HttpStatus.BAD_REQUEST);
  });

  it('maps shared_nsg / cross_org_nsg → 422 (cannot-lock-down — needs a dedicated managed NSG)', () => {
    expect(new NetworkError('shared_nsg', 'applyPlan').httpStatus).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(new NetworkError('cross_org_nsg', 'applyPlan').httpStatus).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
  });

  it('maps invalid_app_ports → 400', () => {
    expect(new NetworkError('invalid_app_ports', 'lockdownPlan').httpStatus).toBe(HttpStatus.BAD_REQUEST);
  });

  it('NEVER echoes a secret or a cross-org name in the client message (only the generic category text)', () => {
    const e = new NetworkError('activator_source_unknown', 'lockdownPlan', { orgId: 'o1', accountId: 'a1', boxAzureId: 'box-x' }, 'verbose secret detail');
    const body = e.getResponse() as { error: string; code: string };
    expect(body.error).not.toContain('secret');
    expect(body.error).not.toContain('box-x');
    expect(body.code).toBe('activator_source_unknown');
    // the verbose detail is kept for the boundary LOG only, never on the client body
    expect((e as unknown as { detail?: string }).detail).toBe('verbose secret detail');
  });
});

describe('GateDRequiredError — the runtime GATE-D guard signal (§8.1)', () => {
  it('is a 403 NetworkError with category gate_d_required (a live mutator was reached without the owner flag)', () => {
    const e = new GateDRequiredError('applyRuleSet');
    expect(e).toBeInstanceOf(NetworkError);
    expect(e.category).toBe('gate_d_required');
    expect(e.httpStatus).toBe(HttpStatus.FORBIDDEN);
  });
});
