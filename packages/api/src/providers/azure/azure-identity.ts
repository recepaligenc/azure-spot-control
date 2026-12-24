/**
 * The Azure IdentityModel adapter — the Azure realization of the shared `IdentityModelV1` seam. ADDITIVE & thin: it
 * DELEGATES to the EXISTING `MtAzureCredentialFactory` (the ONLY place a stored AccountDoc's secret/cert is decrypted
 * — §5.3), which is unchanged. It mints a `ProviderCredentialV1` carrying a USABLE `@azure/identity` TokenCredential
 * (NOT a phantom marker — codex F2); that credential is what the existing `ComputeManagementClient` already consumes.
 *
 * SYNC → ASYNC (the documented adaptation): the seam is async (AWS/GCP mint via an STS/WIF round-trip), but the Azure
 * factory's `credentialFor(AccountDoc) → TokenCredential` is SYNCHRONOUS — so the adapter wraps it in a resolved
 * Promise, never inventing an extra round-trip. The seam's non-secret `AccountRefV1` carries NO encrypted material, so
 * the adapter resolves it to the STORED `AccountDoc` (via an injected resolver) and hands THAT to the factory, keeping
 * decryption in the one existing seam. The TokenCredential / any secret material is NEVER logged or returned raw (§5.3).
 */
import { Injectable, Optional } from '@nestjs/common';
import type { TokenCredential } from '@azure/identity';
import type { AccountRefV1, IdentityModelV1, ProviderCredentialV1 } from '../provider-seam';
import type { AccountDoc } from '../../org/repos/accounts.repo';
import { WifCredentialError } from '../../org/mt-reconcile/wif-assertion.port';
import type { TrustedOrgScope } from '../../org/trusted-org-scope';

/** The narrow surface of the existing MtAzureCredentialFactory this adapter delegates to (§3.6 named seam). ASYNC:
 *  a per-account secret may live in Vault (org+user-scoped), so the mint can be an async read (Mongo-decrypt is sync
 *  but returned in a resolved Promise). The seam's `credentialFor` already awaits this. */
export interface AzureCredentialFactoryPort {
  credentialFor(scope: TrustedOrgScope, account: AccountDoc): Promise<TokenCredential>;
}

/** Resolve the seam's non-secret `AccountRefV1` to the STORED, encrypted `AccountDoc` the factory decrypts. Returns
 *  null when no stored account matches the ref (→ a refused mint; never an unscoped credential). MAY be async: the
 *  real rewire wiring is the accounts-repo Mongo lookup (a Promise), while tests inject a sync fixture — both satisfy
 *  this signature, and `credentialFor` awaits it (so the later wiring needs no signature change). */
export type AccountDocResolver = (acct: AccountRefV1) => AccountDoc | null | Promise<AccountDoc | null>;

/** A typed identity error carrying a SAFE message — never the raw secret/SDK/MSAL text (which can echo creds; §5.3). */
export class AzureIdentityError extends Error {
  constructor(safeMessage: string) {
    super(safeMessage);
    this.name = 'AzureIdentityError';
  }
}

@Injectable()
export class AzureIdentityModel implements IdentityModelV1 {
  /**
   * @param factory the EXISTING MtAzureCredentialFactory (the single decrypt seam). Optional default throws loudly so
   *        an unwired model never silently mints. @Optional per the ctor-default DI rule.
   * @param resolveAccountDoc maps the seam's `AccountRefV1` → the stored `AccountDoc` (the encrypted-cred record). A
   *        real wiring injects the accounts repo lookup; tests inject a fixture. Optional default refuses (no mint).
   */
  constructor(
    @Optional()
    private readonly factory: AzureCredentialFactoryPort = {
      credentialFor: () => {
        throw new AzureIdentityError('MtAzureCredentialFactory not wired (inject it; live = GATE-D)');
      },
    },
    @Optional()
    private readonly resolveAccountDoc: AccountDocResolver = () => null,
    /**
     * U1 (2026-07-26): the TRUSTED org scope this seam instance is bound to. `forContext(ctx)` already binds a
     * ctx-scoped `resolveAccountDoc`; before this parameter existed the proof was DISCARDED at the factory call,
     * so the Vault path was derived from the resolved document instead of the server-resolved context (codex).
     * Optional so a direct-construction test may omit it — the factory then still refuses, because it requires one.
     */
    @Optional()
    private readonly scope?: TrustedOrgScope,
  ) {}

  async credentialFor(acct: AccountRefV1): Promise<ProviderCredentialV1> {
    if (acct.provider !== 'azure') {
      throw new AzureIdentityError('AzureIdentityModel can only mint for an Azure account');
    }
    // resolve the non-secret ref → the stored encrypted account; no record ⇒ no mint (never an unscoped credential).
    // `await` accepts BOTH a sync fixture (tests) and the real async accounts-repo lookup (the rewire wiring).
    const doc = await this.resolveAccountDoc(acct);
    if (!doc) {
      throw new AzureIdentityError('No stored Azure account resolves for this credential request');
    }
    let tokenCredential: TokenCredential;
    try {
      // the factory decrypts-from-Mongo (sync) OR reads the per-account secret from Vault (async) + builds the
      // @azure/identity credential — awaited here (a WIF account resolves secretlessly).
      if (!this.scope) {
        // Fail CLOSED: an unbound seam must never mint. A missing scope is a wiring bug, not a reason to fall back
        // to deriving the org from the document (which is exactly the confused-deputy chain U1 closes).
        throw new AzureIdentityError('credential mint requires a context-bound org scope');
      }
      tokenCredential = await this.factory.credentialFor(this.scope, doc);
    } catch (err) {
      // an already-safe typed error (e.g. the not-wired guard, or a WIF refusal) is surfaced as-is — both carry a
      // SANITIZED message + a typed code (§5.3), so the honest WIF reason (wif-disabled / -incomplete / -unavailable)
      // reaches the caller instead of being flattened to a generic string.
      if (err instanceof AzureIdentityError || err instanceof WifCredentialError) throw err;
      // NEVER echo the raw secret/SDK/MSAL detail (it can carry credential fragments — §5.3); surface a safe message.
      throw new AzureIdentityError('Azure credential construction failed');
    }
    return {
      provider: 'azure',
      tokenCredential, // a USABLE @azure/identity TokenCredential — lives only here; never logged or returned raw
      expiresAt: acct.secretExpiresAt ?? null, // the M6 expiry gate (an expired credential cannot wake)
      // Derived from the resolved record, never the caller's identity hints. Rotations cannot reuse old results.
      cacheIdentity: JSON.stringify([doc.orgId, doc._id, doc.credentialGeneration ?? null, doc.source,
        doc.azureTenantId, doc.subscriptionId, doc.spClientId ?? doc.expressCredential?.clientId ?? null]),
    };
  }

  /**
   * Cheap session health probe (BLOCKER, seam-rewire-DESIGN §2.2) — "try to mint, catch", folded behind the seam so
   * the worker can fail a whole account fast on a dead session. It NEVER throws and NEVER returns the credential; on
   * failure it returns a SANITIZED reason only (the typed AzureIdentityError message is already secret-free; an
   * unexpected error is reduced to a generic reason so no raw SDK/MSAL text — which can echo credential material —
   * ever leaks, §5.3).
   */
  async checkSession(acct: AccountRefV1): Promise<{ ok: boolean; reason?: string }> {
    try {
      await this.credentialFor(acct);
      return { ok: true };
    } catch (err) {
      // Both AzureIdentityError and WifCredentialError carry a SANITIZED, secret-free message (§5.3), so the honest
      // WIF reason (wif-disabled / -descriptor-incomplete / -assertion-source-unavailable) survives the probe; any
      // other (unexpected) error is reduced to a generic reason so no raw SDK/MSAL text leaks.
      const reason =
        err instanceof AzureIdentityError || err instanceof WifCredentialError
          ? err.message
          : 'Azure session check failed';
      return { ok: false, reason };
    }
  }
}
