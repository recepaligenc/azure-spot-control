/**
 * The DELEGATED-USER credential brand (AUTH-ARCHITECTURE §6 T4/T7, W4) — the compile-time boundary that keeps a
 * user-delegated (OBO) credential and the durable WORKLOAD credential from ever being interchangeable.
 *
 * WHY a NOMINAL brand (codex R1 [HIGH]): `AccountRefV1`'s Azure `ProviderCredentialV1` arm carries an opaque
 * `tokenCredential: unknown`, so a delegated credential wrapped as `{ provider:'azure', tokenCredential }` would
 * structurally satisfy the WORKLOAD union — the exact T7 hole §6 calls out. A phantom `unique symbol` field makes
 * `DelegatedUserCredential` a DISTINCT nominal type that a plain `TokenCredential` (or a `ProviderCredentialV1`) is
 * NOT assignable to, so it cannot be smuggled into the workload mint / the worker path via normal TypeScript. It is
 * threaded ONLY through the interactive-only seam methods (`startAsUser`/`stopAsUser`/`casOverrideTagAsUser` on
 * `PowerControlV1`), which are ABSENT from `WorkerPowerPort` — a two-part gate (method surface + type), both
 * `@ts-expect-error`-tested.
 *
 * The delegated credential is produced ONLY by `makeDelegatedUserCredential` in this file (the brand symbol is
 * un-exported) and lives only for the lifetime of one interactive request — NEVER logged, serialized, persisted, or
 * returned to the browser (§5.3). It carries the raw ARM token (used to build the @azure/identity credential) plus
 * the `onBehalfOf` identity (userId/tid/oid) for the audit `actor=user`.
 */
import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/identity';

/** Un-exported phantom brand — a plain TokenCredential / ProviderCredentialV1 is NOT assignable to the branded type. */
declare const DELEGATED_BRAND: unique symbol;

/** Who the delegated op is performed on behalf of — the audit `actor=user` + the tenant/oid binding (never guessed). */
export interface OnBehalfOf {
  userId: string;
  tid: string;
  oid: string;
}

/**
 * A user-delegated (OBO) credential — a nominal brand distinct from the workload `ProviderCredentialV1`. `startAsUser`
 * /`stopAsUser`/`casOverrideTagAsUser` accept ONLY this type and use `tokenCredential` directly as the ARM credential;
 * they do NOT route through `IdentityModelV1`/the workload union. So the user-delegated identity can never be confused
 * with the workload identity (T4), and a background/worker op can never obtain one (T7).
 */
export interface DelegatedUserCredential {
  /** Nominal brand (phantom — never read at runtime). Makes the type un-assignable from a bare TokenCredential. */
  readonly [DELEGATED_BRAND]: 'delegated-user';
  /** The user's delegated ARM token wrapped as an @azure/identity TokenCredential (what the ARM SDK consumes). */
  readonly tokenCredential: TokenCredential;
  /** Absolute expiry (epoch ms) of the delegated token. */
  readonly expiresAt: number;
  /** The user the op is performed on behalf of (audit + tenant/oid binding). */
  readonly onBehalfOf: OnBehalfOf;
}

/**
 * A minimal `TokenCredential` over an already-acquired delegated ARM bearer token. The OBO exchange (or its cache)
 * already produced the token, so `getToken` just returns it — no live acquisition, no refresh (the delegated token
 * is short-lived; on expiry the op re-exchanges via the OBO service, it does not silently refresh here). The raw
 * token is NEVER logged (§5.3).
 */
class DelegatedArmTokenCredential implements TokenCredential {
  constructor(
    private readonly token: string,
    private readonly expiresOnTimestamp: number,
  ) {}
  async getToken(_scopes: string | string[], _options?: GetTokenOptions): Promise<AccessToken> {
    return { token: this.token, expiresOnTimestamp: this.expiresOnTimestamp };
  }
}

/**
 * The ONLY sanctioned producer of a `DelegatedUserCredential` (the brand symbol is un-exported, so this is the choke
 * point). Wraps the raw delegated ARM token in a minimal TokenCredential + stamps the on-behalf-of identity. Called
 * ONLY by the interactive-only OBO service — never on the worker path.
 */
export function makeDelegatedUserCredential(input: {
  token: string;
  expiresAt: number;
  onBehalfOf: OnBehalfOf;
}): DelegatedUserCredential {
  // the brand field is phantom (declare-only, never materialized at runtime) — cast via `unknown` since the concrete
  // object intentionally lacks the compile-only brand key. This is the SINGLE sanctioned mint point.
  return {
    tokenCredential: new DelegatedArmTokenCredential(input.token, input.expiresAt),
    expiresAt: input.expiresAt,
    onBehalfOf: input.onBehalfOf,
  } as unknown as DelegatedUserCredential;
}
