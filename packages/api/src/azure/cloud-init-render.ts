import { CLOUD_INIT_TEMPLATE } from './cloud-init-template';

/**
 * Render the cloud-init for an app-created box and return it base64-encoded for `osProfile.customData`.
 * Parity with provision/create-vm.sh: ONLY `${PROJECT}` and `${ADMIN_USER}` are substituted (envsubst with an
 * explicit variable list), so the embedded bash (`$dir`, `$(date …)`) is left untouched. Both values land inside the
 * YAML, so they are bounded at this boundary (§5.1): the project only ever reaches a YAML comment line, so an unusable
 * value is REPLACED by a safe label rather than refusing the create (review P-1: a refusal here would land after the
 * NIC and public IP exist); the admin user reaches `usermod`, so it is validated and a bad one is refused — it is a
 * product constant, never user input. The substitution uses a function replacer in one pass, so `$&`-style patterns
 * and a value that itself contains a placeholder can never be re-expanded (review P-9). Azure caps customData at
 * 64 KiB of base64; the template is far below it, and the check is kept so a future edit cannot silently produce a VM
 * that boots without its configuration.
 */
export const PROJECT_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
export const CUSTOM_DATA_MAX_BASE64 = 64 * 1024;
export const PROJECT_LABEL_FALLBACK = 'box';

export class CloudInitRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudInitRenderError';
  }
}

/** The first candidate that is a safe comment label, else 'box' — never throws (the label is informational only). */
export function projectLabel(...candidates: (string | null | undefined)[]): string {
  return candidates.find((c): c is string => typeof c === 'string' && PROJECT_LABEL_RE.test(c)) ?? PROJECT_LABEL_FALLBACK;
}

export function renderCloudInit(input: { project: string; adminUser: string }): string {
  if (!USER_RE.test(input.adminUser)) throw new CloudInitRenderError('cloud-init: adminUser must be a POSIX user name');
  const values: Record<string, string> = { PROJECT: projectLabel(input.project), ADMIN_USER: input.adminUser };
  const rendered = CLOUD_INIT_TEMPLATE.replace(/\$\{(PROJECT|ADMIN_USER)\}/g, (_m, key: string) => values[key]);
  const b64 = Buffer.from(rendered, 'utf8').toString('base64');
  if (b64.length > CUSTOM_DATA_MAX_BASE64) throw new CloudInitRenderError("cloud-init: rendered customData exceeds Azure's 64 KiB limit");
  return b64;
}
