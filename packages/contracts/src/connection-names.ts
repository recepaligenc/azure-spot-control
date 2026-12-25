/**
 * Which set of names the product gives something new, and how the screens spell the names (OSS-P2-005 step 2).
 *
 * Generation 1 is the names the product had before it was renamed; generation 2 is the IdleZero names. A connection or
 * domain keeps the generation it was made with, because its marks and records already exist at the customer's side. The
 * API and the web app both read the two settings here, so a screen can never announce a name the API does not write.
 *
 * The API's own tables (`packages/api/src/azure/ownership-names.ts`, `packages/api/src/org/mt-domains/challenge.ts`)
 * stay the authority on what is written; `ownership-names.spec.ts` compares the spellings below with them.
 */
export type NameGeneration = 1 | 2;

/** The generation of a connection made now. The API still needs its guard's permission before it writes generation 2. */
export const NEW_CONNECTION_GENERATION: NameGeneration = 2;
/** The generation of a domain registered now. */
export const NEW_DOMAIN_GENERATION: NameGeneration = 2;

export interface ConnectionScreenNames {
  /** The mark on every machine this connection manages, as `key=value`. */
  readonly managedTag: string;
  /** The key of the tag that holds the owning connection's code. */
  readonly ownerTag: 'spotOrg' | 'idlezeroOrg';
  /** Suggested name for an app registration a customer makes by hand; any name works. */
  readonly guideApp: string;
  /** The AWS role a customer makes by hand, and the prefix of the other names in the setup guide. */
  readonly guideAwsRole: string;
  readonly guidePrefix: string;
}

export const CONNECTION_SCREEN_NAMES: Readonly<Record<NameGeneration, ConnectionScreenNames>> = {
  1: { managedTag: 'managedBy=spot-gatekeeper', ownerTag: 'spotOrg', guideApp: 'spot-gatekeeper', guideAwsRole: 'spot-gatekeeper-role', guidePrefix: 'spot-' },
  2: { managedTag: 'managedBy=idlezero', ownerTag: 'idlezeroOrg', guideApp: 'idlezero', guideAwsRole: 'idlezero-role', guidePrefix: 'idlezero-' },
};

export const DOMAIN_SCREEN_NAMES: Readonly<Record<NameGeneration, { readonly verify: string; readonly value: string }>> = {
  1: { verify: '_spot-verify', value: 'spot-verify=' },
  2: { verify: '_idlezero-verify', value: 'idlezero-verify=' },
};
