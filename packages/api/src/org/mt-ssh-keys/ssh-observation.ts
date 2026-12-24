import {
  SSH_OBSERVATION_MAX_KEYS, type SshKeyObservationV1,
} from '../../../../contracts/src/m9-idle-autostop';
import {
  type BoxAssignedSshKeyV1, type BoxSshKeysV1,
} from '../../../../contracts/src/m13-ssh-keys';

/**
 * W3 pure logic (design 2026-07-19 rev 6): hostile-input sanitization of the agent's sshKeyObservation
 * + the per-assigned-key verdict projection. No I/O — trivially unit-testable (§3.6).
 */

/** What the VM row stores once an observation is ACCEPTED (observedAt = SERVER receive time). */
export interface StoredSshObservation {
  status: SshKeyObservationV1['status'];
  fingerprints?: string[];
  observedAt: Date;
}

const NON_OK_STATUSES = new Set(['unavailable', 'permission-denied', 'too-many', 'truncated']);

/** Canonical `SHA256:` + STANDARD base64, NO padding, decoding to EXACTLY 32 bytes (codex R3-NB2 + R4-NB3). */
export function isCanonicalFingerprint(s: unknown): s is string {
  if (typeof s !== 'string' || !s.startsWith('SHA256:')) return false;
  const b64 = s.slice('SHA256:'.length);
  if (!/^[A-Za-z0-9+/]{43}$/.test(b64)) return false;
  const decoded = Buffer.from(b64, 'base64');
  return decoded.length === 32 && decoded.toString('base64').replace(/=+$/, '') === b64;
}

/**
 * Validate a report's sshKeyObservation. Returns the value to STORE, or null when the field is absent/
 * invalid — an invalid field is dropped AS A WHOLE and the caller leaves the prior stored observation
 * (and its observedAt) completely untouched while the rest of the report processes (codex R2-NB3).
 */
export function sanitizeSshObservation(raw: unknown, receivedAt: Date): StoredSshObservation | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.status === 'ok') {
    // discriminated union: `ok` REQUIRES the array (codex R2-B6 — an ok without it must never read as "empty scan")
    if (!Array.isArray(o.fingerprints)) return null;
    if (o.fingerprints.length > SSH_OBSERVATION_MAX_KEYS) return null;
    const fps: string[] = [];
    const seen = new Set<string>();
    for (const f of o.fingerprints) {
      if (!isCanonicalFingerprint(f)) return null; // one bad entry rejects the whole field
      if (seen.has(f)) return null; // duplicates must have been deduped agent-side
      seen.add(f);
      fps.push(f);
    }
    return { status: 'ok', fingerprints: fps, observedAt: receivedAt };
  }
  if (typeof o.status === 'string' && NON_OK_STATUSES.has(o.status)) {
    if ('fingerprints' in o) return null; // fingerprints are forbidden outside `ok`
    return { status: o.status as StoredSshObservation['status'], observedAt: receivedAt };
  }
  return null;
}

export interface AssignedKeySnapshot {
  fingerprint: string;
  label?: string;
  savedKeyId?: string;
}

/**
 * Project the box-detail verdicts (comparison only — raw observed fingerprints never leave the server;
 * codex R2-NB4). Freshness: `freshMs` window over SERVER receive time; an old ✓ NEVER renders fresh.
 */
export function projectBoxSshKeys(
  assigned: AssignedKeySnapshot[] | null | undefined,
  obs: StoredSshObservation | null | undefined,
  nowMs: number,
  freshMs: number,
): BoxSshKeysV1 | undefined {
  if (!assigned || assigned.length === 0) return undefined;
  const rows: BoxAssignedSshKeyV1[] = [];
  if (!obs) {
    for (const a of assigned) rows.push({ ...a, verdict: 'not-reported' });
    return { assigned: rows };
  }
  const observedAt = obs.observedAt.toISOString();
  const stale = nowMs - obs.observedAt.getTime() > freshMs;
  if (obs.status !== 'ok' || stale) {
    const reason = stale ? 'stale' : obs.status;
    for (const a of assigned) rows.push({ ...a, verdict: 'unknown', observedAt, reason });
    return { assigned: rows };
  }
  const present = new Set(obs.fingerprints ?? []);
  for (const a of assigned) {
    rows.push({ ...a, verdict: present.has(a.fingerprint) ? 'reported-installed' : 'not-in-last-report', observedAt });
  }
  const assignedSet = new Set(assigned.map((a) => a.fingerprint));
  const unassigned = (obs.fingerprints ?? []).filter((f) => !assignedSet.has(f)).length;
  return { assigned: rows, unassignedObservedCount: unassigned };
}
