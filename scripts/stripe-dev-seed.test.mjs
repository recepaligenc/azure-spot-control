import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isTestKey,
  upsertEnvLines,
  validateReusedPrice,
  lookupKeyFor,
  earlierLookupKeyFor,
  tierLabelOf,
  pickSeededPrice,
  envVarFor,
  idempotencyKeyFor,
  retryIdempotencyKeyFor,
  PAID_TIERS,
} from './stripe-dev-seed.mjs';

test('isTestKey accepts only Stripe TEST keys', () => {
  assert.equal(isTestKey('sk_test_abc123'), true);
  assert.equal(isTestKey('rk_test_abc123'), true);
  assert.equal(isTestKey('sk_live_abc123'), false, 'live secret key must be refused (GATE D)');
  assert.equal(isTestKey('rk_live_abc123'), false);
  assert.equal(isTestKey('pk_test_abc123'), false, 'publishable key cannot seed');
  assert.equal(isTestKey(''), false);
  assert.equal(isTestKey(undefined), false);
});

test('idempotency keys: stable per tier+interval, and the retry generation is distinct yet deterministic', () => {
  assert.equal(idempotencyKeyFor('standard'), idempotencyKeyFor('standard'));
  assert.notEqual(idempotencyKeyFor('standard'), idempotencyKeyFor('professional'));
  assert.notEqual(idempotencyKeyFor('standard'), idempotencyKeyFor('standard', 'year'));
  const retry = retryIdempotencyKeyFor('standard', 'price_stale1');
  assert.equal(retry, retryIdempotencyKeyFor('standard', 'price_stale1'), 'deterministic across retries');
  assert.notEqual(retry, idempotencyKeyFor('standard'), 'distinct from the v1 key');
  assert.notEqual(retry, retryIdempotencyKeyFor('standard', 'price_stale2'), 'distinct per archived generation');
});

test('lookup keys and env vars follow the stripe.service.ts contract (both intervals)', () => {
  assert.deepEqual(
    PAID_TIERS.map((t) => t.tier),
    ['standard', 'professional', 'enterprise'],
  );
  assert.equal(lookupKeyFor('standard'), 'idlezero_standard_monthly');
  assert.equal(lookupKeyFor('standard', 'year'), 'idlezero_standard_yearly');
  assert.equal(envVarFor('professional'), 'STRIPE_PRICE_PROFESSIONAL');
  assert.equal(envVarFor('professional', 'year'), 'STRIPE_PRICE_PROFESSIONAL_YEARLY');
});

test('upsertEnvLines appends a Stripe block when keys are absent', () => {
  const out = upsertEnvLines('FOO=1\n', { STRIPE_PRICE_STANDARD: 'price_a' });
  assert.match(out, /FOO=1/);
  assert.match(out, /# --- Stripe \(TEST mode/);
  assert.match(out, /^STRIPE_PRICE_STANDARD=price_a$/m);
  assert.ok(out.endsWith('\n'), 'single trailing newline');
});

test('upsertEnvLines replaces existing (or commented) lines in place, no duplicates', () => {
  const src = 'A=1\n# STRIPE_PRICE_STANDARD=old\nSTRIPE_PRICE_PROFESSIONAL=price_old\nB=2\n';
  const out = upsertEnvLines(src, { STRIPE_PRICE_STANDARD: 'price_s', STRIPE_PRICE_PROFESSIONAL: 'price_p' });
  assert.match(out, /^STRIPE_PRICE_STANDARD=price_s$/m);
  assert.match(out, /^STRIPE_PRICE_PROFESSIONAL=price_p$/m);
  assert.equal((out.match(/STRIPE_PRICE_STANDARD=/g) ?? []).length, 1);
  assert.doesNotMatch(out, /price_old/);
  assert.doesNotMatch(out, /# --- Stripe/, 'no appended block when all keys replaced in place');
});

test('upsertEnvLines does not touch unrelated similarly-prefixed keys', () => {
  const src = 'STRIPE_PRICE_STANDARD_OLD=keep\n';
  const out = upsertEnvLines(src, { STRIPE_PRICE_STANDARD: 'price_s' });
  assert.match(out, /^STRIPE_PRICE_STANDARD_OLD=keep$/m);
  assert.match(out, /^STRIPE_PRICE_STANDARD=price_s$/m);
});

test('upsertEnvLines handles an empty file', () => {
  const out = upsertEnvLines('', { STRIPE_PRICE_ENTERPRISE: 'price_e' });
  assert.match(out, /^STRIPE_PRICE_ENTERPRISE=price_e$/m);
});

test('upsertEnvLines drops stale later duplicates (a later assignment would win at load time)', () => {
  const src = 'STRIPE_PRICE_STANDARD=first\nA=1\nSTRIPE_PRICE_STANDARD=stale\n# STRIPE_PRICE_STANDARD=older\n';
  const out = upsertEnvLines(src, { STRIPE_PRICE_STANDARD: 'price_new' });
  assert.equal((out.match(/STRIPE_PRICE_STANDARD/g) ?? []).length, 1, 'exactly one occurrence remains');
  assert.match(out, /^STRIPE_PRICE_STANDARD=price_new$/m);
  assert.match(out, /^A=1$/m);
});

test('upsertEnvLines escapes regex metacharacters in keys', () => {
  const out = upsertEnvLines('AB=x\n', { 'A.B': 'v' });
  assert.match(out, /^AB=x$/m, 'A.B must not match the AB line');
  assert.match(out, /^A\.B=v$/m);
});

test('validateReusedPrice accepts a matching active monthly USD price', () => {
  const r = validateReusedPrice({ active: true, currency: 'usd', recurring: { interval: 'month' }, unit_amount: 1900 }, 1900);
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, []);
});

test('validateReusedPrice honors the requested interval (a yearly price is valid for year)', () => {
  const yearly = { active: true, currency: 'usd', recurring: { interval: 'year' }, unit_amount: 19000 };
  assert.equal(validateReusedPrice(yearly, 19000, 'year').ok, true);
  assert.equal(validateReusedPrice(yearly, 19000, 'month').ok, false, 'a yearly price must not pass as monthly');
});

test('validateReusedPrice rejects wrong currency/interval/archived, warns on amount drift', () => {
  const bad = validateReusedPrice({ active: false, currency: 'eur', recurring: { interval: 'year' }, unit_amount: 500 }, 1900);
  assert.equal(bad.ok, false);
  assert.equal(bad.problems.length, 3);
  const drift = validateReusedPrice({ active: true, currency: 'usd', recurring: { interval: 'month' }, unit_amount: 2500 }, 1900);
  assert.equal(drift.ok, true, 'amount drift alone is not a failure');
  assert.equal(drift.warnings.length, 1);
});

test('a price seeded under the earlier name is found and reused, never seeded twice', () => {
  assert.equal(earlierLookupKeyFor('standard'), 'spotctl_standard_monthly');
  assert.equal(earlierLookupKeyFor('standard', 'year'), 'spotctl_standard_yearly');
  const old = { id: 'price_1', metadata: { spotctlTier: 'standard' } };
  const renamed = { id: 'price_1', metadata: { idlezeroTier: 'standard' } };
  assert.deepEqual(pickSeededPrice([], 'standard'), {});
  assert.deepEqual(pickSeededPrice([old, undefined], 'standard'), { price: old });
  assert.deepEqual(pickSeededPrice([undefined, renamed], 'standard'), { price: renamed });
  assert.equal(pickSeededPrice([old, old], 'standard').price, old, 'the same price under both keys is one price');
});

test('two different prices, two different tier labels, or the wrong tier stop the seed', () => {
  assert.match(pickSeededPrice([{ id: 'price_1' }, { id: 'price_2' }], 'standard').problem, /two different prices exist/);
  assert.match(pickSeededPrice([{ id: 'price_1', metadata: { spotctlTier: 'standard', idlezeroTier: 'enterprise' } }], 'standard').problem, /two different tier labels/);
  assert.match(pickSeededPrice([{ id: 'price_1', metadata: { idlezeroTier: 'enterprise' } }], 'standard').problem, /is labelled enterprise/);
  assert.deepEqual(tierLabelOf({ spotctlTier: 'standard', idlezeroTier: 'standard' }), { conflict: false, tier: 'standard' });
});
