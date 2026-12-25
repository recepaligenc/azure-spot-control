/**
 * Thin adapter over the SHARED @idlezero/vault-boot token resolver (§1.4 one engine — extracted 2026-07-19,
 * design/VAULT-SENSITIVE-KEYS-PLAN.md §4). The api KEEPS the ROOT_TOKEN fallback for legacy creds files
 * written before the scoped AppRole existed; NEW consumers (gateway) never enable it.
 */
// VALUE import stays RELATIVE (repo convention — a bare "@idlezero/…" require would resolve to the package's
// TS source at runtime inside the container; only type imports may use the package name).
import { appRoleLogin as sharedAppRoleLogin, readAppRoleCreds, resolveToken as sharedResolveToken } from '../../../vault-boot/src/index';

export { readAppRoleCreds };

export function resolveToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return sharedResolveToken(env, { allowRootFallback: true });
}

export const appRoleLogin = sharedAppRoleLogin;
