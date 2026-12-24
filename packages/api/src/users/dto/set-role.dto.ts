import { IsIn } from 'class-validator';
import { ROLES } from '../../auth/roles.constant';

export class SetRoleDto {
  // Whitelist against the closed role set at the edge (§5.1) — the service
  // re-checks too (defense in depth for non-HTTP callers).
  @IsIn([...ROLES])
  role!: string;
}
