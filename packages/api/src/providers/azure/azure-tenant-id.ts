/**
 * What an Azure tenant id IS — owned by the Azure provider module, which is the thing that knows.
 *
 * The rule lived in `org/mt-onboarding/id-grammar.ts` because onboarding needed it first. That was fine while
 * onboarding was its only consumer; it stopped being fine when the event-source service started deriving an
 * account's provider from whether it carries a well-formed tenant, because an event-source service reaching into
 * an onboarding module for a cloud identity rule is the wrong dependency direction — onboarding is a FLOW, and
 * a tenant id is an Azure IDENTITY fact that outlives any flow (review, 2026-08-31).
 *
 * One implementation, one owner: onboarding now imports it from here rather than defining it, so there is still
 * exactly one grammar and no risk of two drifting.
 */

/** The canonical GUID shape Entra uses for a directory (tenant) id. */
export const AZURE_TENANT_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Whether a value is a well-formed Azure tenant id.
 *
 * Takes `unknown` on purpose: it is used at trust boundaries and against persisted documents whose declared
 * types are erased at runtime, so "it is typed string" is not evidence that it is one.
 */
export const isAzureTenantId = (v: unknown): v is string => typeof v === 'string' && AZURE_TENANT_ID.test(v);
