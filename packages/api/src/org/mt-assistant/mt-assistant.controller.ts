import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  ASSISTANT_LIMITS,
  ASSISTANT_PAGE_TOPICS,
  ASSISTANT_QUESTION_MAX_CHARS,
  ASSISTANT_SOURCES,
  ASSISTANT_TITLE_MAX_CHARS,
} from '../../../../contracts/src/m-assistant';
import type {
  AssistantAskResponseV1,
  AssistantPageTopicV1,
  AssistantSettingsV1,
  AssistantSourceV1,
  AssistantStatusV1,
  AssistantThreadSummaryV1,
  AssistantThreadV1,
  AssistantTopicV1,
} from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { MtAssistantService } from './mt-assistant.service';

/** A machine id as the rest of the API accepts it (mirrors the tool gate's own check). */
const VM_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOPIC_KINDS = ['vm', 'page'] as const;

/**
 * The topic is a discriminated union; class-validator validates properties, so the WHOLE shape is checked here on the
 * discriminator: a vm topic carries a well-formed `vmId` and no `page`, a page topic carries a known `page` and no
 * `vmId`. Anything else is a 400 before the service sees it.
 */
@ValidatorConstraint({ name: 'assistantTopicShape' })
class TopicShapeRule implements ValidatorConstraintInterface {
  validate(_kind: unknown, args: ValidationArguments): boolean {
    const t = args.object as { kind?: unknown; vmId?: unknown; page?: unknown };
    if (t.kind === 'vm') return typeof t.vmId === 'string' && VM_ID_RE.test(t.vmId) && t.page === undefined;
    if (t.kind === 'page') return typeof t.page === 'string' && (ASSISTANT_PAGE_TOPICS as readonly string[]).includes(t.page) && t.vmId === undefined;
    return false;
  }
  defaultMessage(): string {
    return `topic must be {kind:'vm', vmId} or {kind:'page', page: one of ${ASSISTANT_PAGE_TOPICS.join(', ')}}`;
  }
}

class AskTopicDto {
  @IsIn(TOPIC_KINDS as readonly string[], { message: 'topic.kind must be vm or page' })
  @Validate(TopicShapeRule)
  kind!: 'vm' | 'page';
  @IsOptional() @IsString() @MaxLength(128) vmId?: string;
  @IsOptional() @IsString() @MaxLength(64) page?: string;
}

class AskDto {
  @IsOptional() @IsUUID('4', { message: 'threadId must be a chat id' }) threadId?: string;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => AskTopicDto) topic?: AskTopicDto | null;
  @IsString() @MinLength(1) @MaxLength(ASSISTANT_QUESTION_MAX_CHARS) text!: string;
}

class RenameDto {
  @IsString() @MinLength(1) @MaxLength(ASSISTANT_TITLE_MAX_CHARS) title!: string;
}

class SettingsDto {
  @IsBoolean() enabled!: boolean;
  // §5.1: `IsIn(each)` alone neither asserts an array nor bounds its length
  @IsArray() @ArrayMaxSize(ASSISTANT_SOURCES.length) @IsIn(ASSISTANT_SOURCES as readonly string[], { each: true }) sources!: AssistantSourceV1[];
  @IsInt() @Min(0) @Max(ASSISTANT_LIMITS.monthlyQuestionLimitMax) monthlyQuestionLimit!: number;
  @IsInt() @Min(ASSISTANT_LIMITS.retentionDaysMin) @Max(ASSISTANT_LIMITS.retentionDaysMax) retentionDays!: number;
}

function toTopic(t: AskTopicDto | null | undefined): AssistantTopicV1 | null | undefined {
  if (t === undefined || t === null) return t;
  return t.kind === 'vm' ? { kind: 'vm', vmId: t.vmId! } : { kind: 'page', page: t.page as AssistantPageTopicV1 };
}

/**
 * The read-only Assistant (UI-P1-003 wave 8). Any organisation member may ask; the service re-checks everything that
 * matters (the assistant is on, the chat is the caller's own, the sources the caller's role may read, the monthly
 * budget). Settings are the organisation admin's. Every mutating route is behind the session guard, the global CSRF
 * middleware and writes an audit row in the service (question, records read, settings change, chat deletion).
 */
@Controller('mt/assistant')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtAssistantController {
  constructor(private readonly assistant: MtAssistantService) {}

  /** Is it on, this month's usage, and the plain statement of what leaves the platform. Any member. */
  @Get('status')
  status(@CurrentOrg() ctx: OrgContext): Promise<AssistantStatusV1> {
    return this.assistant.status(ctx);
  }

  @Get('settings')
  @OrgRoles('org-admin')
  getSettings(@CurrentOrg() ctx: OrgContext): Promise<AssistantSettingsV1> {
    return this.assistant.getSettings(ctx);
  }

  @Put('settings')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  putSettings(@CurrentOrg() ctx: OrgContext, @Body() dto: SettingsDto): Promise<AssistantSettingsV1> {
    return this.assistant.putSettings(ctx, { enabled: dto.enabled, sources: dto.sources, monthlyQuestionLimit: dto.monthlyQuestionLimit, retentionDays: dto.retentionDays });
  }

  /** The caller's OWN chats, newest first. */
  @Get('threads')
  listThreads(@CurrentOrg() ctx: OrgContext): Promise<AssistantThreadSummaryV1[]> {
    return this.assistant.listThreads(ctx);
  }

  @Get('threads/:id')
  getThread(@CurrentOrg() ctx: OrgContext, @Param('id', new ParseUUIDPipe({ version: '4' })) id: string): Promise<AssistantThreadV1> {
    return this.assistant.getThread(ctx, id);
  }

  @Patch('threads/:id')
  renameThread(@CurrentOrg() ctx: OrgContext, @Param('id', new ParseUUIDPipe({ version: '4' })) id: string, @Body() dto: RenameDto): Promise<AssistantThreadSummaryV1> {
    return this.assistant.renameThread(ctx, id, dto.title);
  }

  @Delete('threads/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteThread(@CurrentOrg() ctx: OrgContext, @Param('id', new ParseUUIDPipe({ version: '4' })) id: string): Promise<void> {
    return this.assistant.deleteThread(ctx, id);
  }

  @Post('ask')
  @HttpCode(HttpStatus.OK)
  ask(@CurrentOrg() ctx: OrgContext, @Body() dto: AskDto): Promise<AssistantAskResponseV1> {
    const topic = toTopic(dto.topic);
    return this.assistant.ask(ctx, { ...(dto.threadId !== undefined ? { threadId: dto.threadId } : {}), ...(topic !== undefined ? { topic } : {}), text: dto.text });
  }
}
