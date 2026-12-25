/**
 * M12 — Create Box (live multi-tenant provisioning), design/CREATE-BOX-LIVE-DESIGN.md.
 *
 * The SHARED create-request shape + the validation grammars both sides enforce (§4.8: the client assists, the
 * server re-validates from the SAME source). ADDITIVE over the existing create DTO (name/accountId/region/size/
 * maxPrice/project) — every new field is OPTIONAL so existing callers (mock handlers, tests) are untouched.
 *
 * Money-honesty: none of these fields spends money by themselves — the LIVE ARM call is behind the server-side
 * `IDLEZERO_ALLOW_LIVE_CREATE` gate (default OFF → mock provisioning), and the first live run is owner-triggered.
 */

// Type-only import (erased at compile — no runtime cycle) of the canonical schedule-input shape, reused as-is
// for the create-time active-hours window so there is ONE schedule type, not a create-specific synonym (§3.6).
import type { ScheduleInput } from './index';
import type { CreateFromTemplateV1 } from './box-templates';
import type { WorkloadType } from './m9-idle-autostop';

/** Regions the create wizard offers (spot-capable, curated — NOT the full Azure catalog). */
export const CREATE_BOX_REGIONS = ['eastus', 'eastus2', 'westus2', 'westeurope', 'northeurope'] as const;
export type CreateBoxRegion = (typeof CREATE_BOX_REGIONS)[number];

/** Azure's human display name per region code (shown in pickers; the CODE stays the stored/API value). */
export const CREATE_BOX_REGION_LABEL: Record<string, string> = {
  eastus: 'East US', eastus2: 'East US 2', westus2: 'West US 2', westeurope: 'West Europe', northeurope: 'North Europe',
};
/** Friendly label for a region code, falling back to the code itself for anything not in the map. */
export function regionLabel(code: string): string {
  return CREATE_BOX_REGION_LABEL[code] ?? code;
}

/**
 * Spot-ELIGIBLE size whitelist, smallest first. Azure B-series (burstable) does NOT support spot — so the
 * "minimum size" is the smallest spot-capable general-purpose SKU, not the absolute smallest VM Azure sells.
 */
export const CREATE_BOX_SIZES = [
  'Standard_D2as_v5', // 2 vCPU / 8 GiB — the min-size default (test boxes)
  'Standard_D4as_v5',
  'Standard_F2s_v2',
  'Standard_F4s_v2',
  'Standard_F8s_v2',
  'Standard_F8as_v7',
  'Standard_D8as_v5',
] as const;
export type CreateBoxSize = (typeof CREATE_BOX_SIZES)[number];
export const CREATE_BOX_MIN_SIZE: CreateBoxSize = 'Standard_D2as_v5';

/**
 * The ONE Azure VM size-NAME grammar — shared by every validator (create/resize DTOs, cost estimate,
 * size-price, the Retail OData guard) so the accepted charset can never drift per route (§1.4).
 * Hyphen is REQUIRED: constrained-vCPU sizes (Standard_E4-2s_v3, Standard_M8-2ms) are real catalog names
 * the live SKU list serves — rejecting them 400'd a size the picker itself offered (owner-hit, 2026-07-19).
 * Still OData-injection-safe: no quote/space/operator can match (the $filter vector needs a quote).
 */
export const VM_SIZE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Canonical vCPU / RAM per spot-eligible SKU — immutable Azure hardware facts verified against Microsoft's
 * size tables (Dasv5 = 4 GiB/vCPU · Fsv2 = 2 GiB/vCPU · Fasv7 = 4 GiB/vCPU, the full-core no-SMT series — the
 * per-series ratio is NOT uniform across the F names). Shown alongside each size in the picker so the user
 * isn't guessing capacity from an opaque SKU name. Display-only; ADDITIVE — every existing consumer ignores it.
 * NOT fetched live (these specs never change per SKU).
 */
export const CREATE_BOX_SIZE_SPECS: Record<CreateBoxSize, { vCpus: number; ramGiB: number }> = {
  Standard_D2as_v5: { vCpus: 2, ramGiB: 8 },
  Standard_D4as_v5: { vCpus: 4, ramGiB: 16 },
  Standard_F2s_v2: { vCpus: 2, ramGiB: 4 },
  Standard_F4s_v2: { vCpus: 4, ramGiB: 8 },
  Standard_F8s_v2: { vCpus: 8, ramGiB: 16 },
  Standard_F8as_v7: { vCpus: 8, ramGiB: 32 }, // Fasv7 = 4 GiB/vCPU (verified: learn.microsoft.com fasv7-series)
  Standard_D8as_v5: { vCpus: 8, ramGiB: 32 },
};

/** Human-readable "N vCPU · M GiB" for a size, or '' for an unknown SKU. */
export function formatSizeSpec(size: string): string {
  const s = (CREATE_BOX_SIZE_SPECS as Record<string, { vCpus: number; ramGiB: number }>)[size];
  return s ? `${s.vCpus} vCPU · ${s.ramGiB} GiB` : '';
}

/** OS/data disk bounds (GiB). dataDiskGb 0 = no data disk. */
export const OS_DISK_GB = { min: 30, max: 1023, default: 64 } as const;
export const DATA_DISK_GB = { min: 32, max: 4095, none: 0, default: 0 } as const;

/**
 * SSH public key grammar (VALIDATE-ONLY tier, §4.8): anchored + bounded (no ReDoS), content never mutated —
 * the ONE permitted normalization is trimming OUTER whitespace (the trailing-newline paste artifact).
 * key-type, one base64 blob, optional comment.
 */
export const SSH_PUBLIC_KEY_MAX_LEN = 4096;
export const SSH_PUBLIC_KEY_RE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]{1,3000}={0,3}(?: [^\r\n]{1,256})?$/;

/** Returns null when valid, else the precise problem (named, §4.8 — never a bare "invalid"). */
export function sshPublicKeyError(raw: string): string | null {
  const key = raw.trim();
  if (key.length === 0) return 'SSH public key is empty';
  if (key.length > SSH_PUBLIC_KEY_MAX_LEN) return `SSH public key exceeds ${SSH_PUBLIC_KEY_MAX_LEN} characters`;
  if (!SSH_PUBLIC_KEY_RE.test(key)) {
    return 'not a valid OpenSSH public key (expected: ssh-ed25519 | ssh-rsa | ecdsa-sha2-nistp256/384/521, then the base64 key, then an optional comment)';
  }
  return null;
}

/**
 * IPv4 CIDR grammar for the SSH source restriction (anchored + bounded — no ReDoS). Semantic octet/prefix range
 * checks live in sshSourceCidrError below.
 */
export const IPV4_CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

/**
 * Returns null when valid, else the precise problem. SECURITY (codex R1-B4): a PUBLIC box is never created
 * internet-open — 0.0.0.0/0 (and /0 generally) is REJECTED; the NSG's SSH rule allows only this source.
 */
export function sshSourceCidrError(raw: string): string | null {
  const m = IPV4_CIDR_RE.exec(raw.trim());
  if (!m) return 'not an IPv4 CIDR (expected e.g. 203.0.113.7/32)';
  const octets = m.slice(1, 5).map(Number);
  if (octets.some((o) => o > 255)) return 'IPv4 octets must be 0–255';
  const prefix = Number(m[5]);
  if (prefix > 32) return 'prefix must be /8–/32';
  if (prefix < 8) return 'prefix wider than /8 is not allowed for an SSH source (never internet-open)';
  // canonical network address only (codex R2-MIN7): host bits set under the mask (203.0.113.7/24) are ambiguous —
  // name the canonical form instead of silently reinterpreting what the user meant.
  const ip = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  if ((ip & mask) >>> 0 !== ip) {
    const net = (ip & mask) >>> 0;
    const canonical = [net >>> 24, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join('.');
    return `host bits set below /${prefix} — did you mean ${canonical}/${prefix} (the network) or a /32 for a single address?`;
  }
  return null;
}

/** Hours in an Azure billing month the monthly figure prorates over (730 = 365×24/12) — shared with the server's
 *  per-VM hourly projection so the pre-create estimate and the post-create $/hr columns can never disagree. */
export const COST_ESTIMATE_HOURS_PER_MONTH = 730;

/**
 * Pre-create cost estimate REQUEST (POST /mt/cost/estimate) — a HYPOTHETICAL box the user is still configuring,
 * so it has no vmId yet. The fields are exactly the create-form knobs that move the bill; `maxPrice` is DELIBERATELY
 * absent — it is the spot eviction cap, it never changes the rate. Priority is always spot (the product is spot-only),
 * disks are Premium SSD (`Premium_LRS`, what the provisioner attaches), so those are fixed server-side, not sent.
 */
export interface CostEstimateRequestV1 {
  region: string; // one of CREATE_BOX_REGIONS (server re-validates)
  size: string; // spot → spot-capable; on-demand → any SIZE_CATALOG size (server re-validates)
  priority?: BoxPriorityV1; // C1: default 'spot'. Drives spot vs on-demand compute pricing (codex C1-major)
  osDiskGb: number; // OS_DISK_GB bounds
  dataDiskGb: number; // DATA_DISK_GB bounds; 0 = no data disk
  publicIp: boolean; // true = a billable static public IP that bills 24/7 (even asleep)
}

/**
 * Pre-create cost estimate RESULT. COST-HONESTY (DOMAIN §3, the crux): every figure is the WHOLE truth or `null`
 * (shown as "—"), NEVER 0/"free" — an unknown compute rate or an un-priceable disk/IP degrades that line to null,
 * it does not silently read as $0.
 *  - `runningMonthly` = the box billing 24/7 for a full month: (compute + disk + IP) × 730h. `null` if compute or
 *    any idle component is unknown.
 *  - `idleMonthly`    = the disk + public-IP floor that keeps billing while the box is asleep/deallocated (compute
 *    is $0 when asleep, but the box is NEVER free). `null` if any idle component is unknown.
 *  - `status`: `'ok'` (both figures whole) · `'partial'` (something priced but a component is unknown → some line
 *    is null) · `'unknown'` (nothing could be priced this pass).
 */
export interface CostEstimateResultV1 {
  runningMonthly: number | null;
  idleMonthly: number | null;
  currency: string | null;
  status: 'ok' | 'partial' | 'unknown';
  asOf: string; // ISO — when computed (diagnosability + "unknown vs stale", §3.7)
}

/**
 * UI-P1-003 wave 6 (additive): what a machine is FOR, chosen on the create wizard's first step. Recorded on the box record,
 * returned on the box (`environment` on the machine DTO) and written as the `environment` VM tag at a live create. It is a
 * LABEL — it changes no schedule, size, purchase model or idle rule by itself (the wizard sends those as their own fields).
 * The values and the type come from ONE declaration so the trust-boundary whitelist and the compiler cannot disagree.
 */
export const BOX_ENVIRONMENTS = ['dev', 'staging', 'prod', 'ci', 'ml'] as const;
export type BoxEnvironmentV1 = typeof BOX_ENVIRONMENTS[number];
/** The product words for each environment (the create wizard's purpose cards, and later the machine list/detail chip). */
export const BOX_ENVIRONMENT_LABEL: Record<BoxEnvironmentV1, string> = {
  dev: 'Development', staging: 'Test / Staging', prod: 'Production', ci: 'CI / build', ml: 'GPU / ML',
};

/** The org-scoped create request (POST /mt/vms). New fields OPTIONAL — additive contract. */
/** Purchase model of a MANAGED box (BEYOND-SPOT wave C1, owner GATE-A 2026-07-10). `spot` (default) keeps the
 *  scale-to-zero eviction model; `on-demand` is a regular VM — NO eviction/maxPrice/capacity-blocked, real spend
 *  (its OWN live GATE-D). Spot concepts never apply to an on-demand box. */
export type BoxPriorityV1 = 'spot' | 'on-demand';
export const BOX_PRIORITIES: readonly BoxPriorityV1[] = ['spot', 'on-demand'];

export interface CreateBoxRequestV1 {
  name: string; // ^[a-z0-9-]+$, 1..64 (server-enforced)
  accountId: string;
  region: string; // one of CREATE_BOX_REGIONS (server-enforced whitelist)
  size: string; // spot → CREATE_BOX_SIZES (spot-capable); on-demand → any SIZE_CATALOG size (server-enforced)
  priority?: BoxPriorityV1; // default 'spot'. 'on-demand' ⇒ maxPrice REJECTED, size may be non-spot-capable
  confirmOnDemand?: boolean; // C1 §5.5 guardrail: acknowledges an on-demand box whose 24/7 estimate exceeds the
  // org's confirm threshold (the UI retries with this set true after the user confirms the monthly spend)
  maxPrice?: number; // SPOT ONLY: -1 = capacity-only eviction; fractional $/hr cap otherwise (rejected for on-demand)
  project?: string | null;
  sshPublicKey?: string; // REQUIRED by the server when live create is enabled
  osDiskGb?: number; // OS_DISK_GB bounds; default 64
  dataDiskGb?: number; // DATA_DISK_GB bounds; 0/omitted = no data disk
  // LIFE-1 Part D5: attach this KEPT disk (its ARM id, from GET /mt/disks?state=kept) instead of a new one. Real boxes
  // only; exclusive with dataDiskGb > 0; same account, region and a compatible placement — refused before any spend.
  existingDataDiskId?: string;
  publicIp?: boolean; // default true — static Standard SKU (BILLS WHILE ASLEEP; the UI must disclose)
  sshSourceCidr?: string; // REQUIRED when publicIp && live: the ONLY source the NSG's SSH rule admits (codex R1-B4)
  schedule?: ScheduleInput; // OPTIONAL active-hours window set at birth — when enabled the box only runs during
  // its open window (single same-day window, UK tz, ISO days 1..7); the worker converges power from the tags. When
  // omitted/disabled the box keeps the default scale-to-zero (manual start) behaviour. Server re-validates.
  // REQ-BOX-TEMPLATE (additive, optional): the journaled create id. Present ⇒ the server dedupes the attempt on it
  // (a replay of the same id + same payload answers the same box; a different payload is REQUEST_ID_REUSED).
  requestId?: string; // UUID
  // REQ-BOX-TEMPLATE (additive, optional): the template version this create was prefilled from. A kept-disk
  // reference is single-use and is checked against it server-side.
  fromTemplate?: CreateFromTemplateV1;
  provisionMode?: ProvisionModeV1; // DEV per-box choice (M12-mode): 'mock' = safe mock provision (no cloud, no money);
  // 'live' = a REAL Azure spot VM (SPENDS MONEY). The server honours 'live' ONLY when IDLEZERO_ALLOW_LIVE_CREATE is on
  // (else 400 — the deployment gate is the OUTER gate, this field the INNER per-box choice); 'mock' always mocks even
  // when the gate is on; OMITTED follows the gate (backward-compat). The UI offers 'live' only when the gate is on.
  // UI-P1-003 wave 6 (additive, optional): the wizard's purpose (one of BOX_ENVIRONMENTS; anything else → 400). Stored on
  // the box record and written as the `environment` VM tag at a live create.
  environment?: BoxEnvironmentV1;
  // UI-P1-003 wave 6 (additive, optional): what the wizard's answers say the box runs — the M9 WorkloadType enum
  // (interactive | serving | k8s; anything else → 400). Recorded on the box AND applied as its M9 workload from birth — the
  // same write as the box page's Workload type card (PUT /mt/idle/vms/:id/workload), so idle defaults follow it.
  workloadType?: WorkloadType;
  // UI-F-005 (additive, optional): the wizard's idle choice — sleep after 30 or 60 minutes idle, or never. Applied from birth as
  // the box's per-VM M9 idle policy through the SAME write as the box page's Idle auto-sleep card (PUT /mt/idle/vms/:id/policy):
  // 30/60 → { enabled: true, idleThresholdMin }, 'never' → { enabled: false }. OMITTED = the organisation default: nothing is
  // written and the box keeps following the org idle default. Anything else → 400.
  idle?: CreateBoxIdleV1;
  // UI-F-008 (additive, optional): the wake address. The new machine is mapped as `<name>.<the domain>` on the verified domain
  // `domainId` names (one bound to `accountId`), through the SAME mapping the Domains screen makes. Only the wizard sets it — the
  // server never picks a domain on its own. A malformed id → 400 before anything is created; a mapping that cannot be made never
  // fails the create: it is answered as `addressNotMapped`.
  address?: CreateBoxAddressRequestV1;
}

/** UI-F-008 — the wake address a create asks for: the verified domain the machine's name is mapped under. */
export interface CreateBoxAddressRequestV1 {
  domainId: string;
}

/**
 * UI-F-008 — why the wake address a create asked for was not answered as made (the box itself was created):
 *  - `name-not-an-address`: the machine name is not one DNS label (more than 63 characters, or a leading/trailing hyphen);
 *  - `host-taken`: `<name>.<domain>` already wakes another machine (here or in another organisation);
 *  - `domain-not-usable`: the domain is not verified, not in this organisation, or bound to another account;
 *  - `unavailable`: the mapping service is not available on this server;
 *  - `unconfirmed`: the mapping failed and could not be read back — it may exist; check the machine's page;
 *  - `failed`: anything else (the cause is in the server log).
 */
export const CREATE_BOX_ADDRESS_NOT_MAPPED_REASONS = ['name-not-an-address', 'host-taken', 'domain-not-usable', 'unavailable', 'unconfirmed', 'failed'] as const;
export type CreateBoxAddressNotMappedReasonV1 = typeof CREATE_BOX_ADDRESS_NOT_MAPPED_REASONS[number];

/** UI-F-008 — the RESPONSE's wake address when the mapping exists (made now, or already there for this machine). */
export interface CreateBoxAddressV1 {
  host: string;
}

/** UI-F-008 — the RESPONSE's answer when the wake address the request named was not made. */
export interface CreateBoxAddressNotMappedV1 {
  domainId: string;
  reason: CreateBoxAddressNotMappedReasonV1;
}

/**
 * UI-F-005 — the create wizard's idle choices (one declaration, so the server whitelist, the web and the mock cannot disagree).
 * A number is the M9 `idleThresholdMin` the box sleeps after; 'never' turns idle sleep off for this box.
 */
export const CREATE_BOX_IDLE_CHOICES = [30, 60, 'never'] as const;
export type CreateBoxIdleV1 = typeof CREATE_BOX_IDLE_CHOICES[number];

/**
 * UI-F-005 — an ADDITIVE, optional field of the POST /mt/vms RESPONSE: the box was created, but the idle choice the request named
 * could not be applied as its M9 idle policy (it keeps following the organisation default until it is set on its page). Never
 * set when the choice was applied or none was named. `reason` is a fixed, user-safe sentence (the cause is in the server log).
 */
export interface CreateBoxIdleNotAppliedV1 {
  requested: CreateBoxIdleV1;
  reason: string;
}

/**
 * UI-P1-003 wave 6 — an ADDITIVE, optional field of the POST /mt/vms RESPONSE: the box was created, but the workload type the
 * request named could not be applied as its M9 workload (it keeps the default, Serving, until it is set on its page). Never
 * set when the type was applied or none was named. `reason` is a fixed, user-safe sentence (the cause is in the server log).
 */
export interface CreateBoxWorkloadNotAppliedV1 {
  requested: WorkloadType;
  reason: string;
}
/** What POST /mt/vms answers besides the box itself (all optional, additive). */
export interface CreateBoxResponseExtrasV1 {
  workloadNotApplied?: CreateBoxWorkloadNotAppliedV1;
  idleNotApplied?: CreateBoxIdleNotAppliedV1; // UI-F-005
  address?: CreateBoxAddressV1; // UI-F-008: the wake address exists for this box
  addressNotMapped?: CreateBoxAddressNotMappedV1; // UI-F-008: the asked wake address was not made (the box was)
}

/** DEV provision-mode: the per-box mock-vs-real choice, gated by the server's IDLEZERO_ALLOW_LIVE_CREATE (design §3.1). */
export const PROVISION_MODES = ['mock', 'live'] as const;
export type ProvisionModeV1 = typeof PROVISION_MODES[number];

/**
 * Active-hours COST math (DISPLAY-ONLY — the server bill is the source of truth). A scheduled box bills COMPUTE
 * only during its open window, but disk + the static public IP bill 24/7 EVEN WHILE IT SLEEPS — so the saving is
 * always PARTIAL, never "free" (money-honesty, docs/DOMAIN.md §3). These pure helpers drive the create-form
 * savings panel; they are unit-tested and NEVER imply $0 (an unknown figure degrades to null, shown as "—").
 */
const SCHEDULE_HOURS_PER_WEEK = 24 * 7; // 168

/** 'HH:MM' → minutes from midnight, or null if malformed / out of range. */
function parseScheduleHhMm(v: string | undefined): number | null {
  if (!v) return null;
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Hours per WEEK the box runs under this schedule. 0 when disabled, malformed, empty-days, or a non-same-day
 * window (domain: single same-day window, close must be after open — no overnight). Never negative.
 */
export function scheduleActiveHoursPerWeek(s: ScheduleInput | null | undefined): number {
  if (!s || !s.enabled) return 0;
  const open = parseScheduleHhMm(s.openUk);
  const close = parseScheduleHhMm(s.closeUk);
  const days = new Set((s.days ?? []).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7));
  if (open === null || close === null || close <= open || days.size === 0) return 0;
  return ((close - open) / 60) * days.size;
}

/** Fraction of the week the box runs (0..1, clamped). */
export function scheduleDutyCycle(s: ScheduleInput | null | undefined): number {
  return Math.min(1, scheduleActiveHoursPerWeek(s) / SCHEDULE_HOURS_PER_WEEK);
}

/**
 * Monthly cost UNDER the schedule = the 24/7 idle floor (disk + IP, always billed) + the compute portion
 * (running − idle) scaled by the duty cycle. null if either input figure is unknown (never a fabricated $0).
 */
export function estimateScheduledMonthly(runningMonthly: number | null, idleMonthly: number | null, dutyCycle: number): number | null {
  if (runningMonthly === null || idleMonthly === null) return null;
  const compute = Math.max(0, runningMonthly - idleMonthly);
  return idleMonthly + compute * dutyCycle;
}

/** Monthly SAVING vs running 24/7 (the compute not paid while asleep). null if unknown; never negative. */
export function estimateScheduleSavings(runningMonthly: number | null, idleMonthly: number | null, dutyCycle: number): number | null {
  const scheduled = estimateScheduledMonthly(runningMonthly, idleMonthly, dutyCycle);
  if (scheduled === null || runningMonthly === null) return null;
  return Math.max(0, runningMonthly - scheduled);
}


/**
 * BEYOND-SPOT wave C1 — validate the priority/size/maxPrice combination (pure; the server re-checks with this).
 * Rules: on-demand REJECTS maxPrice (not a spot concept); a spot box's size MUST be spot-capable; an on-demand
 * box's size must be a known catalog size (spot-capable or not, e.g. B-series). Imports the catalog lazily via the
 * passed lookups to avoid a circular import with m15. Returns a precise message or null.
 */
export function boxPriorityError(
  priority: BoxPriorityV1 | undefined,
  size: string,
  maxPrice: number | undefined,
  isKnownSize: (s: string) => boolean,
  isSpotCapable: (s: string) => boolean,
): string | null {
  const p = priority ?? 'spot';
  if (p !== 'spot' && p !== 'on-demand') return 'priority must be spot or on-demand';
  if (!isKnownSize(size)) return `unknown size: ${size}`;
  if (p === 'spot' && !isSpotCapable(size)) {
    return `size ${size} cannot be a spot VM (B-series burstable is on-demand only) — pick on-demand or a spot-capable size`;
  }
  if (p === 'on-demand' && maxPrice !== undefined && maxPrice !== null) {
    return 'maxPrice is a spot-only bid ceiling — it does not apply to an on-demand VM';
  }
  return null;
}


/** C1 §5.5 on-demand spend guardrail (pure). NEITHER moves money — both only GATE an on-demand create.
 *  - confirm-over-threshold: if this box's 24/7 monthly estimate exceeds `confirmThresholdUsd` and the request has
 *    not `confirmed`, require an explicit confirmation (the UI shows the amount, retries with confirmOnDemand:true).
 *  - monthly cap: if the org's TOTAL on-demand monthly (existing + this box) would exceed `monthlyCapUsd`, BLOCK.
 * COST-HONESTY: a `null` estimate is UNKNOWN — the guardrail can NEVER prove a threshold/cap breach on an unknown
 * cost, so it does not block on null (null-not-$0). Thresholds of null = that guard is off. */
export type OnDemandGuardDecision =
  | { kind: 'ok' }
  | { kind: 'confirm-required'; thisMonthlyUsd: number; thresholdUsd: number }
  | { kind: 'over-cap'; totalMonthlyUsd: number; capUsd: number };

export function onDemandGuardrailDecision(input: {
  thisMonthlyUsd: number | null;
  existingOnDemandMonthlyUsd: number | null; // sum of the org's already-running on-demand boxes (null = unknown)
  confirmThresholdUsd: number | null;
  monthlyCapUsd: number | null;
  confirmed: boolean;
}): OnDemandGuardDecision {
  const { thisMonthlyUsd, existingOnDemandMonthlyUsd, confirmThresholdUsd, monthlyCapUsd, confirmed } = input;
  // hard cap first (can only enforce when BOTH this + existing are known — never block on an unknown cost)
  if (monthlyCapUsd !== null && thisMonthlyUsd !== null && existingOnDemandMonthlyUsd !== null) {
    const total = existingOnDemandMonthlyUsd + thisMonthlyUsd;
    if (total > monthlyCapUsd) return { kind: 'over-cap', totalMonthlyUsd: total, capUsd: monthlyCapUsd };
  }
  // confirm-over-threshold (only when this box's estimate is known)
  if (!confirmed && confirmThresholdUsd !== null && thisMonthlyUsd !== null && thisMonthlyUsd > confirmThresholdUsd) {
    return { kind: 'confirm-required', thisMonthlyUsd, thresholdUsd: confirmThresholdUsd };
  }
  return { kind: 'ok' };
}


/**
 * REQ-BOX-TEMPLATE (design §3.1/§5) — the readable state of one create attempt, keyed by the request's `requestId`.
 *  - `pending` / `timed-out`: the attempt is open; wait or replay the SAME submission.
 *  - `compensation-unresolved` / `reaped-unresolved`: something may have been created and is not proven removed —
 *    `leftovers` lists it by id.
 *  - `landed-incomplete`: the VM exists but a requested resource is not verified (`boxId` is set).
 *  - `succeeded`: every requested resource was verified; `boxId` is set.
 *  - `deleted`: the box the attempt produced was deleted afterwards.
 *  - `failed-safely`: rejected after reservation and before any Azure write, or every intended resource proven
 *    absent-or-removed — the journal ends and the next submit uses a NEW id.
 */
export type CreateAttemptStateV1 =
  | 'pending' | 'timed-out' | 'compensation-unresolved' | 'landed-incomplete'
  | 'succeeded' | 'deleted' | 'reaped-unresolved' | 'failed-safely';

export interface CreateAttemptLeftoverV1 {
  kind: string;
  id: string;
  name: string;
  status: 'removed' | 'failed' | 'unknown';
}

export interface CreateAttemptStatusV1 {
  requestId: string;
  state: CreateAttemptStateV1;
  boxId: string | null;
  leftovers: CreateAttemptLeftoverV1[];
}

/**
 * REQ-BOX-TEMPLATE (design §3.2): the marker carried in the structured body of a rejection that happened BEFORE any
 * attempt row or reservation existed (400 validation, 402 cap, 409 name taken). It is the ONLY signal that ends the
 * client's create journal besides a `failed-safely` answer; a body without it keeps the journal.
 */
export interface CreateAttemptNoneMarkerV1 {
  attempt: 'none';
}
