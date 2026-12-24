# Automatic Azure directory discovery

The application sign-in remains separate from a Microsoft cloud connection. The Azure wizard uses the application's own confidential OAuth client, never the Azure CLI or Azure Portal client identity.

## Operator configuration

Set `AZURE_INTERACTIVE_DISCOVERY_TENANT_ID` to the workforce tenant used by the registered application for personal-account discovery. This is public operator configuration. It must be a tenant GUID, not the shared Microsoft consumer tenant. The registered app must accept personal Microsoft accounts, have the interactive HTTPS callback, and request ARM delegated `user_impersonation`.

The user must be able to authorize this app in that discovery tenant. Existing membership or an appropriately configured workforce B2B self-service flow can provide that context. Setting the environment variable **does not** enable self-service signup or create guest accounts. Microsoft can still require consent or MFA, or refuse access. An app owner tenant match alone does not prove any other personal account can use it.

Microsoft documents [workforce personal-account B2B access](https://learn.microsoft.com/en-us/entra/external-id/microsoft-account) and [self-service signup](https://learn.microsoft.com/en-us/entra/external-id/self-service-sign-up-overview). Its [ARM tenant listing API](https://learn.microsoft.com/en-us/rest/api/resources/tenants/list?view=rest-resources-2022-12-01) requires an ARM access token. A `/common` identity-only token is not an ARM grant.

## Flow and state boundaries

1. A new connection starts a `/common` identity authorization with PKCE, nonce and a one-use state bound to the application user, workspace and browser session.
2. A work identity continues in its verified tenant. With discovery configured, a personal identity continues automatically in the discovery tenant. Previous directory history must not route a different Microsoft account into the first account's directory.
3. Only the HTTPS code-token exchange may supply `client_info`. The personal home `uid.utid` is retained in the server's short-lived authorization reservation and must match on each automatic continuation. Missing or changed identity fails closed. Tenant-local object IDs and email addresses are not cross-tenant identity keys.
4. The discovery ARM token reads subscriptions and directories. A real enabled subscription in that tenant is a valid resource connection. An empty discovery tenant is not published as a connection, remembered in directory history or recorded as inventory success.
5. A sole different directory continues automatically with fresh PKCE/nonce/state. Multiple complete directory results become an expiring, actor-bound selection. Its public record contains only an opaque ID, attempt ID, expiry and directory names/IDs. Selection is one use and cannot inject an unreturned tenant.
6. The resource tenant is authorized separately. The wizard then selects subscription/resource group, suggests an editable name, and saves to the common connection list. Empty or failed discovery ends with an explicit outcome; it never redirects back into an automatic cycle.

The initial ten-minute authorization deadline covers all continuations. There is no durable discovery-token store. Cancellation and logout invalidate pending or in-flight work; an acknowledged cancellation must not leave a newly published connection active. Session-only connection access keeps the existing bounded refresh behavior and eight-hour retention limit.

The advanced manual directory option remains available for deployment configuration problems and access recovery, but is not part of the normal configured flow. A prior `directory-required` URL offers the updated automatic flow instead of displaying the obsolete mandatory form.

## Verification and rollout

Keep three types of evidence separate:

- Unit/security tests exercise identity binding, state replay, cross-actor access, deadlines, cancellation races, terminal failure and resource publication.
- Browser E2E uses a real application API, database and browser with a controlled Microsoft/ARM fixture. It proves application behavior; it does not prove real Microsoft will grant a particular user access.
- Real Microsoft acceptance needs an attended sign-in/MFA/consent with this application's client, then actual resource reads. An anonymous preauthentication probe is not this acceptance test. A subscription in the discovery tenant also does not prove arbitrary other-tenant discovery.

Deploy the tested API and web images together, preserve rollback image tags and verify the public SPA asset hash and container health. Restarting the API ends its in-memory Azure authorizations, so existing users may need to reconnect. No database migration is required. To roll back, restore the saved API/web images and the prior discovery environment setting. Do not delete customer resources, existing directory users or directory history.
