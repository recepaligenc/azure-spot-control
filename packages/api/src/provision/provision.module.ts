import { Module } from '@nestjs/common';
import { ProvisionController } from './provision.controller';

@Module({
  controllers: [ProvisionController],
})
export class ProvisionModule {}
