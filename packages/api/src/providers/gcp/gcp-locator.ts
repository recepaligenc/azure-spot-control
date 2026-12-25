/**
 * GCP locator grammar + label-key translation (PURE — no SDK, no I/O). The GCP analog of the Azure
 * `isWellFormedVmId` / resource-id grammar (azure-event-adapter.ts:31) and the §1 ubiquitous-language mapping.
 *
 * Authority: design/track-b/m4-gcp-adapter-DESIGN.md §1 (term mapping), §3.1 (full-resource-name grammar),
 * §5.2 G4 (SSRF/injection — the grammar is the only parser; a traversal/__proto__/free-form id is malformed).
 *
 * Two jobs, both PURE:
 *  1. `isWellFormedGcpInstanceName` + `parseGcpInstanceName` — validate/parse the canonical GCP full-resource-name
 *     `//compute.googleapis.com/projects/<proj>/zones/<zone>/instances/<name>` into `{project, zone, name}` (and the
 *     derived `region`). The REST self-link `https://www.googleapis.com/compute/v1/...` is NORMALIZED to this form
 *     first (design §1 — the two formats are not interchangeable; the full-resource-name is THE canonical value).
 *  2. `gcpLabelsToCanonicalTags` / `canonicalTagsToGcpLabels` — the explicit BIDIRECTIONAL key-translation map
 *     (design §1 codex HIGH). GCP label KEYS must be `[a-z0-9_-]`, lowercase-first; the Azure camelCase tag keys
 *     (`managedBy`/`spotOrg`) are INVALID GCP labels, so the adapter stores `managed_by`/`spot_org` and INVERSE-MAPS
 *     each read label key back to its canonical camelCase tag key BEFORE feeding the pure `vmBelongsToOrgAccount`
 *     (which keys EXACTLY on the tag names of ownership-names.ts; both generations are mapped). The inverse is an explicit lookup,
 *     NOT a lower-case (`managedBy` ≠ `managed_by` lexically). The nonce VALUE grammar is unchanged.
 */
import { OWNERSHIP_NAMES } from '../../azure/ownership-names';

/** The canonical GCP full-resource-name grammar (design §1/§3.1). Project ids, zone names and instance names use
 *  `[a-z][a-z0-9-]*` (GCP rules); we additionally forbid any `/`, `.`, or path-traversal so an injected
 *  `../../etc` / a URL / a free-form word can never match (G4). The leading `//compute.googleapis.com` is required. */
const GCP_FULL_RESOURCE_NAME =
  /^\/\/compute\.googleapis\.com\/projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/zones\/([a-z]+-[a-z]+\d+-[a-z])\/instances\/([a-z]([-a-z0-9]{0,61}[a-z0-9])?)$/;

/** The REST self-link prefix the adapter normalizes INTO the full-resource-name form (design §1). */
const REST_SELF_LINK = /^https:\/\/www\.googleapis\.com\/compute\/v1\/projects\//i;

export interface GcpInstanceCoords {
  project: string;
  zone: string;
  /** Derived from zone by dropping the trailing `-<letter>` (`us-central1-a` → `us-central1`). */
  region: string;
  name: string;
  /** The canonical full-resource-name (post-normalization) — the value used as `resourceId`. */
  resourceId: string;
}

/** Normalize a REST self-link to the canonical full-resource-name; pass a full-resource-name through unchanged.
 *  Anything else returns unchanged (it will then fail the grammar). NEVER fetches the URL (G4 — pure string work). */
export function toFullResourceName(id: string): string {
  if (typeof id !== 'string') return '';
  if (REST_SELF_LINK.test(id)) {
    // strip the REST prefix → `projects/<p>/zones/<z>/instances/<n>`, then prepend the canonical authority.
    const tail = id.replace(REST_SELF_LINK, 'projects/');
    return `//compute.googleapis.com/${tail}`;
  }
  return id;
}

/** True iff `id` is a well-formed canonical GCP instance full-resource-name (after self-link normalization). */
export function isWellFormedGcpInstanceName(id: unknown): boolean {
  if (typeof id !== 'string' || id.length === 0 || id.length > 512) return false;
  return GCP_FULL_RESOURCE_NAME.test(toFullResourceName(id));
}

/** Parse a canonical (or self-link) GCP instance id into `{project, zone, region, name, resourceId}`, or null if it
 *  is not well-formed. The ONLY parser the adapter uses — there is no free-form `data.url`/payload-field path (G4). */
export function parseGcpInstanceName(id: unknown): GcpInstanceCoords | null {
  if (typeof id !== 'string') return null;
  const canonical = toFullResourceName(id);
  const m = GCP_FULL_RESOURCE_NAME.exec(canonical);
  if (!m) return null;
  const [, project, zone, name] = m;
  const region = zone.replace(/-[a-z]$/, ''); // us-central1-a → us-central1
  return { project, zone, region, name, resourceId: canonical };
}

// ── Label ↔ tag key translation (design §1 codex HIGH) ───────────────────────────────────────────────────────
// EXPLICIT bidirectional map — NOT a lower-case (managedBy ≠ managed_by lexically). The camelCase ARM tag keys are
// INVALID as GCP label keys (which must be `[a-z][a-z0-9_-]`), so every canonical tag key that may be written to /
// read from GCP carries an explicit snake_case label form here. The isolation-gate keys (managedBy/spotOrg) are the
// load-bearing pair (feeding the pure `vmBelongsToOrgAccount`); the override-intent keys are mapped so the seam's
// `casOverrideTag` (the activator path) emits VALID GCP labels. A key with no entry is passed through verbatim ONLY
// if it is already a valid GCP label key (else `canonicalTagsToGcpLabels` throws — never emit an invalid label).
const TAG_TO_LABEL: Record<string, string> = {
  [OWNERSHIP_NAMES[1].managedBy]: OWNERSHIP_NAMES[1].gcpManagedBy,
  [OWNERSHIP_NAMES[1].owner]: OWNERSHIP_NAMES[1].gcpOwner,
  [OWNERSHIP_NAMES[2].owner]: OWNERSHIP_NAMES[2].gcpOwner,
  manualOverride: 'manual_override',
  manualOverrideUntil: 'manual_override_until',
  manualOverrideMeta: 'manual_override_meta',
};
const LABEL_TO_TAG: Record<string, string> = Object.fromEntries(
  Object.entries(TAG_TO_LABEL).map(([tag, label]) => [label, tag]),
);

/** A GCP label key/value is `[a-z0-9_-]`, key must start lowercase (design §1). Used to reject malformed keys. */
const GCP_LABEL_KEY = /^[a-z][a-z0-9_-]{0,62}$/;

/** INVERSE-MAP GCP labels → canonical camelCase tag keys so the pure `vmBelongsToOrgAccount` matches (design §1).
 *  Prototype-pollution-safe: `__proto__`/`constructor`/`prototype` keys are dropped (G4), built on a null-proto base. */
export function gcpLabelsToCanonicalTags(labels: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!labels || typeof labels !== 'object') return out;
  for (const [k, v] of Object.entries(labels)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue; // G4 prototype-pollution guard
    if (typeof v !== 'string') continue;
    const canonicalKey = LABEL_TO_TAG[k] ?? k; // explicit inverse, fall through for non-gate labels
    out[canonicalKey] = v;
  }
  return out;
}

/** Forward map: canonical camelCase tag keys → GCP labels (the write side — claim/stamp). Rejects keys that cannot
 *  be a valid GCP label key after translation (fail loud, never silently emit an invalid label). */
export function canonicalTagsToGcpLabels(tags: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(tags)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const labelKey = TAG_TO_LABEL[k] ?? k;
    if (!GCP_LABEL_KEY.test(labelKey)) {
      throw new Error(`tag key "${k}" cannot be expressed as a GCP label key ("${labelKey}" is invalid)`);
    }
    out[labelKey] = v;
  }
  return out;
}
