/** The template name grammar (design §3.1): `^[a-z0-9-]{1,64}$`, unique per org compared lower-cased. */
export const TEMPLATE_NAME_RE = /^[a-z0-9-]{1,64}$/;

/** A request id is a UUID (design §3.1 `requestId (UUID)`); the template save journal uses the same grammar. */
export const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The precise problem with a template name, or null. */
export function templateNameError(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'name must be text';
  if (!TEMPLATE_NAME_RE.test(raw)) return 'name must be 1–64 characters: lowercase letters, digits and hyphens only';
  return null;
}

export const nameKey = (name: string): string => name.toLowerCase();
