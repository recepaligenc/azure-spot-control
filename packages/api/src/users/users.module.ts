import { Global, Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UserStore } from './user-store.service';
import { UsersController } from './users.controller';

/**
 * Platform users (MongoDB-backed). @Global so UserStore is available wherever the global SessionAuthGuard is
 * re-instantiated via @UseGuards (every org/billing module) — the guard resolves UserStore from the global
 * container rather than each module re-importing UsersModule.
 */
@Global()
@Module({
  controllers: [UsersController],
  providers: [UsersService, UserStore],
  exports: [UsersService, UserStore],
})
export class UsersModule {}
