/**
 * M11 owned-data repositories (design §2) — the THREE small per-org collections M11 adds, reached ONLY through the
 * `OrgStore.for(orgId)` choke point (the collection name IS the tenant boundary, fail-closed without an org id;
 * never a raw `db.collection(<input>)`). M11 owns ONLY this SLO-config + export-audit + slo-state layer; it READS
 * audit/VM/budget/cost through their published seams and never writes a lifecycle fact (§3.6 data ownership).
 *
 *  - `slo_targets` → per-org SLO target config (`_id` = slo kind). Org-admin-editable; defaults fill the gaps so an
 *                    org with no config still gets verdicts against the MVP defaults.
 *  - `export_audit` → one row per cost/observability export request (who/when/range/rowCount). An export is a bulk
 *                     data egress and must itself be audited; the row is committed BEFORE the page is returned (O13).
 *  - `slo_state`   → the evaluator's dedupe/hysteresis state, keyed PER SUBJECT — an SLO row `_id='slo:'+kind`, a
 *                     drift row `_id='drift:'+accountId+':'+boxAzureId` (NOT one fleet fingerprint — codex MAJOR #5).
 */
import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import type { SloKind, SloTargetV1, ObservabilityTransition } from '../../../../contracts/src/m11-observability';
import { DEFAULT_SLO_TARGETS } from './compute-slo';

// ── slo_targets ───────────────────────────────────────────────────────────────────────────────────────────────

export interface SloTargetDoc extends Document {
  _id: string; // == slo kind
  orgId: string;
  kind: SloKind;
  target: number;
  enabled: boolean;
  unit: SloTargetV1['unit'];
  updatedAt: Date;
}

@Injectable()
export class MongoSloTargetsRepo extends OrgScopedRepo<SloTargetDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); }
  protected readonly collectionName: TenantCollection = 'slo_targets';

  /** Upsert one SLO target (the org-admin PUT) — scoped to the caller's org collection. */
  async setTarget(ctx: OrgContext, kind: SloKind, target: number, unit: SloTargetV1['unit'], enabled = true): Promise<SloTargetDoc> {
    await this.ensureProvisioned(ctx);
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id: kind, kind, target, enabled, unit, updatedAt: new Date() }) as SloTargetDoc;
    await this.coll(ctx).updateOne({ _id: kind } as never, { $set: doc } as never, { upsert: true });
    return doc;
  }

  /**
   * The effective target set: the org's configured rows MERGED over the MVP defaults, so a kind with no row still
   * gets a verdict against the default (never a missing SLO). Returns a complete `Record<SloKind, SloTargetV1>`.
   */
  async effectiveTargets(ctx: OrgContext): Promise<Record<SloKind, SloTargetV1>> {
    const rows = (await this.list(ctx)) as SloTargetDoc[];
    const out: Record<SloKind, SloTargetV1> = {
      'reconcile-liveness': { ...DEFAULT_SLO_TARGETS['reconcile-liveness'] },
      'wake-success': { ...DEFAULT_SLO_TARGETS['wake-success'] },
      'wake-latency': { ...DEFAULT_SLO_TARGETS['wake-latency'] },
      'eviction-rate': { ...DEFAULT_SLO_TARGETS['eviction-rate'] },
    };
    for (const r of rows) {
      if (isSloKind(r.kind)) {
        out[r.kind] = { v: 1, kind: r.kind, target: r.target, enabled: r.enabled, unit: r.unit, updatedAt: new Date(r.updatedAt).toISOString() };
      }
    }
    return out;
  }
}

function isSloKind(k: string): k is SloKind {
  return k === 'reconcile-liveness' || k === 'wake-success' || k === 'wake-latency' || k === 'eviction-rate';
}

// ── export_audit ──────────────────────────────────────────────────────────────────────────────────────────────

export interface ExportAuditDoc extends Document {
  _id: string;
  orgId: string;
  actorUserId: string;
  at: Date;
  kind: 'cost' | 'audit';
  rangeFrom: string;
  rangeTo: string;
  cursor: string | null;
  rowCount: number;
  status: 'completed' | 'failed';
}

@Injectable()
export class MongoExportAuditRepo extends OrgScopedRepo<ExportAuditDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); }
  protected readonly collectionName: TenantCollection = 'export_audit';

  /**
   * Record ONE export-egress row. The caller materializes its ONE bounded page FIRST, then commits this row with
   * the page's EXACT rowCount BEFORE serializing/returning (O13) — so a crash mid-egress still leaves the request
   * recorded, and a failed audit write fails the export (fail-closed, no un-audited dump).
   */
  async record(ctx: OrgContext, entry: Omit<ExportAuditDoc, '_id' | 'orgId' | 'at'>): Promise<ExportAuditDoc> {
    await this.ensureProvisioned(ctx);
    const doc = this.orgStore.for(ctx.orgId).stamp({ _id: 'x' + randomBytes(12).toString('hex'), at: new Date(), ...entry }) as ExportAuditDoc;
    await this.coll(ctx).insertOne(doc as never);
    return doc;
  }
}

// ── slo_state (the evaluator's per-subject dedupe/hysteresis state) ───────────────────────────────────────────

export interface SloStateDoc extends Document {
  _id: string; // 'slo:'+kind | 'drift:'+accountId+':'+boxAzureId
  orgId: string;
  last?: string | null; // the last SETTLED verdict (SLO) / drift kind (drift) we notified on
  pending?: string | null; // the candidate being counted toward hysteresis (per-observed-value, codex MAJOR #6)
  consecutive: number; // hysteresis counter for the CURRENT pending candidate
  since: Date;
  lastSeenAt: Date; // TTL anchor (the bounded-growth backstop) + the prune marker
}

/** The dedupe key shape for an SLO vs a per-box drift subject. */
export function sloStateId(subject: { sloKind: SloKind } | { accountId: string; boxAzureId: string }): string {
  return 'sloKind' in subject ? `slo:${subject.sloKind}` : `drift:${subject.accountId}:${subject.boxAzureId}`;
}

@Injectable()
export class MongoSloStateRepo extends OrgScopedRepo<SloStateDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); }
  protected readonly collectionName: TenantCollection = 'slo_state';

  async getById(ctx: OrgContext, id: string): Promise<SloStateDoc | null> {
    return this.coll(ctx).findOne({ _id: id } as never) as Promise<SloStateDoc | null>;
  }

  /** Upsert the dedupe state for one subject (the evaluator records the last-seen verdict/drift + hysteresis). */
  async upsert(ctx: OrgContext, id: string, patch: Partial<Omit<SloStateDoc, '_id' | 'orgId'>>): Promise<void> {
    await this.ensureProvisioned(ctx);
    const set = this.orgStore.for(ctx.orgId).stamp({ ...patch, lastSeenAt: patch.lastSeenAt ?? new Date() });
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: set } as never, { upsert: true });
  }

  /** All drift-state rows (the prune scan input). */
  async listDriftRows(ctx: OrgContext): Promise<SloStateDoc[]> {
    return this.coll(ctx).find({ _id: { $regex: '^drift:' } } as never).toArray() as Promise<SloStateDoc[]>;
  }

  async deleteById(ctx: OrgContext, id: string): Promise<void> {
    await this.coll(ctx).deleteOne({ _id: id } as never);
  }
}

/** What an evaluator transition decision looks like (kept here so the evaluator + tests share the shape). */
export interface EvaluatorTransition {
  subject: { sloKind: SloKind } | { accountId: string; boxAzureId: string };
  transition: ObservabilityTransition;
}
