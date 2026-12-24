/**
 * The SLO/drift evaluator job (§3.1) — the async-notification side-effect, made honest. A pure read endpoint
 * CANNOT also "push a notification" (a notification is a side-effecting state transition), so this small
 * in-process loop (the reconcile-worker family) computes the SLO verdicts + per-box drift kinds using the SAME
 * pure functions the read endpoints use (so the push and the screen never disagree), compares each to its
 * per-subject `slo_state` row, and EMITS ONLY on a TRANSITION (with per-subject hysteresis + dedupe — O12). It is
 * READ-ONLY on every cloud and every fact: the default posture is MODEL-ONLY (no per-tick live `getManagedVm`
 * storm — O7); it writes only the notification + the `slo_state` dedupe row. After evaluating it PRUNES any
 * `drift:*` state row whose box is no longer in the org's mirror (bounded growth — the TTL index is the backstop).
 * A per-org CAP bounds drift transitions per eval (a mass external event → one capped rollup, not N pages).
 *
 * The DEPS are injected as a narrow seam so the job is unit-testable with fakes and carries NO Mongo/cloud in the
 * pure decision path (§3.6).
 */
import { randomBytes } from 'node:crypto';
import type { OrgContext } from '../org.service';
import { decideSloTransition, decideDriftTransition, type SubjectState } from './evaluator-decision';
import { sloStateId } from './observability-store';
import type { DriftKind, ObservabilityNotificationV1, SloKind, SloVerdict } from '../../../../contracts/src/m11-observability';

/** One org's SLO verdict reduced to what the evaluator needs. */
export interface SloVerdictFact { kind: SloKind; verdict: SloVerdict }
/** One org's per-box drift kind reduced to what the evaluator needs. */
export interface DriftKindFact { accountId: string; boxAzureId: string; kind: DriftKind }

export interface EvaluatorDeps {
  listActiveOrgIds(): Promise<string[]>;
  /** The org's CURRENT SLO verdicts — computed via the SAME pure computeSlo the read path uses. */
  sloVerdicts(ctx: OrgContext): Promise<SloVerdictFact[]>;
  /** The org's CURRENT per-box drift kinds — model-only (no live cloud read in the evaluator, O7). */
  driftKindsByBox(ctx: OrgContext): Promise<DriftKindFact[]>;
  getState(ctx: OrgContext, id: string): Promise<{ last: string | null; consecutive: number; pending?: string | null } | null>;
  putState(ctx: OrgContext, id: string, st: { last?: string | null; consecutive: number; pending?: string | null }): Promise<void>;
  /** All `drift:*` state row ids (the prune scan). */
  listDriftStateIds(ctx: OrgContext): Promise<string[]>;
  deleteState(ctx: OrgContext, id: string): Promise<void>;
  /** Publish the versioned obs-notification (the existing feed maps its kind — no new push infra). */
  emit(n: ObservabilityNotificationV1): void;
}

export class ObservabilityEvaluator {
  /** A per-org cap on drift transitions emitted per eval — a mass external event yields a bounded rollup, not N. */
  static readonly DRIFT_TRANSITION_CAP_PER_EVAL = 10;

  constructor(private readonly deps: EvaluatorDeps) {}

  /** One pass over every active org. Read-only on every cloud/fact; emits transitions + prunes stale drift state. */
  async runOnce(nowMs = Date.now()): Promise<void> {
    const orgIds = await this.deps.listActiveOrgIds();
    for (const orgId of orgIds) {
      await this.evaluateOrg(this.systemCtx(orgId), nowMs);
    }
  }

  private systemCtx(orgId: string): OrgContext {
    return { userId: 'system:observability', orgId, role: 'system:observability', subtreeIds: [orgId] };
  }

  private async evaluateOrg(ctx: OrgContext, nowMs: number): Promise<void> {
    const at = new Date(nowMs).toISOString();
    // ── SLO verdicts (per-kind subject) ──────────────────────────────────────────────────────────────────
    const verdicts = await this.deps.sloVerdicts(ctx);
    for (const v of verdicts) {
      const id = sloStateId({ sloKind: v.kind });
      const prev = await this.loadState(ctx, id);
      const r = decideSloTransition(v.verdict, prev);
      await this.deps.putState(ctx, id, { last: r.nextState.last, consecutive: r.nextState.consecutive, pending: r.nextState.pending ?? null });
      if (r.emit) {
        this.deps.emit({
          v: 1, kind: 'slo', orgId: ctx.orgId, subject: { sloKind: v.kind }, transition: r.emit,
          detail: `SLO ${v.kind} ${r.emit}`, correlationId: this.cid(), at,
        });
      }
    }

    // ── Per-box drift (per (accountId, boxAzureId) subject) ──────────────────────────────────────────────
    const driftFacts = await this.deps.driftKindsByBox(ctx);
    const seen = new Set<string>();
    let driftEmitted = 0;
    for (const d of driftFacts) {
      const id = sloStateId({ accountId: d.accountId, boxAzureId: d.boxAzureId });
      seen.add(id);
      const prev = await this.loadState(ctx, id);
      const r = decideDriftTransition(d.kind, prev);
      if (r.emit) {
        // A transition WANTS to emit. If the per-eval cap is exhausted, DEFER it: leave the PREVIOUS state intact
        // (do not settle) so the NEXT pass re-attempts the emit — a capped page is delayed, never permanently
        // suppressed (codex r3). Only when it actually emits do we settle the new state.
        if (driftEmitted >= ObservabilityEvaluator.DRIFT_TRANSITION_CAP_PER_EVAL) continue;
        driftEmitted += 1;
        this.deps.emit({
          v: 1, kind: 'drift', orgId: ctx.orgId, subject: { accountId: d.accountId, boxAzureId: d.boxAzureId }, transition: r.emit,
          detail: 'this box left our managed claim (external mutation)', correlationId: this.cid(), at,
        });
      }
      // No emit (still counting / settled / dedupe no-op) OR the emit just fired → persist the advanced state.
      await this.deps.putState(ctx, id, { last: r.nextState.last, consecutive: r.nextState.consecutive, pending: r.nextState.pending ?? null });
    }

    // ── Prune per-box drift state for boxes no longer in the mirror (bounded growth — O7) ────────────────
    // A box that left the mirror while it was ALARMING gets ONE final `recovered` (the design's tombstone-then-
    // prune §3.1) — so a drifted box that is deleted/resolved isn't left silently without a recovery transition.
    for (const id of await this.deps.listDriftStateIds(ctx)) {
      if (seen.has(id)) continue;
      const st = await this.deps.getState(ctx, id);
      const wasAlarming = !!(st && st.last != null && this.driftKindAlarms(st.last));
      if (wasAlarming) {
        // DEFER the prune if the recovery can't be emitted this pass (cap exhausted) — leave the row so a LATER
        // pass emits its final recovery, never deleting an alarming row WITHOUT its recovery (codex r3).
        if (driftEmitted >= ObservabilityEvaluator.DRIFT_TRANSITION_CAP_PER_EVAL) continue;
        const subj = parseDriftStateId(id);
        if (subj) {
          driftEmitted += 1;
          this.deps.emit({
            v: 1, kind: 'drift', orgId: ctx.orgId, subject: subj, transition: 'recovered',
            detail: 'this box is no longer in the managed set — drift cleared', correlationId: this.cid(), at,
          });
        }
      }
      await this.deps.deleteState(ctx, id); // a non-alarming (or now-recovered) stale row is pruned
    }
  }

  /** A drift kind that counts as a surfaced external mutation (so a pruned box that held it recovers once). */
  private driftKindAlarms(kind: string): boolean {
    return kind === 'left-managed' || kind === 'power-drift' || kind === 'external-resize' || kind === 'tag-intent-drift' || kind === 'unknown';
  }

  private async loadState(ctx: OrgContext, id: string): Promise<SubjectState> {
    const s = await this.deps.getState(ctx, id);
    return { last: s?.last ?? null, consecutive: s?.consecutive ?? 0, pending: s?.pending ?? null };
  }

  private cid(): string {
    return 'eval-' + randomBytes(8).toString('hex');
  }
}

/** Parse a `drift:<accountId>:<boxAzureId>` state id back to its subject. boxAzureId may contain ':' (an ARM id),
 *  so split on the FIRST TWO colons only (the `drift:` prefix + the accountId), keeping the rest as the boxAzureId. */
export function parseDriftStateId(id: string): { accountId: string; boxAzureId: string } | null {
  if (!id.startsWith('drift:')) return null;
  const rest = id.slice('drift:'.length);
  const sep = rest.indexOf(':');
  if (sep < 0) return null;
  return { accountId: rest.slice(0, sep), boxAzureId: rest.slice(sep + 1) };
}
