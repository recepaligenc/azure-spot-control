import { z } from 'zod';
import { validateEnv, EnvSchema } from './configuration';
import { envNumber } from '../common/env-number';

/**
 * ONE validity rule per numeric setting (falsification S8/S9, 2026-09-22; strengthened by the independent pass S-F2/S-F3,
 * 2026-09-24). Each of these is read TWICE — once by the boot schema, once at its site by `envNumber` — and if the two
 * disagree a value can pass boot and then be silently replaced, or be refused at boot although the site would have used
 * it. The old form asked only "accepted ⇔ used", which said nothing about WHICH value resulted: a blank value was
 * rejected at boot (coerced to 0) while the site used the default, and that read as agreement.
 *
 * The rule now: if boot REFUSES, the site must not use the raw value either; if boot ACCEPTS, both must end up on the
 * SAME number. And the table must cover every numeric the schema reads — the last test fails when a fourth is added.
 */
describe('boot schema and site agree on every numeric setting they both read', () => {
  const BASE = { SESSION_SECRET: 'x'.repeat(40) };
  const SITES = [
    { name: 'API_PORT', read: () => envNumber('API_PORT', 3000, { integer: true, max: 65_535 }) },
    { name: 'RECONCILE_INTERVAL_MS', read: () => envNumber(['MT_RECONCILE_INTERVAL_MS', 'RECONCILE_INTERVAL_MS'], 60_000, { min: 1000, integer: true }) },
    { name: 'SPOT_FALLBACK_THRESHOLD', read: () => envNumber('SPOT_FALLBACK_THRESHOLD', 5, { integer: true }) },
  ];
  const HOSTILE = ['', '   ', '0', '-1', '1', '999', '1000', '1500.5', '3000', '65535', '65536', '2147483647', '2147483648', '3000000000', 'abc', 'NaN', 'Infinity', '1e3'];

  afterEach(() => { for (const s of SITES) delete process.env[s.name]; delete process.env.MT_RECONCILE_INTERVAL_MS; });

  for (const site of SITES) {
    it.each(HOSTILE)(`${site.name}=%s: boot and site end on the same number`, (raw) => {
      let boot: number | 'refused';
      try { boot = (validateEnv({ ...BASE, [site.name]: raw }) as unknown as Record<string, number>)[site.name]; } catch { boot = 'refused'; }
      process.env[site.name] = raw;
      const used = site.read();
      if (boot === 'refused') expect(used).not.toBe(Number(raw)); // refused at boot ⇒ the site did not take it either
      else expect(boot).toBe(used);                                // accepted ⇒ the same number on both sides
    });
  }

  it('the table covers EVERY numeric the schema reads — a fourth one added without a site row fails here', () => {
    const numeric = Object.entries(z.toJSONSchema(EnvSchema).properties ?? {})
      .filter(([, def]) => typeof def === 'object' && (def.type === 'number' || def.type === 'integer'))
      .map(([key]) => key);
    expect(numeric.sort()).toEqual(SITES.map((s) => s.name).sort());
  });

  it('a blank value is ABSENT, not zero: the API still boots when compose passes an unset variable', () => {
    expect(validateEnv({ ...BASE, RECONCILE_INTERVAL_MS: '', API_PORT: '  ', SPOT_FALLBACK_THRESHOLD: '' }))
      .toMatchObject({ RECONCILE_INTERVAL_MS: 60_000, API_PORT: 3000, SPOT_FALLBACK_THRESHOLD: 5 });
  });
});
