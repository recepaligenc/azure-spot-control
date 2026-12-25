import { NEW_CONNECTION_GENERATION, OWNERSHIP_NAMES } from '../src/azure/ownership-names';

/**
 * The names a connection made THROUGH THE APP gets now. A suite that connects through the API marks its stand-in machines
 * with these, so it follows the product's setting. A suite that must cover an older connection creates it with `1` instead.
 */
export const NAMES = OWNERSHIP_NAMES[NEW_CONNECTION_GENERATION];
/** A well-formed code of a connection that is not in the suite. */
export const strangerCode = (hex: string): string => (NEW_CONNECTION_GENERATION === 2 ? 'i' : 'n') + hex.repeat(24);
