import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AzureAuthorityHosts,
  ClientAssertionCredential,
  ManagedIdentityCredential,
  type TokenCredential,
} from '@azure/identity';
import { credentialFor, type AccountRef } from '../../azure/azure-credential';
import { expressAppCredential } from './express-app-credential';
import { CryptoService } from '../../crypto/crypto.service';
import { VaultClient } from '../../secrets/vault-client.service';
import { AccountSecretStore } from '../../secrets/account-secret.store';
import type { TrustedOrgScope } from '../trusted-org-scope';
import type { AccountDoc } from '../repos/accounts.repo';
import type { AzureWifConfigV1, WifConfigV1 } from '../../../../contracts/src/m7-onboarding';
import {
  WIF_ASSERTION_PROVIDER,
  WifCredentialError,
  type WifAssertionProvider,
} from './wif-assertion.port';

/** The WIF descriptor, once normalized off the stored account (see `resolveWif`). */
type WifDescriptor = NonNullable<AzureWifConfigV1['wif']>;
/** The runtime WIF facts resolved off the stored account: the descriptor + the RIGHT client/tenant ids to mint with. */
interface ResolvedWif {
  wif: WifDescriptor;
  clientId: string; // the app/client (application) ID that authenticates — NEVER an object id
  tenantId: string; // the customer tenant the SP lives in + where RBAC is scoped
}
const FIC_AUDIENCE = 'api://AzureADTokenExchange';
const VALID_CLOUDS: readonly WifDescriptor['cloud'][] = ['public', 'usgov', 'china'];

/**
 * Turns a STORED per-org account (encrypted creds in Mongo) into an Azure credential — the multi-account bridge
 * the reconcile worker needs. For sp-secret/sp-cert this is the ONLY place an AccountDoc's secret/cert is decrypted;
 * it then delegates to the single credential seam (`credentialFor`, §5.3) so credential construction stays in one place.
 *
 * `cli` is gone multi-tenant (host identity is meaningless). `wif` (AUTH-ARCHITECTURE §4.2, W1) is now MINTED here —
 * SECRETLESS: NOTHING is decrypted for a `wif` account (there is no secret at rest). Two topologies, selected by the
 * descriptor's `assertionSource` (§4.1): (b) `azure-uami` → a `ManagedIdentityCredential` (customer-hosted UAMI, DIRECT
 * RBAC, no FIC/exchange); (a) `k8s-oidc`/`external-oidc` → a `ClientAssertionCredential` whose assertion callback comes
 * from an injected, mockable assertion source (the runtime OIDC token — never a live call in tests). Sovereign clouds
 * (`cloud: usgov|china`) get the right `authorityHost`. `wif` is minted the SAME way whether the caller wants a raw
 * `TokenCredential` (`credentialFor`) or a secretless `AccountRef` handle (`toAccountRef`) — ONE mint point.
 * The decrypted secret (sp-* only) lives only for the credential object's lifetime and is NEVER logged (§5.3).
 */
@Injectable()
export class MtAzureCredentialFactory {
  constructor(
    private readonly crypto: CryptoService,
    // Injected as a PROVIDER (the DI lesson: NestJS ignores TS default-param values). @Optional so no module that
    // registers this factory is FORCED to also register an assertion provider — a deployment that never uses the
    // client-assertion branch (sp-only, or UAMI-only) needs no wiring. When the branch DOES need it and it is absent,
    // `mintClientAssertionCredential` throws a typed `wif-assertion-source-unavailable` (no silent secret fallback).
    @Optional()
    @Inject(WIF_ASSERTION_PROVIDER)
    private readonly assertionProvider?: WifAssertionProvider,
    // @Optional: the @Global VaultModule provides it in the real app (per-account secrets live in Vault, org-scoped);
    // a direct-construction test omits it → the factory falls back to the Mongo-encrypted (spSecretEnc) at-rest path.
    @Optional() private readonly vault?: VaultClient,
    // U1 (2026-07-26): the ONE seam for a per-account secret read. @Optional so a direct-construction test may omit
    // it; when absent the factory constructs one over the same (optional) VaultClient, so the scope check still runs.
    @Optional() secrets?: AccountSecretStore,
  ) {
    this.secrets = secrets ?? new AccountSecretStore(vault);
  }

  private readonly secrets: AccountSecretStore;

  /**
   * U1: every credential mint requires the caller's TRUSTED org scope. The account document's `orgId` is checked
   * against it as EVIDENCE and the Vault path is derived from the SCOPE — never from the document (codex). The
   * check runs before any I/O, so a misfiled document causes ZERO Vault requests.
   */
  async credentialFor(scope: TrustedOrgScope, account: AccountDoc): Promise<TokenCredential> {
    // Asserted even on the secretless branch: a wif mint for a foreign document is still a cross-company act.
    this.secrets.assertScope(scope, account);
    if (account.source === 'express-app') return expressAppCredential(account);
    if (account.source === 'wif') {
      return this.mintWifCredential(account); // secretless — no Vault/Mongo read
    }
    return credentialFor(await this.toAccountRef(scope, account));
  }

  /**
   * Map a stored AccountDoc → the AccountRef descriptor the credential seam expects.
   *  - sp-secret / sp-cert: decrypt (the ONE decrypt seam) and carry the material.
   *  - wif: SECRETLESS — mint the credential here and carry it as the opaque `tokenCredential` handle (the
   *    seam-rewire Option A pattern, `azure-credential.ts`), so EVERY caller that resolves via `toAccountRef`
   *    (the legacy hybrid paths: mt-events/mt-vmops/mt-cost/mt-governance) drives a wif account correctly with
   *    no secret ever placed on the ref. NO decrypt is called for wif.
   */
  async toAccountRef(scope: TrustedOrgScope, account: AccountDoc): Promise<AccountRef> {
    this.secrets.assertScope(scope, account); // U1 — before ANY secret read or mint
    // scopeRg rides along (codex create-box R1-M5): an RG-scoped grant must drive RG-scoped calls (placement + lists).
    const base = { subscriptionId: account.subscriptionId, tenantId: account.azureTenantId, source: 'sp' as const, scopeRg: account.scopeRg ?? null };
    if (account.source === 'express-app') return { ...base, tokenCredential: expressAppCredential(account) };
    if (account.source === 'sp-secret') {
      if (!account.spClientId) throw new Error('sp-secret account missing client id');
      // Vault is AUTHORITATIVE when configured — SYMMETRIC with create(), which writes ONLY to Vault when configured
      // (no ciphertext in Mongo). So a configured Vault NEVER silently falls back to stale Mongo ciphertext: a
      // missing/revoked Vault secret fails CLOSED (throws below). Mongo-encrypted `spSecretEnc` is the source ONLY when
      // Vault is unconfigured (a bare dev run). Either way the plaintext lives only for this credential's lifetime and
      // is NEVER logged (§5.3). [Turning Vault ON for a deployment that had Mongo-encrypted accounts is a data
      // migration: the secrets must be moved into Vault first, else those accounts fail closed — the correct posture.]
      const spSecret = this.vault?.configured
        ? await this.secrets.readField(scope, account, 'clientSecret')
        : account.spSecretEnc
          ? this.crypto.decrypt(account.spSecretEnc)
          : undefined;
      if (!spSecret) throw new Error('sp-secret account has no secret (neither in Vault nor encrypted in Mongo)');
      return { ...base, spClientId: account.spClientId, spSecret };
    }
    if (account.source === 'sp-cert') {
      if (!account.spClientId) throw new Error('sp-cert account missing client id');
      // Same Vault-authoritative rule as sp-secret above (fail-closed; Mongo ciphertext only when Vault unconfigured).
      const spCertPem = this.vault?.configured
        ? await this.secrets.readField(scope, account, 'clientCertificatePem')
        : account.spCertEnc
          ? this.crypto.decrypt(account.spCertEnc)
          : undefined;
      if (!spCertPem) throw new Error('sp-cert account has no certificate (neither in Vault nor encrypted in Mongo)');
      return { ...base, spClientId: account.spClientId, spCertPem };
    }
    if (account.source === 'wif') {
      return { ...base, tokenCredential: this.mintWifCredential(account) }; // secretless handle; no decrypt
    }
    throw new Error(`account source "${account.source}" is not supported`);
  }

  /**
   * Mint the SECRETLESS WIF credential (AUTH-ARCHITECTURE §4.2). NO decrypt is ever called for a `wif` account — a
   * missing feature flag / descriptor / assertion source is an honest typed refusal, never a fallback to a secret
   * that does not exist (design §7-W1).
   */
  private mintWifCredential(account: AccountDoc): TokenCredential {
    if (!this.wifEnabled(account)) {
      throw new WifCredentialError(
        'wif-disabled',
        'WIF mint is disabled for this account (AUTH_WIF_ENABLED off) — falling back to the sp-secret/sp-cert path is the reversible behaviour; a wif account has no secret to use.',
      );
    }
    const { wif, clientId, tenantId } = this.resolveWif(account);
    this.validateDescriptor(wif); // fail LOUD on a malformed/inconsistent descriptor (T3) before any mint
    const authorityHost = this.authorityHostFor(wif.cloud);

    if (wif.assertionSource === 'azure-uami') {
      // TOPOLOGY (b): customer-hosted UAMI with DIRECT RBAC — NO FIC, NO token exchange, NO assertion source.
      // GATED (codex-HIGH): ManagedIdentityCredential resolves via IMDS to the identity of the HOST this process runs
      // on — meaningful ONLY when the api/worker runs ON the customer's own Azure infra (a self-hosted-per-customer
      // deployment). In a VENDOR-hosted SaaS the process runs on the VENDOR's host, so IMDS would return the vendor's
      // AMBIENT host identity — exactly the host-credential class the 'cli' removal eliminated (§5.3). So it is DEFAULT
      // OFF: an account may authenticate via the host managed identity only when the deployment explicitly opts in with
      // AZURE_ALLOW_UAMI=true. Fail-closed otherwise (a typed, sanitized error — never a silent ambient-identity mint).
      if (process.env.AZURE_ALLOW_UAMI !== 'true') {
        throw new WifCredentialError(
          'wif-uami-disabled',
          "azure-uami (host managed identity, topology b) is disabled in this deployment — a vendor-hosted SaaS must not " +
            "authenticate an account via the api host's ambient IMDS identity. Use sp-secret/sp-cert or FIC/client-assertion " +
            'WIF, or set AZURE_ALLOW_UAMI=true only on a self-hosted-on-customer-Azure deployment.',
        );
      }
      return new ManagedIdentityCredential({ clientId, ...(authorityHost ? { authorityHost } : {}) });
    }
    // TOPOLOGY (a): FIC / external-OIDC (k8s-oidc, external-oidc) → a client-assertion exchange (no secret).
    return this.mintClientAssertionCredential(wif, clientId, tenantId, authorityHost);
  }

  /**
   * TOPOLOGY (a) — build a `ClientAssertionCredential` (@azure/identity 4.4.1). SECRETLESS: the credential presents
   * the runtime OIDC token from the injected, mockable assertion source; Entra validates it against the FIC
   * `{issuer, subject, audience}` at exchange time (§3a step 6). The assertion callback is async + re-invoked on
   * every refresh, so the workload token stays durable with no stored secret.
   */
  private mintClientAssertionCredential(
    wif: WifDescriptor,
    clientId: string,
    tenantId: string,
    authorityHost: string | undefined,
  ): TokenCredential {
    if (!this.assertionProvider) {
      // The branch that needs the runtime OIDC token has no source wired — refuse honestly, never a secret fallback.
      throw new WifCredentialError(
        'wif-assertion-source-unavailable',
        `wif account (${wif.assertionSource}) has no assertion source wired — cannot mint a client-assertion credential.`,
      );
    }
    const getAssertion = this.assertionProvider.getAssertion(wif);
    return new ClientAssertionCredential(
      tenantId,
      clientId,
      getAssertion,
      authorityHost ? { authorityHost } : undefined,
    );
  }

  /**
   * Normalize the stored `wifConfig` → the descriptor + the RIGHT ids to mint with. Onboarding stores the CANONICAL
   * `WifConfigV1` wrapper `{ provider:'azure', azure: AzureWifConfigV1 }` (`mt-onboarding.service.ts:417`); a direct
   * `AzureWifConfigV1` (no wrapper) is also accepted for forward-compat.
   *  - `clientId` = the app/CLIENT (application) ID that authenticates. It is `AzureWifConfigV1.spClientId` (the
   *    AccountDoc column when set, else the wrapped `azure.spClientId`) — NEVER `homeAppObjectId` (an OBJECT id, which
   *    Entra rejects as a clientId at exchange). Missing everywhere ⇒ a typed refusal.
   *  - `tenantId` = the customer tenant (`azure.azureTenantId`, else the AccountDoc column).
   */
  private resolveWif(account: AccountDoc): ResolvedWif {
    const incomplete = (m: string): never => {
      throw new WifCredentialError('wif-descriptor-incomplete', m);
    };
    const cfg = account.wifConfig as (WifConfigV1 & { wif?: WifDescriptor }) | AzureWifConfigV1 | undefined;
    // wrapped form: { provider:'azure', azure: { spClientId, azureTenantId, wif } }
    const azure =
      cfg && 'provider' in cfg && cfg.provider === 'azure' ? cfg.azure : (cfg as AzureWifConfigV1 | undefined);
    const wif = azure?.wif;
    if (!wif) {
      incomplete('wif account is missing its runtime WIF descriptor (AUTH-ARCHITECTURE §4.1) — cannot mint a credential.');
    }
    const clientId = account.spClientId ?? azure!.spClientId; // the CLIENT id, never an object id
    if (!clientId) incomplete('wif account is missing the app client id (spClientId) — cannot mint a credential.');
    const tenantId = azure!.azureTenantId ?? account.azureTenantId;
    if (!tenantId) incomplete('wif account is missing the azure tenant id — cannot mint a credential.');
    return { wif: wif!, clientId: clientId!, tenantId: tenantId! };
  }

  /**
   * Validate the descriptor's invariants BEFORE minting (T3 — audience/issuer/subject confusion). A malformed or
   * self-inconsistent descriptor is a loud typed refusal, never a best-effort mint against the wrong trust shape.
   */
  private validateDescriptor(wif: WifDescriptor): void {
    const bad = (m: string): never => {
      throw new WifCredentialError('wif-descriptor-incomplete', m);
    };
    if (!['azure-uami', 'k8s-oidc', 'external-oidc'].includes(wif.assertionSource)) {
      bad(`wif descriptor has an unknown assertionSource`);
    }
    // `cloud` must be an EXPLICIT known sovereign value — an unknown/missing cloud must NOT silently mint against
    // public (a sovereign-cloud correctness + isolation bug for usgov/china); reject it loudly instead.
    if (!VALID_CLOUDS.includes(wif.cloud)) {
      bad(`wif descriptor has an unknown cloud "${String(wif.cloud)}" (expected public|usgov|china)`);
    }
    if (wif.assertionSource === 'azure-uami') {
      if (wif.federatedCredential) bad('azure-uami (topology b) must NOT carry a federatedCredential (no FIC/exchange)');
      return;
    }
    // client-assertion branch (topology a) REQUIRES a well-formed FIC block
    const fic = wif.federatedCredential;
    if (!fic) bad(`wif descriptor (${wif.assertionSource}) is missing the federatedCredential (FIC) block`);
    else {
      if (!fic.issuer || !fic.subject) bad('federatedCredential is missing issuer/subject');
      if (fic.audience !== FIC_AUDIENCE) bad(`federatedCredential audience must be '${FIC_AUDIENCE}'`);
    }
  }

  /** Map the sovereign cloud to its Entra authority host; public → undefined (the SDK default). */
  private authorityHostFor(cloud: WifDescriptor['cloud']): string | undefined {
    if (cloud === 'usgov') return AzureAuthorityHosts.AzureGovernment;
    if (cloud === 'china') return AzureAuthorityHosts.AzureChina;
    return undefined; // 'public'
  }

  /**
   * The reversible feature flag (design §7-W1): global `AUTH_WIF_ENABLED` (default ON — the descriptor's presence
   * already gates a runnable mint) with a PER-ACCOUNT override so a single account can fall back to sp-secret/sp-cert
   * with no behaviour change for the rest. Off ⇒ a `wif-disabled` typed error (the caller does the reversible
   * fallback), never a silent secret use.
   */
  private wifEnabled(account: AccountDoc): boolean {
    const perAccount = (account.wifConfig as { wifEnabled?: boolean } | undefined)?.wifEnabled;
    if (perAccount === false) return false;
    if (perAccount === true) return true;
    const global = process.env.AUTH_WIF_ENABLED;
    if (global === undefined) return true; // default ON when the descriptor exists
    return global !== '0' && global.toLowerCase() !== 'false';
  }
}
