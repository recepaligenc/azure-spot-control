import { z } from 'zod';
import { MAX_TIMER_DELAY_MS } from '../common/env-number';

/**
 * Strict env validation. Fails fast at boot with a readable error rather than
 * letting a missing secret surface as a confusing runtime crash later.
 */
/**
 * A numeric setting, read the way the SITE reads it (common/env-number): blank or whitespace means ABSENT — the
 * default — and the bounds are the site's own. Independent pass S-F2 (2026-09-24): `z.coerce.number()` turns '' into 0,
 * so an operator whose compose file passes `${RECONCILE_INTERVAL_MS}` with the variable unset (docker-compose.yml:197
 * has no `:-` default) got "Number must be greater than or equal to 1000" and an API that would not start — where the
 * site would simply have used 60000. S-F3: SPOT_FALLBACK_THRESHOLD had no ceiling here while its site caps at the
 * largest timer delay, so boot accepted 3e9 and the site silently used 5. Both are the same rule: ONE validity rule.
 */
const envInt = (def: number, bounds: { min?: number; max?: number } = {}) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(bounds.min ?? 1).max(bounds.max ?? MAX_TIMER_DELAY_MS).default(def),
  );

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // Bounds match the site's own envNumber rule (common/env-number) — ONE rule per setting (falsification S9).
  API_PORT: envInt(3000, { max: 65_535 }),

  // NOTE: no DATABASE_URL. The platform DB is MongoDB (MONGO_URI, validated in mongo.service.ts). Postgres/Prisma
  // was removed in the Postgres→Mongo cut-over (L4/L6). RECONCILE_INTERVAL_MS/SCHEDULE_TZ/SPOT_FALLBACK_THRESHOLD
  // are KEPT below — the multi-tenant reconcile worker + schedule/spot logic still read them.

  ADMIN_USERNAME: z.string().min(1).default('admin'),
  STOP_RUNTIME_MODE: z.enum(['legacy', 'durable-v1']).default('legacy'),
  // First boot only. Prefer ADMIN_PASSWORD_HASH (pre-computed argon2) in prod;
  // ADMIN_PASSWORD (plaintext) is hashed on first boot then ignored.
  ADMIN_PASSWORD: z.string().optional(),
  ADMIN_PASSWORD_HASH: z.string().optional(),

  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be >= 32 chars'),
  // Separate keys per primitive (no cross-primitive key reuse). Fall back to
  // SESSION_SECRET if unset, but a distinct value is recommended.
  CSRF_SECRET: z.string().min(32).optional(),
  COOKIE_SECRET: z.string().min(32).optional(),

  // Base64 32-byte key for AES-256-GCM (service-principal secrets at rest).
  SECRETS_KEY: z.string().optional(),
  EXPRESS_CLIENT_ID: z.string().optional(),
  EXPRESS_APP_CLIENT_ID: z.string().optional(),
  EXPRESS_CLIENT_SECRET: z.string().optional(),
  EXPRESS_CREDENTIAL_REF: z.string().optional(),
  EXPRESS_CODE_REDIRECT_URI: z.string().optional(),
  EXPRESS_CONSENT_REDIRECT_URI: z.string().optional(),
  EXPRESS_HANDOFF_CODE_REDIRECT_URI: z.string().optional(),

  RECONCILE_INTERVAL_MS: envInt(60_000, { min: 1000 }),
  SCHEDULE_TZ: z.string().default('Europe/London'),
  SPOT_FALLBACK_THRESHOLD: envInt(5),
  // (AZURE_CONFIG_DIR removed with the `cli` credential model — the api never reads a host `az login` config; every
  //  account authenticates with its OWN stored service-principal / WIF credential, so one customer can never reach
  //  another's Azure via a shared host identity. See mt-azure-credential.factory.ts.)
});

export type AppConfig = z.infer<typeof EnvSchema>;

/** Used by @nestjs/config `validate`. Throws (and Nest aborts) on bad env. */
export function validateEnv(raw: Record<string, unknown>): AppConfig {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
