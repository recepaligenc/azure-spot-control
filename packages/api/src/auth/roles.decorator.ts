import { SetMetadata } from '@nestjs/common';

export const ROLES_KEY = 'roles';

/**
 * Restrict a route to the listed roles. Enforced by RolesGuard against the
 * authenticated session's role. No decorator = any authenticated user (the
 * SessionAuthGuard still applies). See global §5.2 — authorization is checked
 * server-side, never assumed from the UI.
 */
export const Roles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);
