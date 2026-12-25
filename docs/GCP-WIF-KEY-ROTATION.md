# Google Cloud workload signing key rotation

This runbook covers the application-owned ES256 signer used **after application login** to connect a customer Google Cloud project. It does not change application authentication, the gateway context key or Microsoft credentials. The implementation supports overlapping keys and per-connection verification. It does not perform customer IAM changes automatically.

## Identity and trust

Each connection retains its own `gcp.signingKey` (`kid`, RFC 7638 public-key thumbprint, verification timestamp and source). A new connection uses the configured `defaultKid`; changing that default never repins an existing connection. A normal inventory request can sign only with its recorded key and exact public-key thumbprint. Missing private material or a reused kid with different key material fails closed and appears as `signing-key-unavailable`.

The customer Terraform provider configuration contains the complete public JWKS in `jwks_json`. There is no public discovery or JWKS endpoint in this deployment. Google supports uploading a JWKS instead of serving discovery metadata; uploading a new set **replaces** the prior set, so an overlap update must contain both old and new public keys. The Google limit is eight keys. The authenticated setup and signing-key API responses use `Cache-Control: private, no-store`. [Google federation setup](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-providers)

```mermaid
sequenceDiagram
  participant O as Platform operator
  participant A as Application
  participant C as Customer administrator
  participant G as Google STS and APIs
  O->>A: Load old + new signing keys; keep old default
  A->>C: Download full public JWKS setup
  C->>G: Apply old + new uploaded JWKS
  C->>A: Verify chosen replacement, generation and public digest
  A->>G: Candidate JWT → STS → service account → project → inventory
  G-->>A: Complete scoped inventory
  A->>A: Recheck membership/config; CAS connection pin
  A-->>C: Verified key and current connection
```

## Configuration and boot precedence

Set `GCP_WIF_ISSUER` to the same HTTPS issuer already bound into existing connections. Issuer changes require a separate reconnect/migration. `GCP_WIF_SIGNING_KEYRING_JSON` is a secret, not a public artifact:

```json
{
  "v": 1,
  "defaultKid": "key-2026-09",
  "legacyKid": "key-2026-09",
  "keys": [
    { "kid": "key-2026-09", "privateKeyPem": "<old PKCS8 EC P-256 private PEM>" },
    { "kid": "key-2026-10", "privateKeyPem": "<new PKCS8 EC P-256 private PEM>" }
  ]
}
```

The placeholders above are not valid keys. Generate and manage keys using the approved secret-management procedure, separately from gateway or Entra keys. Do not paste private keys into logs, tickets, CLI command arguments or downloaded customer setup. The parser accepts one to eight unique P-256 keys, bounded JSON and PEM sizes, unique safe kids and unique public material. Private keys must be PKCS8; SEC1, RSA, other curves, malformed/noncanonical public coordinates, unknown fields and private JWK fields are rejected. The selected default and optional legacy key must have private material. Reuse of the configured gateway public key is rejected.

A retained public-only entry has the shape `{"kid":"old-key","publicJwk":{"kty":"EC","crv":"P-256","x":"<canonical coordinate>","y":"<canonical coordinate>"}}`. It is published but cannot sign or be selected as default/legacy. Making a still-referenced key public-only breaks that connection; it is not a migration.

When canonical JSON is absent, `GCP_WIF_KEY_ID` plus `GCP_WIF_SIGNING_KEY_PEM` remain a compatible single-key configuration. If legacy variables are kept alongside canonical JSON, they must exactly match its `legacyKid` and public fingerprint. Invalid or explicitly empty canonical JSON never falls back to a legacy secret.

The API boot loader reads the optional PEM/JSON secrets from the `idlezero-api` Vault secret. A process environment variable that is **defined, even as an empty string**, overrides Vault. Issuer and legacy kid come from the process environment. Vault updates do not reload a running API. Restart/recreate every relevant replica through the normal release procedure and compare safe public metadata; never assume a Vault read describes the live process configuration. No deployment or secret update is performed by this runbook's implementation tests.

## Migration of historical records

An absent or null signing-key pin can be bound once using the explicitly configured `legacyKid`, guarded by connection generation and the existing issuer. That binding increments the generation. It records compatibility with the old identity, not proof that Google trusts it; successful complete verification stamps the verified timestamp.

Do not set `legacyKid` to a convenient new key for unknown historical records. If the old identity is unknown, omit `legacyKid`. Normal inventory then fails closed. An administrator can still download the setup, obtain signing-key metadata and explicitly verify a chosen replacement. Only a complete STS/impersonation/project/inventory chain can CAS an unbound record to that replacement. A failed or partial attempt leaves the historical pin absent.

## Publish, prove and promote

1. Add a fresh, never-reused kid/private key while retaining every referenced old private key. Keep the old default during initial overlap rollout. All replicas serving the same connections must have compatible issuer, public digest and private-key availability.
2. Download the connection's current setup. Apply it in the **original dedicated Terraform state/directory** for that connection. Do not create a parallel provider/pool or replace its subject, audience or project identity. Verify the generated plan retains both public keys; applying an uploaded JWKS replaces the complete set.
3. In the application, select **Rotate signing key**, acknowledge applying the full setup, then verify the selected replacement. The server binds the request to the connection generation and exact public-set digest. It signs with the candidate, uses the ordinary Google exchange and inventory path, rechecks current organization/admin authority and configuration, then atomically compares and swaps the pin. Partial inventory does not permit promotion. Merely waiting or acknowledging the UI checkbox never proves provider trust.
4. Repeat per connection. Suspended organizations cannot use the authenticated promotion route: retain their referenced keys until separately authorized reactivation/customer migration or intentional disconnect and customer trust revocation resolves the reference. Do not bypass the suspension guard. Changing `defaultKid` affects only subsequently created connections. A candidate check does not change the old pin/status on precommit failure. Concurrent promotion/disconnect uses generation CAS; stale results cannot reconnect a disconnected record.
5. Reload after any `signing-key-result-unknown` response. A database write may have committed before its acknowledgement was lost; this response does **not** claim rollback. The UI refreshes the connection. A same-key retry after confirmed success keeps its generation and successful audit identity stable. Separate failed attempts retain separate audit IDs.

The service enforces authorization before and after provider I/O; it cannot atomically serialize a membership change in a separate registry collection with every remote Google request. Provider credentials already issued before revocation have their own lifetime. Audit delivery is best effort; durable connection state and timestamps remain authoritative if delivery fails.

## Retirement and rollback

Use `scripts/cloud-release-preflight.mjs` with the explicit API/gateway/web container arguments documented in the release runbook. It reuses this application's compiled parser and performs a bounded, read-only global scan across registered and physical cloud-connection collections, including suspended and orphan namespaces. Inspect pin references, unbound/unknown records, thumbprint mismatches, missing private keys and scan completeness. A missing parser, partial scan, unknown record or configuration mismatch is a **hold**, not retirement approval. A report is point-in-time evidence only and always leaves `releaseReady` false.

Before retiring a key, freeze connection creation/migration writers or drain **all** relevant API replicas, reconcile every historical/unbound reference, and repeat the global scan. Confirm no non-disconnected connection still depends on the key and no replica can mint it. A disconnected application record does not itself revoke the customer's Google trust. Remove old private material only after this operator-controlled check; first retaining its public key gives already-issued assertions their verification overlap. Then update each customer's uploaded JWKS to the intended retained set. Do not reuse a retired kid for different material.

Assertions minted by this implementation expire after 120 seconds. Google STS tokens have their own expiry tied to the input assertion, and the impersonated service-account access token has a separate lifetime. The application requests 900 seconds and rejects expiry responses beyond its 900-second request plus a 60-second response/clock allowance. These bounds are **not** immediate revocation. There is no verified universal uploaded-JWKS propagation delay or clock-skew grace in this repository: wait for the last possible mint plus assertion validity and an operator-approved clock/propagation margin, and consider separately issued Google tokens when deciding the retirement window. Timers alone never prove that every customer uploaded the new set. [Google STS customer federation](https://docs.cloud.google.com/iam/docs/use-workload-identity-federation-to-let-customers-access-their-cloud-resources), [service-account access tokens](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken)

Before old keys are removed, rollback can restore the compatible keyring and explicitly verify/promote a connection back to the retained old key. Do not blindly downgrade to a single-key binary after any connection has moved: retain all pinned private/public material and use a version that understands pins. After retirement, restoring the original secret and customer public trust is a separate operator action, followed by explicit verification. If material is lost, keep the connection unavailable and use the explicit new-key recovery path.

## Verification and operational limits

Unit tests cover strict parser rejection, public-only retention, legacy compatibility, deterministic public digest, per-connection signing, expiry, immutable signing snapshots, distinct failure events and ambiguous Mongo acknowledgement. HTTP/Mongo integration tests use real JWT signatures, a simulated independently uploaded Google trust set and the production token/transport chain. They cover old-only trust, successful union upload, stale previews, CSRF/roles/tenancy, legacy/unbound recovery, partial results, disconnect and membership changes, replica races and a lost acknowledgement **after a real Mongo commit**. Fake Google responses are local test boundaries; they do not establish live IAM propagation or production readiness.

Live provider verification, customer Terraform application, Vault rollout, global writer drain and retirement remain operator rollout work. No automatic key retirement or global switch based on a timer is implemented. The owner waived Claude review for this remediation; local supplemental checks do not establish cross-model agreement.
