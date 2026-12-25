# Automatic Azure connection: provider proof before rollout

The live provider experiment is still a prerequisite for claiming automatic first-time personal-account
discovery. Product source now contains a discovery phase and a verified session-to-Express transition, but
neither source changes nor controlled-provider tests prove Microsoft membership, consent or cross-tenant
discovery. The running deployment and its configuration must be checked separately.

## Runtime readiness and permission completion

The API needs the canonical `EXPRESS_CLIENT_ID`, registered code/consent/handoff redirects, the matching
`EXPRESS_CLIENT_SECRET` in Vault's `secret/idlezero-api`, encrypted credential storage and an HTTPS application URL.
Interactive connection uses its own configured OAuth client; never assume two different client IDs can share
a secret. Compose now forwards `ALLOW_LIVE_ROLE_GRANT` and defaults it to `false`. Enabling it permits an
authenticated customer to confirm a specific preview; the switch itself grants no Azure permissions.

After app login, an org administrator saves a Microsoft connection's subscription/resource group and chooses
Continue to permissions. Express obtains fresh authorization for that verified Microsoft identity, completes
tenant consent, rediscovers the selected resources and displays the role preview. An identity lacking both
role-creation and role-assignment rights uses the one-time administrator handoff. The account appears only
after confirmed Azure writes and the Mongo transaction; the initiating page refreshes it automatically.

Before rollout, retain the running API/web image IDs and the previous public configuration. Build and release
the tested pair together, verify readiness with an org-admin session, and compare served bundle hashes.
To roll back, disable new grants and restore the prior images/configuration. Retain partial-operation journals
and existing customer roles. Restarting the API ends in-memory interactive authorization and requires reconnect.

## Required test arrangement

- Use this application's own registered confidential client and its existing HTTPS interactive callback.
- Select a known workforce **bootstrap** directory. Its ID is operator configuration, never customer input.
- Use a personal Microsoft test account already able to authenticate as a B2B identity in that directory, or first configure and approve application-scoped self-service B2B signup. Signup creates a guest identity; it is not merely a UI setting.
- That same personal account must have an enabled subscription in a **different** resource directory. Do not supply that resource directory to the probe; Microsoft must return it from `/tenants`.
- The user enters their own Microsoft credentials, MFA and consent in a fresh test browser. Do not request passwords, copy cookies from an existing profile, or use Azure CLI/Portal tokens in place of this application's token.

The initial September 27 environment inspection found only one accessible tenant, which was both the application's owner directory and the screenshot's subscription directory. That arrangement cannot establish cross-tenant discovery. Reads of the self-service policy and B2B flows returned insufficient delegated permissions; their configuration is unknown, not known to be disabled.

## Public configuration

Create a local JSON file containing only:

```json
{
  "clientId": "APPLICATION-CLIENT-GUID",
  "redirectUri": "https://API-HOST/api/mt/azure-interactive/callback",
  "bootstrapTenant": "PLATFORM-WORKFORCE-TENANT-GUID"
}
```

The tools reject secret-bearing fields. The attended worker also checks the client ID and callback against the deployed API container's configuration. It loads only `AUTH_SSO_CLIENT_SECRET` from the API's scoped Vault read inside that container; root-token fallback is disabled. No secret travels to the host or browser.

## Anonymous protocol smoke

```bash
node scripts/azure-interactive-provider-smoke.mjs \
  --config /path/to/public-config.json \
  --out /path/to/new-anonymous-proof.json
```

This runs six genuine Microsoft preauthentication checks with a bootstrap directory configured. No credentials, consent, authorization-code exchange or ARM call occurs. `PREAUTH_SMOKE_COMPLETE` proves only that the sign-in forms and expected unauthenticated protocol returns were observed. The report explicitly sets automatic-discovery validation to false.

## User-attended discovery proof

Run only when the test arrangement above exists and the user is ready to sign in:

```bash
node scripts/azure-interactive-discovery-proof.mjs \
  --config /path/to/public-config.json \
  --api-container API-CONTAINER-NAME \
  --out /path/to/new-discovery-proof.json
```

The fresh headed browser opens the bootstrap OAuth request. Microsoft handles sign-in and consent. A CDP interceptor captures only the exact registered callback; a context-wide network guard blocks other browser pages/popups before their first request. The code is sent through process pipes to an isolated worker inside the API container. The deployed application's callback is never used to create a connection.

The worker validates state, PKCE-bound exchange, ID-token signature/audience/issuer/nonce/time and the exact requested tenant using the application's existing verifier and Microsoft transport. It requests `client_info=1`, the extension used by MSAL for home-account identity. The bootstrap and resource authorizations must have matching personal-account `uid`/`utid`, received directly from Microsoft's HTTPS token endpoint. Missing identity evidence or a switched account cannot pass. These identifiers remain in memory and are not included in reports.

The bootstrap token is used only to read the bounded tenant list. A different tenant must be returned before the second authorization. The resource token must then list an enabled subscription and successfully read its resource groups. Only GET requests go to ARM. No refresh credential is retained, VM is changed, role assigned, directory hint saved or product connection created. Consent itself may create an OAuth grant or an already-configured self-service guest account; the tool does not silently delete these afterward.

An empty resource-group list is a valid successful read, not proof that a VM exists or can be controlled. Only the first returned non-bootstrap directory is probed; if it has no enabled subscription, the result is inconclusive rather than a claim that the account has no Azure access.

The tool has a ten-minute deadline, handles user cancellation, suppresses ambient Playwright diagnostics and writes only fixed result categories/counts. No browser profile, trace, HAR, screenshot of credentials, raw callback, token, identifier or provider error description is saved. It refuses to overwrite existing evidence.

Reference: [Microsoft home-account semantics](https://learn.microsoft.com/en-us/dotnet/api/microsoft.identity.client.iaccount.homeaccountid), and installed MSAL `RequestParameterBuilder.addClientInfo` / `AccountEntity.generateHomeAccountId`. This proof's extra transport field does not change the production OAuth provider.

## Product implementation and final E2E gate

`provider-discovery-proven` is a feasibility result; `successfulProductE2e` remains false. The source's distinct
pending discovery phase must pass this gate before automatic first-time personal discovery is declared ready.
Platform signup configuration is a separate identity change. Never publish the bootstrap token as a customer
resource connection.

Final E2E must use the actual UI, gateway and API callback without interception: a fresh empty workspace, unknown personal account, no tenant/domain entry, resource selection, name/save, connection row, second account, and cancellation/denial/expiry paths. Confirm bootstrap metadata is absent from connected accounts and private history. Record controlled-provider security tests separately from real Microsoft acceptance. A pending or skipped live test is not a pass, and a unit fixture cannot establish provider support.
