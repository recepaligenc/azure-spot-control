#!/usr/bin/env node
/**
 * Seed Stripe TEST-MODE products + recurring prices for the paid plan tiers, idempotently, and emit the
 * STRIPE_PRICE_* env lines the api expects (packages/api/src/billing/stripe.service.ts).
 *
 *   STRIPE_SECRET_KEY=sk_test_... node scripts/stripe-dev-seed.mjs [--write-env]
 *
 * - TEST MODE ONLY: refuses any key that is not sk_test_/rk_test_ (live Stripe = GATE D, owner-gated).
 * - Idempotent via price lookup_keys (idlezero_<tier>_monthly, or the earlier spotctl_<tier>_monthly): re-running reuses the existing prices.
 * - Amounts are DEV PLACEHOLDERS (real pricing is an owner decision, docs/DOMAIN-BILLING.md §1) — in test
 *   mode no money moves, the amounts only shape the Checkout page.
 * - --write-env upserts the three STRIPE_PRICE_* lines into .env (never the secret key — that stays in
 *   your shell / Vault, §5.3).
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Paid tiers (mirrors PLAN_CATALOG in packages/api/src/billing/plans.ts) + dev-placeholder amounts. */
export const PAID_TIERS = [
  { tier: 'standard', label: 'Standard', unitAmount: 1900, yearlyAmount: 19000 },
  { tier: 'professional', label: 'Professional', unitAmount: 4900, yearlyAmount: 49000 },
  { tier: 'enterprise', label: 'Enterprise', unitAmount: 19900, yearlyAmount: 199000 },
];
export const INTERVALS = ['month', 'year'];

/** The key new prices are created under, and the earlier one that existing prices may still hold. Both are looked up. */
export const lookupKeyFor = (tier, interval = 'month') => `idlezero_${tier}_${interval === 'year' ? 'yearly' : 'monthly'}`;
export const earlierLookupKeyFor = (tier, interval = 'month') => `spotctl_${tier}_${interval === 'year' ? 'yearly' : 'monthly'}`;

/** The tier a price is labelled with, under either label name; two different labels are a conflict. */
export function tierLabelOf(metadata) {
  const found = [...new Set([metadata?.spotctlTier, metadata?.idlezeroTier].filter((v) => typeof v === 'string' && v.trim() !== ''))];
  return found.length > 1 ? { conflict: true } : { conflict: false, tier: found[0] };
}

/** Pick the one seeded price among those found under the two keys, or say why none may be used. */
export function pickSeededPrice(prices, tier) {
  const byId = new Map(prices.filter(Boolean).map((p) => [p.id, p]));
  if (byId.size === 0) return {};
  if (byId.size > 1) return { problem: `two different prices exist for ${tier}: ${[...byId.keys()].join(' and ')}` };
  const [price] = byId.values();
  const label = tierLabelOf(price.metadata);
  if (label.conflict) return { problem: `price ${price.id} carries two different tier labels` };
  if (label.tier !== undefined && label.tier !== tier) return { problem: `price ${price.id} is labelled ${label.tier}, expected ${tier}` };
  return { price };
}
export const envVarFor = (tier, interval = 'month') => `STRIPE_PRICE_${tier.toUpperCase()}${interval === 'year' ? '_YEARLY' : ''}`;
export const idempotencyKeyFor = (tier, interval = 'month') => `spotctl-dev-seed-${tier}${interval === 'year' ? '-yearly' : ''}-v1`;
/**
 * Retry key when the v1 key REPLAYS a since-archived price from Stripe's 24h idempotency cache: keyed by
 * the stale price id, so it is deterministic across retries yet distinct per archived generation.
 */
export const retryIdempotencyKeyFor = (tier, stalePriceId) => `spotctl-dev-seed-${tier}-${stalePriceId}`;

/** Only Stripe TEST keys pass — a live key must never reach this script (GATE D). */
export function isTestKey(key) {
  return typeof key === 'string' && /^(sk|rk)_test_/.test(key);
}

/**
 * A price reused via lookup_key must actually match the api's contract — a stray price with the wrong
 * currency/interval would silently break Checkout. Amount drift is only a warning (amounts are placeholders).
 */
export function validateReusedPrice(price, expectedUnitAmount, interval = 'month') {
  const problems = [];
  const warnings = [];
  if (price.active === false) problems.push('price is archived (inactive)');
  if (price.currency !== 'usd') problems.push(`currency is ${price.currency}, expected usd`);
  if (price.recurring?.interval !== interval) problems.push(`price is not ${interval}ly recurring`);
  if (price.unit_amount !== expectedUnitAmount) {
    warnings.push(`amount is ${price.unit_amount}, seeder default is ${expectedUnitAmount} (placeholder — fine if intentional)`);
  }
  return { ok: problems.length === 0, problems, warnings };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Upsert KEY=value lines into env-file content: the FIRST existing `KEY=`/`# KEY=` line is replaced in
 * place, any LATER duplicates of the same key are dropped (a stale later assignment would win at load
 * time), and missing keys are appended at the end (single trailing newline preserved).
 */
export function upsertEnvLines(content, entries) {
  const keys = Object.keys(entries);
  const matchKey = (line) => keys.find((k) => new RegExp(`^#?\\s*${escapeRegExp(k)}=`).test(line));
  const pending = new Set(keys);
  const replaced = new Set();
  const out = [];
  for (const line of content.split('\n')) {
    const key = matchKey(line);
    if (!key) {
      out.push(line);
    } else if (!replaced.has(key)) {
      replaced.add(key);
      pending.delete(key);
      out.push(`${key}=${entries[key]}`);
    } // else: drop the stale duplicate
  }
  if (pending.size > 0) {
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    out.push('', '# --- Stripe (TEST mode; ids seeded by scripts/stripe-dev-seed.mjs) ---');
    for (const key of pending) out.push(`${key}=${entries[key]}`);
    out.push('');
  }
  return out.join('\n');
}

async function main() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error('Usage: STRIPE_SECRET_KEY=sk_test_... node scripts/stripe-dev-seed.mjs [--write-env]');
    process.exit(1);
  }
  if (!isTestKey(key)) {
    console.error('REFUSED: STRIPE_SECRET_KEY is not a TEST key (sk_test_/rk_test_).');
    console.error('This script never touches live Stripe — live configuration is owner-gated (GATE D).');
    process.exit(1);
  }

  const { default: Stripe } = await import('stripe');
  const stripe = new Stripe(key);

  // one call: find whichever seeded prices already exist (idempotency by lookup_key), both intervals
  const allLookupKeys = PAID_TIERS.flatMap((t) => INTERVALS.flatMap((i) => [lookupKeyFor(t.tier, i), earlierLookupKeyFor(t.tier, i)]));
  const existing = await stripe.prices.list({ lookup_keys: allLookupKeys, limit: 20 });
  const byLookup = new Map(existing.data.map((p) => [p.lookup_key, p]));
  // every tier is settled before anything is created, so a refusal leaves Stripe as it was
  const seeded = new Map();
  for (const { tier } of PAID_TIERS) for (const i of INTERVALS) {
    const picked = pickSeededPrice([byLookup.get(lookupKeyFor(tier, i)), byLookup.get(earlierLookupKeyFor(tier, i))], tier);
    if (picked.problem) {
      console.error(`REFUSED: ${picked.problem} (${i}ly). Archive the wrong one in the Stripe dashboard, then re-run.`);
      process.exit(1);
    }
    if (picked.price) seeded.set(`${tier}/${i}`, picked.price);
  }

  const envEntries = {};
  for (const { tier, label, unitAmount, yearlyAmount } of PAID_TIERS) {
    // both intervals share ONE product per tier — reuse whichever interval's price already exists
    let productId = null;
    for (const i of INTERVALS) {
      const seen = seeded.get(`${tier}/${i}`);
      if (seen) { productId = typeof seen.product === 'string' ? seen.product : seen.product?.id; break; }
    }
    for (const interval of INTERVALS) {
      const amount = interval === 'year' ? yearlyAmount : unitAmount;
      const lookupKey = lookupKeyFor(tier, interval);
      const per = interval === 'year' ? 'yr' : 'mo';
      let price = seeded.get(`${tier}/${interval}`);
      if (price) {
        const check = validateReusedPrice(price, amount, interval);
        if (!check.ok) {
          console.error(`REFUSED: existing price ${price.id} holds lookup_key ${price.lookup_key} but does not match the contract:`);
          for (const p of check.problems) console.error(`  - ${p}`);
          console.error('Archive/fix that price in the Stripe dashboard, then re-run.');
          process.exit(1);
        }
        for (const w of check.warnings) console.log(`  ! ${label} (${interval}): ${w}`);
        console.log(`= ${label} (${interval}): reusing existing price ${price.id} (lookup_key ${price.lookup_key})`);
      } else {
        // ONE request + a deterministic idempotency key, so a retry or a concurrent run cannot leave an
        // orphan product or a duplicate. transfer_lookup_key takes the key over from an ARCHIVED price
        // that may still hold it (list() only returns active prices).
        const base = {
          currency: 'usd',
          unit_amount: amount,
          recurring: { interval },
          lookup_key: lookupKey,
          transfer_lookup_key: true,
          metadata: { idlezeroTier: tier, seededBy: 'stripe-dev-seed' },
        };
        const createPrice = (idempotencyKey) =>
          stripe.prices.create(
            productId
              ? { ...base, product: productId }
              : { ...base, product_data: { name: `IdleZero ${label}`, metadata: { idlezeroTier: tier, seededBy: 'stripe-dev-seed' } } },
            { idempotencyKey },
          );
        price = await createPrice(idempotencyKeyFor(tier, interval));
        let check = validateReusedPrice(price, amount, interval);
        if (!check.ok) {
          // the v1 key replayed a since-archived price from the idempotency cache — retry once with a
          // generation key derived from the stale price id (deterministic, but distinct from v1)
          const stale = price.id;
          price = await createPrice(retryIdempotencyKeyFor(tier, stale));
          check = validateReusedPrice(price, amount, interval);
          if (!check.ok) {
            console.error(`FAILED: ${label} (${interval}): created price ${price.id} still does not match the contract:`);
            for (const p of check.problems) console.error(`  - ${p}`);
            process.exit(1);
          }
          console.log(`+ ${label} (${interval}): replaced archived price ${stale} with ${price.id}`);
        } else {
          console.log(`+ ${label} (${interval}): created price ${price.id} ($${(amount / 100).toFixed(2)}/${per}, TEST placeholder)`);
        }
      }
      productId = productId ?? (typeof price.product === 'string' ? price.product : price.product?.id);
      envEntries[envVarFor(tier, interval)] = price.id;
    }
  }

  console.log('\nEnv lines for the api:');
  for (const [k, v] of Object.entries(envEntries)) console.log(`  ${k}=${v}`);

  if (process.argv.includes('--write-env')) {
    const envPath = resolve(ROOT, '.env');
    const content = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    writeFileSync(envPath, upsertEnvLines(content, envEntries));
    console.log(`\nUpserted into ${envPath} (price ids only — the secret key is never written).`);
  } else {
    console.log('\n(re-run with --write-env to upsert these into .env)');
  }
  const apiPort = process.env.API_PORT ?? '6501';
  console.log('\nNext: run the webhook forwarder while testing:');
  console.log(`  stripe listen --forward-to localhost:${apiPort}/api/billing/webhook`);
  console.log('and export the whsec_... it prints as STRIPE_WEBHOOK_SECRET.');
}

// run only when executed directly (so tests can import the pure helpers without side effects)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message ?? err);
    process.exit(1);
  });
}
