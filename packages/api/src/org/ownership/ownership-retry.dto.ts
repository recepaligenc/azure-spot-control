import { ValidateIf, IsString, Matches, MaxLength } from 'class-validator';

export class OwnershipRetryDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(80)
  @Matches(/^[A-Za-z0-9_-]+$/)
  operationId?: string;
}
