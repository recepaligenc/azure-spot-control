import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Roles } from '../auth/roles.decorator';
import { UsersService, SafeUser } from './users.service';
import { SetRoleDto } from './dto/set-role.dto';

@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  /** All users + roles. Admin only (user management is privileged). */
  @Get()
  @Roles('admin')
  list(): Promise<SafeUser[]> {
    return this.users.list();
  }

  @Put(':id/role')
  @Roles('admin')
  setRole(@Param('id') id: string, @Body() dto: SetRoleDto, @Req() req: Request): Promise<SafeUser> {
    return this.users.setRole(id, dto.role, actorOf(req));
  }

  @Delete(':id')
  @Roles('admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string, @Req() req: Request): Promise<void> {
    return this.users.remove(id, actorOf(req));
  }
}

function actorOf(req: Request): string {
  // The CANONICAL principal's name — the same `gatewayPrincipal ? … : session` idiom roles.guard uses for the role.
  // This read `req.session.username` alone, so a gateway admin with an unrelated co-present API cookie was recorded as
  // the COOKIE's owner (or "unknown") in the audit log. Found in review of decision D14, round 4.
  const r = req as Request & { gatewayPrincipal?: boolean; authUsername?: string | null };
  const name = r.gatewayPrincipal ? r.authUsername : req.session?.username;
  return `user:${name ?? 'unknown'}`;
}
