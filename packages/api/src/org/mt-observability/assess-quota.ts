/**
 * PURE quota-headroom assessment (§3.6 — zero I/O). The MODEL side is SAFE now (quotaBlockedNow from the mirror's
 * lastStartError); the LIVE per-family vCPU used/limit read is GATE-D (needs creds) — when absent, headroom is
 * NULL with a `live-unavailable` honesty marker, NEVER a fabricated number (DOMAIN §3). Quota is PER family
 * (DOMAIN §4 — distinct from capacity); the recommendation degrades honestly. Reproducible offline (§3.7).
 */
import type {
  QuotaCloudType,
  QuotaFamilyV1,
  QuotaHeadroomAccountV1,
  QuotaHeadroomV1,
  QuotaLiveStatus,
  QuotaRecommendedAction,
} from '../../../../contracts/src/m11-observability';

/** A live quota read for one account (GATE-D — supplied only when ?live=1 + real creds; mocked in tests). */
export interface LiveQuotaRead {
  status: QuotaLiveStatus;
  readFreshnessSec: number | null;
  families: Record<string, { used: number; limit: number }>;
}

export interface QuotaFamilyInput {
  family: string;
  cloudQuotaType: QuotaCloudType;
  managedDemand: number | null; // OUR managed vCPUs in this family (from the mirror) — the demand side
}

export interface QuotaAccountInput {
  accountId: string;
  region: string | null;
  quotaBlockedNow: boolean; // model truth (mirror lastStartError==='quota')
  families: QuotaFamilyInput[];
  live: LiveQuotaRead | null; // null ⇒ no live read (GATE-D / model-only default)
}

export interface QuotaInput {
  correlationId: string;
  accounts: QuotaAccountInput[];
}

/** Below this remaining headroom %, recommend a quota increase. */
const THIN_HEADROOM_PCT = 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function familyHeadroom(fam: QuotaFamilyInput, live: LiveQuotaRead | null): QuotaFamilyV1 {
  if (!live || live.status !== 'ok') {
    const action: QuotaRecommendedAction = 'live-unavailable';
    return { family: fam.family, cloudQuotaType: fam.cloudQuotaType, vcpuUsed: null, vcpuLimit: null, managedDemand: fam.managedDemand, headroomPct: null, recommendedAction: action };
  }
  const usage = live.families[fam.family];
  if (!usage || usage.limit <= 0) {
    return { family: fam.family, cloudQuotaType: fam.cloudQuotaType, vcpuUsed: usage?.used ?? null, vcpuLimit: usage?.limit ?? null, managedDemand: fam.managedDemand, headroomPct: null, recommendedAction: 'live-unavailable' };
  }
  const headroomPct = round2(((usage.limit - usage.used) / usage.limit) * 100);
  const action: QuotaRecommendedAction = headroomPct < THIN_HEADROOM_PCT ? 'request-increase' : 'ok';
  return { family: fam.family, cloudQuotaType: fam.cloudQuotaType, vcpuUsed: usage.used, vcpuLimit: usage.limit, managedDemand: fam.managedDemand, headroomPct, recommendedAction: action };
}

function assessAccount(a: QuotaAccountInput): QuotaHeadroomAccountV1 {
  const liveStatus: QuotaLiveStatus = a.live ? a.live.status : 'live-unavailable';
  return {
    accountId: a.accountId,
    region: a.region,
    quotaBlockedNow: a.quotaBlockedNow,
    families: a.families.map((f) => familyHeadroom(f, a.live)),
    liveStatus,
    readFreshnessSec: a.live?.readFreshnessSec ?? null,
  };
}

export function assessQuotaHeadroom(inp: QuotaInput): QuotaHeadroomV1 {
  return { v: 1, correlationId: inp.correlationId, accounts: inp.accounts.map(assessAccount) };
}
