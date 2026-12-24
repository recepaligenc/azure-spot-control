/**
 * PURE drift classification (§3.6 — zero I/O) — the false-trust guard (the §5 O5 named abuse). A 4-input diff
 * (intent / model / cloud / provenance) that NEVER resolves a divergence by trusting one side: a cloud change
 * with NO explaining recent tool action is an external-mutation (surfaced, the reconciler/operator decides); a
 * model≠cloud WITH a recent tool action inside the lag window is a benign-lag; an unclassifiable divergence is
 * needs-review (never dropped, §1.2 "don't dismiss"); a FAILED live read is never classified `none` (an absent
 * read is not agreement). Exclude-vs-surface keys on MIRROR MEMBERSHIP, NOT the live nonce value (codex
 * BLOCKER #2/#4): an in-mirror box that diverges is ALWAYS surfaced as the org's own `left-managed`; only a
 * FOREIGN box not in this org's mirror is excluded (returns null). The detail NEVER echoes another org's
 * nonce/id (O2). Reproducible offline from fixtures (§3.7).
 */
import { effectiveOverride } from '../../reconcile-shared/desired-state';
import type {
  DriftCloudV1,
  DriftItemV1,
  DriftKind,
  DriftProvenanceV1,
  DriftTrust,
} from '../../../../contracts/src/m11-observability';

export interface DriftIntent {
  manualOverride: string | null;
  manualOverrideUntil: string | null;
  scheduleEnabled: boolean;
  idlePolicyEnabled: boolean;
}
export interface DriftModel {
  powerState: string;
  desiredState: string | null;
  quarantinedAt: Date | null;
  externalResizeFact: boolean; // a recorded `external-resize` audit fact exists for this box
}

export interface DriftInputs {
  boxAzureId: string;
  inThisOrgMirror: boolean; // the box is a row in THIS org's mirror (the exclude-vs-surface key — NOT the nonce)
  intent: DriftIntent;
  model: DriftModel;
  cloud: DriftCloudV1; // 'not-read' (model-only default) | 'unread' (live read failed) | the live read
  provenance: DriftProvenanceV1;
  /** The instant intent is judged at (ms since epoch). Optional: absent = the wall clock at classification time. It exists
   *  so a bounded override (`intent.manualOverrideUntil`) is judged by the ONE shared expiry rule at a stated moment. */
  nowMs?: number;
}

const isLiveRead = (c: DriftCloudV1): c is Extract<DriftCloudV1, object> => typeof c === 'object';

function item(inp: DriftInputs, kind: DriftKind, trust: DriftTrust, detail: string): DriftItemV1 {
  // detail is built ONLY from this org's own data — never the live cloud's spotOrg nonce/id (O2)
  return {
    v: 1,
    boxAzureId: inp.boxAzureId,
    intent: inp.intent,
    model: { powerState: inp.model.powerState, desiredState: inp.model.desiredState, quarantinedAt: inp.model.quarantinedAt ? inp.model.quarantinedAt.toISOString() : null },
    cloud: inp.cloud,
    provenance: inp.provenance,
    kind,
    trust,
    detail,
  };
}

/**
 * Classify ONE box's drift. Returns null ONLY for a foreign box not in this org's mirror (excluded — never
 * reported as anyone's drift). An in-mirror box ALWAYS yields an item (surfaced).
 */
export function classifyDrift(inp: DriftInputs): DriftItemV1 | null {
  // Exclude-vs-surface keys on mirror membership: a foreign box (a stale id probe) is excluded entirely.
  if (!inp.inThisOrgMirror) return null;

  // ── External-mutation signals that are TRUE regardless of whether the cloud was read ──────────────────
  // A quarantined mirror row left the org's managed set (managedBy/spotOrg removed, deleted, name-prefix) —
  // surfaced as left-managed even on the model-only default.
  if (inp.model.quarantinedAt) {
    return item(inp, 'left-managed', 'external-mutation', 'this box left our managed claim (quarantined: managedBy/spotOrg removed, deleted, or name-prefix change)');
  }
  // A recorded external-resize fact: SKU changed outside the tool — surfaced as drift.
  if (inp.model.externalResizeFact) {
    return item(inp, 'external-resize', 'external-mutation', 'the SKU was changed outside the tool (recorded external-resize)');
  }

  // ── The live-read leg (only on ?live=1) ──────────────────────────────────────────────────────────────
  if (inp.cloud === 'unread') {
    // a live read was attempted and FAILED — never classify 'none' (absent read != agreement, O5)
    return item(inp, 'unknown', 'needs-review', 'the live cloud read failed — drift could not be confirmed (not "no drift")');
  }

  if (isLiveRead(inp.cloud)) {
    const c = inp.cloud;
    // a mirrored box whose live claim diverges (managedBy stripped OR spotOrg now another org's nonce) →
    // surfaced as THIS org's external-mutation; the detail NEVER echoes the foreign nonce (O2).
    if (!c.managedByPresent || !c.spotOrgMatches) {
      return item(inp, 'left-managed', 'external-mutation', 'this box left our managed claim (managedBy stripped or the spotOrg tag was overwritten externally)');
    }
    // A true THREE-way diff: `none` requires intent == model == cloud. A model≠cloud divergence is NOT agreement
    // (codex BLOCKER #3) — it is a benign-lag (a recent tool action explains the mirror catching up) or a
    // power-drift (no explaining action). cloud≠intent with no explaining action is also power-drift.
    const intendedPower = effectivePowerIntent(inp);
    const modelVsCloud = inp.model.powerState !== c.powerState;
    const intentVsCloud = intendedPower.cloud != null && c.powerState !== intendedPower.cloud;
    if (modelVsCloud || intentVsCloud) {
      if (inp.provenance.withinLagWindow) {
        return item(inp, 'model-lag', 'benign-lag', 'the cloud differs from the model, but a recent tool action explains it (mirror catching up)');
      }
      return item(inp, 'power-drift', 'external-mutation', 'the cloud power differs from intent/model with no recent tool action explaining it');
    }
    // live-confirmed agreement: managed-claim intact AND model == cloud AND (no intent, or cloud == intent)
    return item(inp, 'none', 'benign-lag', 'live-confirmed: intent, model, and cloud agree');
  }

  // ── Model-only default (cloud === 'not-read') ────────────────────────────────────────────────────────
  // An override tag that disagrees with the recorded desired state — surfaced as tag-intent-drift.
  const intendedPower = effectivePowerIntent(inp);
  if (intendedPower.desired != null && inp.model.desiredState != null && inp.model.desiredState !== intendedPower.desired) {
    return item(inp, 'tag-intent-drift', 'needs-review', 'the override/schedule intent disagrees with the recorded desired state');
  }
  // No recorded external-mutation fact + intent==model → model-clean ("our records show no drift"); explicitly
  // NOT a claim the cloud agrees (that needs a live read).
  return item(inp, 'model-clean', 'benign-lag', 'no drift in our records (the cloud was not read — not a claim it agrees)');
}

/**
 * The canonical desired state the intent implies: an IN-FORCE run/stop maps to running/stopped; else the recorded desiredState is the intent. A
 * 'run'/'stop' override whose bounded `manualOverrideUntil` has passed is NOT in force (the ONE shared rule,
 * `effectiveOverride`) — the worker follows the schedule then, so an expired 'run' is not "the box should be running".
 */
function effectivePowerIntent(inp: DriftInputs): { desired: string | null; cloud: string | null } {
  let desired = inp.model.desiredState;
  const raw = inp.intent.manualOverride;
  if (raw === 'run' || raw === 'stop') {
    const active = effectiveOverride(
      { manualOverride: raw, manualOverrideUntil: inp.intent.manualOverrideUntil ?? '' },
      inp.nowMs ?? Date.now(),
    );
    if (active !== 'none') desired = active === 'run' ? 'running' : 'stopped';
  } else if (raw && raw !== 'none') {
    // Preserve legacy/unknown comparisons without treating their literals as canonical desired states.
    return { desired: raw, cloud: raw };
  }
  // Canonical stopped intent means deallocated. Legacy literals retain their original meaning above.
  return { desired, cloud: desired === 'stopped' ? 'deallocated' : desired };
}
