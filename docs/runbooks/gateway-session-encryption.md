# Gateway session encryption

APP-CLOUD-20260926-R1 encrypts the complete `gw_sessions.session` payload. Refresh tokens, ID-token hints and pending PKCE verifiers remain server-side. AES-GCM is provided by the installed `connect-mongo` Web Crypto adapter. The envelope binds its key id and the Mongo session id; plaintext, unknown keys and authentication failures are refused.

`GATEWAY_SESSION_KEYRING_JSON` is required and is stored in `secret/idlezero-gateway`, separately from `SESSION_SECRET`. Schema: `{"activeKid":"key-id","keys":{"key-id":"base64-encoded-32-random-bytes"}}`. Keep one active write key and at most seven distinct previous read keys. Never print the value, commit it, or put it in command arguments. The Vault initializer seeds a missing field only; it must not replace an existing keyring.

## Existing sessions and rollout

The default is fail-closed: a plaintext row cannot restore a session under the new store. Sign in again to create an encrypted session; no automatic account or session deletion is performed. A deployment with existing sessions needs the explicit maintenance procedure below if session preservation is desired. None of these live actions is performed by the source change or its tests.

1. Build and test the gateway. Record the image and scope hashes. Supply the keyring through the existing scoped Vault path without exposing it.
2. Stop old gateway writers during the separately approved maintenance window. A rollback image must understand this encrypted format and possess the read keys.
3. Set `GATEWAY_SESSION_MIGRATION_URI`, `GATEWAY_SESSION_MIGRATION_DB` and the keyring through the approved secret mechanism. These are deliberately separate from the application's default Mongo settings.
4. Run `node scripts/migrate-gateway-sessions.mjs`. This is a dry-run: it validates every row and prints counts only. Any invalid row blocks apply. No source token or session id is printed.
5. Only after authorization for the concrete database and the logout-index change, run the same command with `--apply`. Updates compare the original payload and expiry, so concurrent changes are reported as conflicts, not overwritten. Expiry and session ids are preserved. If all payloads validate and there are no CAS conflicts, this also changes the `gw_kc_sessions.createdAt` TTL to **691200 seconds (eight days)** and verifies it. A failed batch may be partially applied and is safe to retry; inspect the counts. No rows are deleted.
6. Repeat dry-run until `plaintext=0`, `invalid=0`, `conflicts=0`. Start the new gateway and verify sign-in, session restore, refresh and logout using a designated test account.

The previous logout-join TTL was eight hours, although authenticated sessions can last seven days. The new eight-day retention covers the absolute session lifetime and one day of logout-delivery retries. A fresh database gets this index at startup. An existing index with a different TTL **blocks gateway startup with a migration error**; runtime never silently changes it. Dry-run reports its current and target TTL. Existing joins already expired by the old index cannot be recreated by this migration; those sessions require sign-in again if immediate backchannel coverage is needed. Have the authorized operator account perform `collMod` on `gw_kc_sessions` (plus `listIndexes`, `createIndex`, and session `find`/`update` for the migration). The regular gateway role deliberately has no `collMod` privilege. A rollback must preserve eight-day retention; reverting to the shorter TTL would restore the logout gap.

## Key rotation and rollback

First deploy readers with BOTH the old and new keys while retaining the old `activeKid`. After all gateway instances have the keyring, change `activeKid` to the new key. New writes use it immediately. The dry-run tool with `--rotate` reports older ciphertext that can be rewritten; `--rotate --apply` performs the separately authorized CAS migration. Retain old read keys until all retained sessions and rollback artifacts have been accounted for. Do not remove a key merely because the idle window elapsed: active sessions have a seven-day absolute limit.

Rollback means returning to the last compatible reader while retaining required keys. The original plaintext-only image cannot read these sessions; decrypting rows back to plaintext is not an automatic rollback. Losing a key makes its sessions unreadable and requires users to sign in again. Never delete accounts or identity links to recover a session. Collection-wide database encryption, backups, Vault recovery and Keycloak revocation are separate operational controls.

## Verification

Unit tests cover nonce randomness, key rotation, unknown/tampered ciphertext, session-id binding, plaintext refusal, store error propagation and lifetime caps. The migration tests cover dry-run, malformed-row refusal, idempotence, rotation and CAS conflicts. `gateway-session-encryption.e2e-spec.ts` checks the persisted Mongo bytes. Local tests do not prove a live Vault rollout or a real provider login.

## Disposable scoped-Vault acceptance

Build the current gateway, then run `node scripts/gateway-vault-acceptance.mjs`.
It creates a uniquely named real Vault fixture on the existing Docker bridge,
publishes only loopback port6516 (override `GATEWAY_VAULT_TEST_PORT` with a free
port6500–21099), and removes its container/private credentials afterward.
It uses no deployment credentials or existing Vault volumes. The optional first
argument names a sanitized JSON result file.

The fixture installs the exact gateway policy from `infra/vault/vault-init.sh`,
then exercises the compiled gateway loader/config/crypto. It checks own-path reads,
forbidden API/Keycloak/foreign-account reads and writes/token creation, scoped
AppRole recovery after an invalid token, missing/invalid fields, root fallback
refusal, sealed-Vault refusal, staged key rotation and compatible reader rollback.
Fresh consumer instances establish this component behavior; they do not prove a
production key rotation, a full gateway process restart or a real provider login.
For persisted session/migration behavior, use the isolated real-Mongo
`gateway-session-encryption.e2e-spec.ts` suite. Keep the production maintenance
and authorization steps above for any real secret or database change.
