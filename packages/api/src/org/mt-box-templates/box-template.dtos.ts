import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsIn, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { REQUEST_ID_RE, TEMPLATE_NAME_RE } from './template-name';

/**
 * REQ-BOX-TEMPLATE request bodies, class-validator style (`ValidationPipe({whitelist, forbidNonWhitelisted})` is global,
 * so EVERY accepted field must be declared here — an undeclared one is a 400). The two `*FieldsDto` base classes are the
 * additive optional fields of `CreateBoxRequestV1` and `DeleteBoxInputV1`; the create and delete DTOs `extend` them
 * (class-validator metadata is inherited), so the grammar is written once.
 */

/** ids a client may name: bounded and shell/NoSQL-inert. */
export const SAFE_ID = /^[A-Za-z0-9._:/@-]{1,512}$/;
export const TEMPLATE_ID_RE = /^tpl[a-f0-9]{24}$/;
export const VERSION_ID_RE = /^tv[a-f0-9]{24}$/;
export const KEY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ARM_ID_RE = /^\/subscriptions\/[^/]{1,80}\/resourceGroups\/[^/]{1,90}\/providers\/Microsoft\.Compute\/disks\/[^/]{1,80}$/i;

export class CreateFromTemplateDto {
  @IsString() @Matches(TEMPLATE_ID_RE) templateId!: string;
  @IsString() @Matches(VERSION_ID_RE) versionId!: string;
}

export class DeleteTemplateReceiptDto {
  @IsString() @Matches(TEMPLATE_ID_RE) templateId!: string;
}

export class DeleteDataDiskIdDto {
  @IsString() @MaxLength(512) @Matches(ARM_ID_RE, { message: 'id must be a managed-disk resource id' }) id!: string;
  @IsString() @MinLength(1) @MaxLength(64) instanceId!: string;
}

/** `requestId` + `fromTemplate` of `CreateBoxRequestV1`. */
export class CreateAttemptFieldsDto {
  @IsOptional() @IsString() @Matches(REQUEST_ID_RE, { message: 'requestId must be a UUID' }) requestId?: string;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => CreateFromTemplateDto) fromTemplate?: CreateFromTemplateDto;
}

/** `templateReceipt` + `dataDiskIds` of `DeleteBoxInputV1`. */
export class DeleteTemplateFieldsDto {
  @IsOptional() @IsObject() @ValidateNested() @Type(() => DeleteTemplateReceiptDto) templateReceipt?: DeleteTemplateReceiptDto;
  @IsOptional() @IsArray() @ArrayMaxSize(16) @ValidateNested({ each: true }) @Type(() => DeleteDataDiskIdDto) dataDiskIds?: DeleteDataDiskIdDto[];
}

export class TemplateSshKeyDto {
  @IsIn(['saved', 'none']) kind!: 'saved' | 'none';
  @ValidateIf((o: TemplateSshKeyDto) => o.kind === 'saved') @IsString() @Matches(KEY_ID_RE) keyId?: string;
}

/** `POST mt/box-templates` — `CreateBoxTemplateRequestV1`. */
export class CreateBoxTemplateDto {
  @IsString() @Matches(SAFE_ID, { message: 'boxId is not a valid id' }) boxId!: string;
  @IsString() @MaxLength(64) @Matches(TEMPLATE_NAME_RE, { message: 'name must be 1–64 characters: lowercase letters, digits and hyphens only' }) name!: string;
  @IsString() @Matches(REQUEST_ID_RE, { message: 'requestId must be a UUID' }) requestId!: string;
  @IsIn(['delete', 'keep', 'none']) dataDiskChoice!: 'delete' | 'keep' | 'none';
  @IsObject() @ValidateNested() @Type(() => TemplateSshKeyDto) sshKey!: TemplateSshKeyDto;
}

/** `PATCH mt/box-templates/:id` — `RenameBoxTemplateRequestV1`. */
export class RenameBoxTemplateDto {
  @IsString() @MaxLength(64) @Matches(TEMPLATE_NAME_RE, { message: 'name must be 1–64 characters: lowercase letters, digits and hyphens only' }) name!: string;
}

export class TemplateIdParams {
  @IsString() @Matches(TEMPLATE_ID_RE, { message: 'not a template id' }) id!: string;
}

export class AttemptIdParams {
  @IsString() @Matches(REQUEST_ID_RE, { message: 'requestId must be a UUID' }) requestId!: string;
}

/** `POST mt/vms/attempts/:requestId/checked` — the body is `{}`: no field is declared, so any field is a 400 (`forbidNonWhitelisted`). */
export class MarkAttemptCheckedDto {}
