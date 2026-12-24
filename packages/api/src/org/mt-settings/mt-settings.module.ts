import { Body, Controller, Get, HttpCode, HttpStatus, Injectable, Module, Put, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, Validate, ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';
import { deploymentScheduleTz, isValidTz } from '../../reconcile-shared/schedule-tz';
import type { Document } from 'mongodb';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';

/** The org's default schedule timezone when a box carries no per-box `scheduleTz` tag (TZ-4). Falls back to the
 *  deployment SCHEDULE_TZ so an org that never set one — or a settings doc predating this field — behaves as before. */
const ENV_TZ = deploymentScheduleTz();

// The SaaS Settings screen contract (web api.ts MtSettings) — org-level preferences.
export interface MtSettings {
  idleDev: boolean;
  idleServing: boolean;
  defaultSchedule: string;
  defaultAccess: 'public' | 'private';
  resourceCap: number;
  retentionDays: number;
  theme: string;
  // Org-default IANA timezone for box schedules (TZ-4, owner decision 2026-07-11: org default + per-box override).
  // A per-box `scheduleTz` tag overrides this; this overrides the deployment SCHEDULE_TZ.
  scheduleTzDefault: string;
  // C1 §5.5 on-demand spend guardrail (owner GATE-A 2026-07-10). Both null-able; threshold defaults ON for safety,
  // the hard cap is opt-in. USD/month, compute-only (the estimate basis).
  onDemandConfirmThresholdUsd: number | null;
  onDemandMonthlyCapUsd: number | null;
}
const DEFAULTS: MtSettings = { idleDev: true, idleServing: false, defaultSchedule: 'Mon–Fri 08:00–20:00 UTC', defaultAccess: 'public', resourceCap: 50, retentionDays: 90, theme: 'light', scheduleTzDefault: ENV_TZ, onDemandConfirmThresholdUsd: 150, onDemandMonthlyCapUsd: null };

interface SettingsDoc extends Document, MtSettings { _id: string; orgId: string }
const DOC_ID = 'org'; // one settings doc per org collection

/** Per-org settings store (o_<orgId>_settings) — one doc per org. NOTE: the idle* flags are stored PREFERENCES;
 *  their enforcement (auto-stop) is Track B (owner-gated) — persisting the preference here is independent + safe. */
@Injectable()
export class MongoSettingsRepo extends OrgScopedRepo<SettingsDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); }
  protected readonly collectionName: TenantCollection = 'settings';

  async load(ctx: OrgContext): Promise<MtSettings> {
    const doc = (await this.coll(ctx).findOne({ _id: DOC_ID } as never)) as SettingsDoc | null;
    if (!doc) return { ...DEFAULTS };
    // scheduleTzDefault is BACKFILLED for docs written before TZ-4 (undefined → the deployment default), so an
    // existing org keeps the exact prior behaviour until it explicitly sets an org tz.
    // Guardrail fields distinguish ABSENT (pre-C1 doc → backfill the default) from an explicit stored `null`
    // (admin turned that guard OFF). `??` conflates them — a stored null would revert to 150 and silently
    // re-arm the confirm guard the admin disabled — so key-presence (`!== undefined`) is the correct test (codex C1).
    return { idleDev: doc.idleDev, idleServing: doc.idleServing, defaultSchedule: doc.defaultSchedule, defaultAccess: doc.defaultAccess, resourceCap: doc.resourceCap, retentionDays: doc.retentionDays, theme: doc.theme, scheduleTzDefault: doc.scheduleTzDefault ?? ENV_TZ, onDemandConfirmThresholdUsd: doc.onDemandConfirmThresholdUsd !== undefined ? doc.onDemandConfirmThresholdUsd : DEFAULTS.onDemandConfirmThresholdUsd, onDemandMonthlyCapUsd: doc.onDemandMonthlyCapUsd !== undefined ? doc.onDemandMonthlyCapUsd : DEFAULTS.onDemandMonthlyCapUsd };
  }

  async set(ctx: OrgContext, s: MtSettings): Promise<void> {
    await this.ensureProvisioned(ctx);
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id: DOC_ID, ...s });
    await this.coll(ctx).updateOne({ _id: DOC_ID } as never, { $set: doc } as never, { upsert: true });
  }
}

@ValidatorConstraint({ name: 'validTz' })
class ValidTzRule implements ValidatorConstraintInterface {
  validate(v: unknown): boolean { return typeof v === 'string' && isValidTz(v); }
  defaultMessage(): string { return 'scheduleTzDefault must be a valid IANA timezone (e.g. America/New_York)'; }
}

class SettingsDto {
  @IsBoolean() idleDev!: boolean;
  @IsBoolean() idleServing!: boolean;
  @IsString() @MaxLength(120) defaultSchedule!: string;
  @IsIn(['public', 'private']) defaultAccess!: 'public' | 'private';
  @IsInt() @Min(0) @Max(100000) resourceCap!: number;
  @IsInt() @Min(1) @Max(3650) retentionDays!: number;
  @IsString() @IsIn(['light', 'dark']) theme!: string;
  // optional/additive: an older client that omits it keeps the org's current tz (no reset); when present it must
  // be a real IANA zone (fail-closed — an org default that the worker can't resolve would silently mis-time boxes).
  @IsOptional() @IsString() @MaxLength(64) @Validate(ValidTzRule) scheduleTzDefault?: string;
  // C1 §5.5 guardrails — org-admin configurable. `null` = that guard OFF (the confirm prompt / the hard cap);
  // absent = leave the org's current value untouched (a replace-all PUT must not silently reset either — set()
  // merges over the loaded current). @IsOptional passes null through (guard-off); a number is bounded ≥ 0.
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000) onDemandConfirmThresholdUsd?: number | null;
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000) onDemandMonthlyCapUsd?: number | null;
}

/** Org settings — org-admin only (read + write); the settings screen is an admin surface (mirrors the mock gate). */
@Controller('mt/settings')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtSettingsController {
  constructor(private readonly repo: MongoSettingsRepo) {}

  @Get()
  @OrgRoles('org-admin')
  get(@CurrentOrg() ctx: OrgContext): Promise<MtSettings> {
    return this.repo.load(ctx);
  }

  @Put()
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  async set(@CurrentOrg() ctx: OrgContext, @Body() dto: SettingsDto): Promise<MtSettings> {
    // Merge over the loaded current so an omitted OPTIONAL field is preserved, not wiped. `...dto` alone is unsafe:
    // with useDefineForClassFields each declared-but-omitted optional field is an OWN property === undefined, and the
    // spread would overwrite current with undefined (then load backfills the default) — so every optional field is
    // re-projected explicitly, distinguishing an explicit `null` (guard OFF — keep it) from ABSENT (keep current).
    const current = await this.repo.load(ctx);
    await this.repo.set(ctx, {
      ...current,
      ...dto,
      scheduleTzDefault: dto.scheduleTzDefault ?? current.scheduleTzDefault,
      onDemandConfirmThresholdUsd: dto.onDemandConfirmThresholdUsd !== undefined ? dto.onDemandConfirmThresholdUsd : current.onDemandConfirmThresholdUsd,
      onDemandMonthlyCapUsd: dto.onDemandMonthlyCapUsd !== undefined ? dto.onDemandMonthlyCapUsd : current.onDemandMonthlyCapUsd,
    });
    return this.repo.load(ctx);
  }
}

@Module({
  imports: [OrgModule],
  controllers: [MtSettingsController],
  providers: [MongoSettingsRepo],
  exports: [MongoSettingsRepo], // TZ-4: the reconcile worker + mt-vms read the org-default schedule tz
})
export class MtSettingsModule {}
