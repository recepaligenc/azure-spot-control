import { SsoConfigService } from './sso-config.service';

const ENV_KEYS = [
  'AUTH_SSO_ENABLED', 'AUTH_SSO_CLIENT_ID', 'AUTH_SSO_AUTHORITY', 'AUTH_SSO_REDIRECT_URI',
  'AUTH_SSO_API_SCOPE', 'AUTH_SSO_TENANT_ALLOWLIST', 'AUTH_SSO_ISSUER_TEMPLATE',
];

describe('SsoConfigService (per-deployment SSO config — §7-W3)', () => {
  let svc: SsoConfigService;
  const snapshot: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) { snapshot[k] = process.env[k]; delete process.env[k]; }
    svc = new SsoConfigService();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (snapshot[k] === undefined) delete process.env[k]; else process.env[k] = snapshot[k]; }
  });

  it('is DISABLED by default (coexists with local login — reversible)', () => {
    expect(svc.enabled()).toBe(false);
    expect(svc.config().enabled).toBe(false);
  });

  it('AUTH_SSO_ENABLED=true turns it on', () => {
    process.env.AUTH_SSO_ENABLED = 'true';
    expect(svc.enabled()).toBe(true);
  });

  it('scopes ALWAYS include openid/profile/email, PLUS the API scope when set (OBO-ready, §3b step 1)', () => {
    expect(svc.config().scopes).toEqual(['openid', 'profile', 'email']);
    process.env.AUTH_SSO_API_SCOPE = 'api://backend/user_impersonation';
    expect(new SsoConfigService().config().scopes).toContain('api://backend/user_impersonation');
  });

  it('parses the tenant allow-list `tid:orgId:policy:role`', () => {
    process.env.AUTH_SSO_TENANT_ALLOWLIST = 't-eng:o-eng:jit:operator, t-fin:o-fin:deny';
    const list = new SsoConfigService().config().tenantAllowList;
    expect(list).toEqual([
      { tid: 't-eng', orgId: 'o-eng', jitPolicy: 'jit', jitRole: 'operator' },
      { tid: 't-fin', orgId: 'o-fin', jitPolicy: 'deny', jitRole: 'operator' },
    ]);
  });

  it('DROPS a malformed allow-list row (missing org) — never widens access (fail-closed, T5)', () => {
    process.env.AUTH_SSO_TENANT_ALLOWLIST = 't-nobody,,t-eng:o-eng:jit';
    const list = new SsoConfigService().config().tenantAllowList;
    expect(list).toEqual([{ tid: 't-eng', orgId: 'o-eng', jitPolicy: 'jit', jitRole: 'operator' }]);
  });

  it('defaults an unknown/absent jitPolicy to DENY (safest — explicit opt-in to JIT)', () => {
    process.env.AUTH_SSO_TENANT_ALLOWLIST = 't-eng:o-eng';
    expect(new SsoConfigService().config().tenantAllowList[0].jitPolicy).toBe('deny');
  });

  it('the issuer template is the Entra v2.0 tenant-templated default (overridable for sovereign clouds)', () => {
    expect(svc.issuerTemplate()).toBe('https://login.microsoftonline.com/{tenantid}/v2.0');
    process.env.AUTH_SSO_ISSUER_TEMPLATE = 'https://login.microsoftonline.us/{tenantid}/v2.0';
    expect(new SsoConfigService().issuerTemplate()).toContain('microsoftonline.us');
  });
});
