import {
  canonicalizeHost,
  isUpstreamSafe,
  classifyWakeBlock,
  decideWake,
  dedupeKeyFor,
  type WakeProbe,
} from './wake-decision';

// --------------------------------------------------------------------------------------------------------------
// §5.1 Host canonicalization (deterministic, BEFORE any registry lookup). Pure: no Azure/DB I/O (§3.6).
// --------------------------------------------------------------------------------------------------------------
describe('canonicalizeHost (§5.1 — host-spoofing class closed before a binding is resolved)', () => {
  it('lowercases, strips an explicit :port and a single trailing dot', () => {
    expect(canonicalizeHost({ host: 'Box-Foo.ACME.dev:8443.' })).toEqual({ ok: true, host: 'box-foo.acme.dev' });
  });

  it('accepts a plain LDH host unchanged (lowercased)', () => {
    expect(canonicalizeHost({ host: 'box-foo.acme.dev' })).toEqual({ ok: true, host: 'box-foo.acme.dev' });
  });

  it('IDNA/punycode-normalizes a unicode host to its canonical xn-- form', () => {
    const r = canonicalizeHost({ host: 'xn--n3h.example' }); // already punycode → stable
    expect(r.ok).toBe(true);
    expect((r as { host: string }).host).toBe('xn--n3h.example');
  });

  it('REJECTS more than one Host header (duplicate Host) — no side effect possible (§5.1.1)', () => {
    expect(canonicalizeHost({ host: ['box-foo.acme.dev', 'evil.example'] })).toMatchObject({ ok: false, reason: 'multiple-host' });
  });

  it('REJECTS any X-Forwarded-Host (the activator is the edge, not behind one)', () => {
    expect(canonicalizeHost({ host: 'box-foo.acme.dev', forwardedHost: 'evil.example' })).toMatchObject({ ok: false, reason: 'forwarded-host' });
  });

  it('REJECTS when the TLS SNI differs from the canonicalized Host', () => {
    expect(canonicalizeHost({ host: 'box-foo.acme.dev', sni: 'evil.example' })).toMatchObject({ ok: false, reason: 'sni-host-mismatch' });
  });

  it('ACCEPTS when the SNI equals the canonicalized Host (case-insensitive)', () => {
    expect(canonicalizeHost({ host: 'Box-Foo.acme.dev', sni: 'box-foo.acme.dev' })).toEqual({ ok: true, host: 'box-foo.acme.dev' });
  });

  it('REJECTS a non-LDH / control-char / oversized host (charset + length whitelist)', () => {
    expect(canonicalizeHost({ host: 'a b.example' }).ok).toBe(false); // space
    expect(canonicalizeHost({ host: 'box_foo.example' }).ok).toBe(false); // underscore not LDH
    expect(canonicalizeHost({ host: '__proto__.example' }).ok).toBe(false); // prototype-pollution token rejected
    expect(canonicalizeHost({ host: 'x'.repeat(254) + '.example' }).ok).toBe(false); // > 253 bytes
    expect(canonicalizeHost({ host: 'box\u0000foo.example' }).ok).toBe(false); // NUL control char
    expect(canonicalizeHost({ host: '' }).ok).toBe(false); // empty
  });

  it('REJECTS a host with a DOUBLE port suffix (host:443:444 must not canonicalize to host:443) — codex #5', () => {
    // only a single trailing :port is stripped; the residual colon fails the LDH whitelist → rejected, not accepted.
    expect(canonicalizeHost({ host: 'box-foo.acme.dev:443:444' })).toMatchObject({ ok: false, reason: 'charset' });
  });
});

// --------------------------------------------------------------------------------------------------------------
// §5.2 SSRF upstream deny-list — the proxy target is cloud-truth-derived; never a metadata/internal/cross-tenant addr.
// --------------------------------------------------------------------------------------------------------------
describe('isUpstreamSafe (§5.2 — SSRF root-cause guard, build-time AND use-time)', () => {
  const ok = { scheme: 'https' as const, addr: '10.4.2.7', port: 8443 };

  it('accepts a private VNet addr that belongs to this account on an allowed scheme/port', () => {
    expect(isUpstreamSafe(ok, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] })).toEqual({ ok: true });
  });

  it('REJECTS the cloud instance-metadata endpoint 169.254.169.254 (the canonical SSRF target)', () => {
    expect(isUpstreamSafe({ ...ok, addr: '169.254.169.254' }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'metadata' });
  });

  it('REJECTS link-local 169.254.0.0/16 generally', () => {
    expect(isUpstreamSafe({ ...ok, addr: '169.254.10.10' }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'link-local' });
  });

  it('REJECTS loopback 127.0.0.0/8', () => {
    expect(isUpstreamSafe({ ...ok, addr: '127.0.0.1' }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'loopback' });
  });

  it('REJECTS a private addr NOT belonging to this account VNet (other-tenant range)', () => {
    expect(isUpstreamSafe({ ...ok, addr: '10.99.0.5' }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'cross-tenant' });
  });

  it('REJECTS a port not on the per-box allowlist', () => {
    expect(isUpstreamSafe({ ...ok, port: 22 }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'port' });
  });

  it('REJECTS a scheme not on the allowlist (no CONNECT/file/etc.)', () => {
    expect(isUpstreamSafe({ scheme: 'file' as unknown as 'http', addr: '10.4.2.7', port: 8443 }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'scheme' });
  });

  it('REJECTS a non-IP / malformed addr (never let a hostname through to DNS-rebinding)', () => {
    expect(isUpstreamSafe({ ...ok, addr: 'metadata.internal' }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'not-ip' });
  });

  it('REJECTS a non-canonical dotted quad with leading-zero octets (e.g. 010.004.002.007 → would canonicalize to 10.4.2.7)', () => {
    // codex hardening: a non-canonical literal could evade an exact-string deny check elsewhere — reject up front.
    expect(isUpstreamSafe({ ...ok, addr: '010.004.002.007' }, { accountCidrs: ['10.4.0.0/16'], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'not-ip' });
  });

  it('REJECTS an empty account VNet range list (fail-closed cross-tenant — no addr is provably ours)', () => {
    // codex MAJOR: with NO authoritative account ranges, even a real private addr must be rejected (never fail-open).
    expect(isUpstreamSafe(ok, { accountCidrs: [], allowedPorts: [8443], allowedSchemes: ['https'] }))
      .toMatchObject({ ok: false, reason: 'cross-tenant' });
  });
});

// --------------------------------------------------------------------------------------------------------------
// §2.2 Spot-block classification — DISTINCT, never collapsed. Maps the SAME strings azure-error.ts produces.
// --------------------------------------------------------------------------------------------------------------
describe('classifyWakeBlock (§2.2 — one enum, never a class collapsed to generic failed/capacity)', () => {
  it('maps a capacity allocation error → capacity', () => {
    expect(classifyWakeBlock(new Error('Allocation failed: we do not have capacity'))).toEqual({ kind: 'blocked', blockClass: 'capacity' });
  });
  it('maps a quota error → quota (NOT capacity)', () => {
    expect(classifyWakeBlock(Object.assign(new Error('QuotaExceeded: regional vCPU quota'), { code: 'QuotaExceeded' }))).toEqual({ kind: 'blocked', blockClass: 'quota' });
  });
  it('maps a max-price-too-low error → spot_price_too_low', () => {
    expect(classifyWakeBlock(new Error('OverbudgetException: exceeds the max price you set'))).toEqual({ kind: 'blocked', blockClass: 'spot_price_too_low' });
  });
  it('maps a sku-not-in-region error → sku_region_unavailable', () => {
    expect(classifyWakeBlock(new Error('SkuNotAvailable: not available in location'))).toEqual({ kind: 'blocked', blockClass: 'sku_region_unavailable' });
  });
  it('maps an UNCLASSIFIED ARM error → failed (never a fake spot class)', () => {
    expect(classifyWakeBlock(Object.assign(new Error('forbidden'), { statusCode: 403 }))).toEqual({ kind: 'failed' });
    expect(classifyWakeBlock(new Error('socket hang up etimedout'))).toEqual({ kind: 'failed' });
  });
});

// --------------------------------------------------------------------------------------------------------------
// §4 Health-gate + idempotent wake decision (PURE: the live tag/power/probe are INPUTS, injected at the edge).
// --------------------------------------------------------------------------------------------------------------
describe('decideWake (§4 — health-gate, freshness/hysteresis, idempotency; pure decision)', () => {
  const base: WakeProbe = { backendUp: false, lastProbeMs: 50, consecutiveFailedProbes: 3 };
  const now = 1_000_000;

  it('already running + backend healthy → ready, NO override write, NO start (idempotent)', () => {
    const d = decideWake({ powerState: 'running', powerReadAtMs: now, manualOverride: 'run', probe: { backendUp: true, lastProbeMs: 20, consecutiveFailedProbes: 0 }, nowMs: now });
    expect(d).toMatchObject({ action: 'ready', writeOverride: false, start: false });
  });

  it('stopped/deallocated box → wake: write override=run + start', () => {
    const d = decideWake({ powerState: 'deallocated', powerReadAtMs: now, manualOverride: 'none', probe: base, nowMs: now });
    expect(d).toMatchObject({ action: 'starting', writeOverride: true, start: true });
  });

  it('override already run + box starting → starting, idempotent (no second override write, no second start)', () => {
    const d = decideWake({ powerState: 'starting', powerReadAtMs: now, manualOverride: 'run', probe: base, nowMs: now });
    expect(d).toMatchObject({ action: 'starting', writeOverride: false, start: false });
  });

  it('RUNNING-but-crashed (backendUp=false) with a FRESH power read AND N consecutive failures → alert, NEVER a (useless) start', () => {
    const d = decideWake({ powerState: 'running', powerReadAtMs: now, manualOverride: 'run', probe: { backendUp: false, lastProbeMs: 80, consecutiveFailedProbes: 3 }, nowMs: now });
    expect(d).toMatchObject({ action: 'alert-crashed', writeOverride: false, start: false });
  });

  it('running + backend down but the power read is STALE → checking (NOT crashed) — never trust a stale mirror', () => {
    const d = decideWake({ powerState: 'running', powerReadAtMs: now - 600_000, manualOverride: 'run', probe: { backendUp: false, lastProbeMs: 80, consecutiveFailedProbes: 3 }, nowMs: now, freshnessMs: 60_000 });
    expect(d).toMatchObject({ action: 'checking', writeOverride: false, start: false });
  });

  it('running + backend down but FEWER than N consecutive failures → checking (debounce flaps), not crashed', () => {
    const d = decideWake({ powerState: 'running', powerReadAtMs: now, manualOverride: 'run', probe: { backendUp: false, lastProbeMs: 80, consecutiveFailedProbes: 1 }, nowMs: now, minFailedProbes: 3 });
    expect(d).toMatchObject({ action: 'checking', writeOverride: false, start: false });
  });

  it('unknown power state → checking (never a start on an indeterminate state)', () => {
    const d = decideWake({ powerState: 'unknown', powerReadAtMs: now, manualOverride: 'none', probe: base, nowMs: now });
    expect(d).toMatchObject({ action: 'checking', start: false });
  });
});

describe('dedupeKeyFor (§2 — one open wake per box, keyed orgId:boxAzureId)', () => {
  it('joins orgId and boxAzureId', () => {
    expect(dedupeKeyFor('oeng', '/sub/x/vm-1')).toBe('oeng:/sub/x/vm-1');
  });
});
