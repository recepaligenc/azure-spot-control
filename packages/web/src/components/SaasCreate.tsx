import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { SavedSshKeyPicker } from './SavedSshKeyPicker';
import {
  Alert, Anchor, Autocomplete, Badge, Button, Card, Code, Collapse, Group, NumberInput, Radio, SegmentedControl, Select, SimpleGrid, Stack, Switch, Text,
  TextInput, Textarea, UnstyledButton,
} from '@mantine/core';
import {
  CREATE_BOX_MIN_SIZE, CREATE_BOX_REGIONS, SIZE_CATALOG, DATA_DISK_GB, OS_DISK_GB, VM_SIZE_CATEGORY_META, regionLabel, type BoxPriorityV1,
  PLAN_CATALOG_V1, smallestTierForServersV1, formatSizeSpec, sshPublicKeyError, sshSourceCidrError,
  type BoxTemplateV1, type CostEstimateResultV1, type CreateBoxRequestV1, type KeptDisksViewV1, type LiveVmSizeV1, type PlanTierV1,
  type SavedSshKeyV1, type SelectedSizePriceV1, type RegionV1, type CreateBoxResponseExtrasV1,
} from '@idlezero/contracts';
import { SizeExplorer } from './SizeExplorer';
import { PlacementHint, expressPlacementState, type ExpressPlacementState } from './PlacementHint';
import { EXPRESS_NEW_CONNECTION_TEXT } from './ExpressAccountMarks';
import { pickCheapestSpotSize } from '../list-view/pick-cheapest-size';
import { ApiError, api, type BillingMe, type MtDomain, type MtVm } from '../api';
import { AuthContext } from '../auth';
import { clearCreateDraft, loadCreateDraft, saveCreateDraft } from '../lib/createDraft';
import { daysPhrase, holdPurposeWords, knownValue, settingRows, suggestFreeBoxName } from '../lib/boxTemplates';
import {
  clearJournal, journalStorageAvailable, journalVerdict, loadJournal, newRequestId, saveJournal,
  type CreateJournalScope, type CreateJournalV1,
} from '../lib/createJournal';
import type { SaasRole } from './SaasSidebar';
import { CreateJournalBanner, type JournalEnd } from './templates/CreateJournalBanner';
import { ActiveHoursQuestion, type ActiveHoursAnswer } from './templates/ActiveHoursQuestion';
import { useScheduleFields } from './ScheduleFields';
import { keptDiskVerdict } from './templates/keptDiskVerdict';
import { TemplateStartPanel, type DiskChoice, type StartNote } from './templates/TemplateStartPanel';
import { ALERT_A11Y } from './alert-a11y';
import { DataDiskChoice, keptDiskEstimateLine, type DataDiskMode, type KeptCheck } from './lifecycle/DataDiskChoice';
import { debugLog } from '../lib/debug';
import { CreateWizard } from './create/CreateWizard';
import {
  ADDRESS_NOT_MAPPED_WORDS, IDLE_LABEL, WORKLOAD_TYPE_LABEL, effectiveIdleChoice, eligibleWakeDomains, idleChoiceOf, idleRequestFor, initialWizardAnswers,
  scheduleFor, wakeDomainFor, workloadTypeFor, type WakeDomains, type WizardAnswers,
} from './create/wizard-model';

/**
 * Create-box wizard — LAYOUT A of the owner-picked redesign (GATE-B1 create-box-redesign, pick "A" 2026-07-05):
 * a centered ~620px SECTIONED single page (Machine · Storage · Access), labels ABOVE inputs, the three rarely-touched
 * settings (max price · workload · idle) behind a collapsed "Advanced" row, and cost + Create together in one footer
 * bar. The M12 field set / grammars / server contract are UNCHANGED — this was a layout/IA-only wave.
 *
 * Money-honesty unchanged: the server provisions a MOCK unless BOTH IDLEZERO_ALLOW_LIVE_CREATE and the per-run
 * ALLOW_LIVE_VM_CREATE are on (GATE-D); a
 * mock result is BADGED from evidence (the azureId prefix), never passed off as live. Spot-only; min spot-capable
 * size default (B-series can't be spot). RBAC: admin-only (server enforces org-admin — codex R1-M8).
 */
const CAN_CREATE: SaasRole[] = ['admin'];
/** UI-F-005: who may set a box's idle policy at create — the box page's Idle card rule (its CAN_POLICY: org-admin, @OrgRoles('org-admin')).
 *  The server re-checks with the caller's own role; a create by anyone else applies the organisation default. */
const CAN_SET_IDLE: SaasRole[] = ['admin'];
type Workload = 'dev' | 'serving' | 'k8s';

interface AccountOption {
  value: string;
  label: string;
  scopeRg: string | null; // live create places resources in this granted RG; null → show the grant hint (R3-MIN5)
  subscriptionId?: string; // to pre-fill the grant az command for copy-paste (non-secret)
  clientId?: string | null; // the SP application/client id — a PUBLIC identifier, never the secret (non-secret)
  // GRANT-1: what a refused placement score means for this account (PlacementHint's one rule); null if not express.
  expressPermissions?: ExpressPlacementState;
}

/** Format a monthly $ figure in its own currency (locale-aware), or `—` for a null/unknown component (never $0). */
function fmtMonthly(n: number | null, currency: string | null): string {
  if (n === null) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency ?? 'USD', maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency ?? '$'} ${n.toFixed(2)}`; // unknown ISO currency code → still show the number, honestly
  }
}

/**
 * The workload and idle-auto-sleep values the SERVER applies to a newly created box.
 *
 * `serving` with auto-sleep OFF is the backend's deliberate default: a serving box is never slept merely because
 * nobody is logged in. The form displays these because they are what actually happens — see the note in
 * `SaasCreate` for why the controls that used to offer something else are disabled.
 */
const EFFECTIVE_WORKLOAD: Workload = 'serving';
const EFFECTIVE_IDLE = false;

export function SaasCreate({ role, templateId = null, journalPollMs, onManageKeys, onUpgrade, onStartTemplate, onOpenTemplates }: {
  role: SaasRole;
  /** REQ-BOX-TEMPLATE: the template "Start again" opened this form from — its values prefill the form (template > draft > auto-pick). */
  templateId?: string | null;
  /** How often an open create journal is read again (default 10 s; tests shorten it). */
  journalPollMs?: number;
  onManageKeys?: () => void;
  onUpgrade?: () => void;
  /** UI-P1-003 W6: the wizard's "Or start from a saved template" cards start that template (the shell reopens this screen prefilled). */
  onStartTemplate?: (templateId: string) => void;
  /** UI-P1-003 W6: "All templates (rename, delete)" — the Templates screen. */
  onOpenTemplates?: () => void;
}) {
  const [accounts, setAccounts] = useState<AccountOption[] | null>(null);
  const [accountsError, setAccountsError] = useState(false); // load FAILURE ≠ successful empty list (§4.2 states)
  // UI-F-008: the org's domains (GET /v1/mt/domains), read once — the wizard offers the verified ones bound to the chosen account as
  // the new machine's wake address. null = still reading; 'error' = the read failed (said, never shown as "no domain").
  const [domainRows, setDomainRows] = useState<MtDomain[] | 'error' | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [region, setRegion] = useState<string>(CREATE_BOX_REGIONS[0]);
  // M17 — the region picker's options come from the account's LIVE Azure region list (fallback: the static subset).
  const [regionOptions, setRegionOptions] = useState<{ value: string; label: string }[]>(CREATE_BOX_REGIONS.map((r) => ({ value: r, label: regionLabel(r) })));
  const [regionMetadata, setRegionMetadata] = useState<{ accountId: string; regions: RegionV1[] } | null>(null);
  const [size, setSize] = useState<string>(CREATE_BOX_MIN_SIZE);
  // M16 — the SELECTED size's live metadata (from the size explorer's Azure catalog) + its price. The whole-catalog
  // list lives in the explorer modal (searchable/filterable); the form holds only the one chosen size + its price.
  const [selectedMeta, setSelectedMeta] = useState<LiveVmSizeV1 | null>(null);
  const [selectedPrice, setSelectedPrice] = useState<SelectedSizePriceV1 | null>(null);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [osDiskGb, setOsDiskGb] = useState<number>(OS_DISK_GB.default);
  const [dataDiskGb, setDataDiskGb] = useState<number>(DATA_DISK_GB.default);
  // LIFE-1 W6: None · New empty disk · Kept disk. A kept disk sends `existingDataDiskId` with dataDiskGb 0.
  const [diskMode, setDiskMode] = useState<DataDiskMode>(DATA_DISK_GB.default > 0 ? 'new' : 'none');
  const [keptDiskId, setKeptDiskId] = useState<string | null>(null);
  const [keptCheck, setKeptCheck] = useState<KeptCheck>({ ok: false, reason: null, disk: null });
  const [access, setAccess] = useState('public');
  const [sshSourceCidr, setSshSourceCidr] = useState('');
  const [sshPublicKey, setSshPublicKey] = useState('');
  // The SAVED key the current value matches (picker-reported). When set, the raw key text is NOT displayed —
  // a compact label+fingerprint summary renders instead (owner ask 2026-07-19: no wall of base64 + no key
  // comment/e-mail on screen). Display-only: the create request still sends the full public key.
  const [savedKeyMatch, setSavedKeyMatch] = useState<SavedSshKeyV1 | null>(null);
  const [maxPrice, setMaxPrice] = useState<number>(-1);
  // BEYOND-SPOT C1 — purchase model. Spot (default, recommended, scale-to-zero) vs on-demand (regular VM, no
  // eviction/maxPrice, real 24/7 spend). On-demand widens the size list to B-series + hides maxPrice.
  const [priority, setPriority] = useState<BoxPriorityV1>('spot');
  const [confirmMsg, setConfirmMsg] = useState<string | null>(null); // §5.5 on-demand over-threshold confirm
  // ONE size list — every catalog size is shown (owner rule 2026-07-11), each row carrying BOTH the spot and the
  // on-demand price so the user compares before choosing. Purchase-model support is PER SIZE: every Azure size runs
  // on-demand; only spot-CAPABLE sizes can be bought as spot (there is no "spot-only" size in Azure — spot is a
  // discount purchase option on regular sizes). The model is chosen by the radio BELOW, with the unsupported option
  // disabled for the selected size.
  /**
   * WHAT THE SERVER ACTUALLY APPLIES — one definition, because seven places read it (F08 / owner decision D9,
   * answered A-THEN-B on 2026-09-09).
   *
   * The form used to open on `dev` with auto-sleep ON and offer both as choices. Neither value was ever sent: the
   * create request omits them, so every box was created with the server's own defaults — `serving` with
   * auto-sleep OFF, the exact opposite of the display. The screen was telling people something that was not so.
   *
   * Option A of D9: show what will actually apply and disable the controls with the true reason. Option B —
   * sending and persisting the choice — lands WITH the auto-stop enforcement it depends on, because storing a
   * preference nothing reads is inventing a setting.
   *
   * Kept as constants rather than repeated literals: the initial state, the draft restore, the dirty check, the
   * reset and the summary line all have to agree, and five separate literals is how they stop agreeing.
   */
  const [workload, setWorkload] = useState<Workload>(EFFECTIVE_WORKLOAD);
  const [idle, setIdle] = useState(EFFECTIVE_IDLE);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // DEV per-box provision mode (M12-mode): 'mock' (safe, default) vs 'live' (a REAL Azure spot VM — SPENDS MONEY).
  // 'live' is offered ONLY when the server can run one — BOTH IDLEZERO_ALLOW_LIVE_CREATE and the per-run ALLOW_LIVE_VM_CREATE
  // are on (provision-config reports the two together, BOX-GATE-01); the server also enforces it.
  const [provisionMode, setProvisionMode] = useState<'mock' | 'live'>('mock');
  // a kept disk is only for a real box: leaving Live drops the choice rather than leaving an unsendable one selected
  useEffect(() => { if (provisionMode !== 'live' && diskMode === 'kept') { setDiskMode('none'); setKeptDiskId(null); } }, [provisionMode, diskMode]);
  const [liveCreateEnabled, setLiveCreateEnabled] = useState(false); // from GET /mt/vms/provision-config
  const [retryTick, setRetryTick] = useState(0); // bumping re-runs the accounts load (the error state's Retry)
  const [draftRestored, setDraftRestored] = useState(false); // a saved draft was applied on mount (dismissible note)
  const [egressIp, setEgressIp] = useState<string | null>(null); // the detected internet-egress IP (autofill source)
  const [ipSource, setIpSource] = useState<'server' | 'ipify' | null>(null); // named honestly in the field hint
  const [cidrTouched, setCidrTouched] = useState(false); // user's own input is never overwritten (§4.8)
  const [regionTouched, setRegionTouched] = useState(false); // codex R3: the account-load auto-reconcile changes region programmatically — only a USER pick is draft-worthy intent
  // Like regionTouched: once the user picks a size explicitly (explorer / draft), the auto-default picker below
  // NEVER overwrites it. Until then the default size is chosen from the region's LIVE catalog (§4.8, §4.10).
  const [sizeTouched, setSizeTouched] = useState(false);
  const [autoSizeTick, setAutoSizeTick] = useState(0); // drives the "keep refetching while the bulk price warm fills in" retry (mirrors the explorer)
  // The size catalog for the CURRENT account+region, keyed so a stale (other-region) catalog is never trusted, and
  // carrying its SOURCE — only a live/cached catalog knows real restrictions; a static-fallback (Azure unreachable)
  // has restricted:false GUESSES over a small subset and must never block a valid size (codex review 2026-07-25).
  const [regionCatalog, setRegionCatalog] = useState<{ key: string; sizes: LiveVmSizeV1[]; source: 'azure-live' | 'cache' | 'static-fallback'; fetchedAt: string } | null>(null);
  // Bulk spot prices for the current account+region (keyed like regionCatalog), so the DIRECT size-recover effect can
  // re-pick the region's cheapest size from state without another fetch when an explicit pick becomes invalid.
  const [regionPrices, setRegionPrices] = useState<{ key: string; prices: Map<string, { spotHourly: number | null }> } | null>(null);
  const [keyHelpOpen, setKeyHelpOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<(MtVm & CreateBoxResponseExtrasV1) | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The estimate is stored WITH the config key it was computed for, so a stale figure is never shown next to a
  // caption for a different config (codex MAJOR: switching Public→Private must not show the old IP-inclusive number
  // beside "disk"-only text). It renders only while its key matches the current config; otherwise → "Estimating…".
  const [estimate, setEstimate] = useState<{ result: CostEstimateResultV1; key: string } | null>(null);
  const [estimating, setEstimating] = useState(false); // a fetch is in flight (debounced) — dims a matching figure, never hides
  const [estimateError, setEstimateError] = useState(false); // network failure ≠ "$0" — disclosed as "unavailable", never free
  // Plan pre-check (§9.2): opening the create screen fetches the org's plan + usage so an at-cap org
  // sees the upgrade path IMMEDIATELY, not after a failed submit. null = unknown (fetch pending or
  // failed) → FAIL-OPEN for the UI: the pre-check is UX only, the server's 402 still enforces (§9.4 —
  // entitlement is the server's boundary; hiding the form on a lost pre-check would block a paying org).
  const [plan, setPlan] = useState<BillingMe | null>(null);
  // The submit-path 402 (covers a stale/failed pre-check): the server's own message + suggested tier.
  const [limit402, setLimit402] = useState<{ message: string; upgradeTo: string | null } | null>(null);

  // ── REQ-BOX-TEMPLATE (design §3.3) ─────────────────────────────────────────────────────────────────────────────
  // The attempt JOURNAL: the exact request + its requestId, written BEFORE it is sent, so a lost answer or a reload never
  // loses it. An open journal of this org+user is resumed FIRST and replaces the form (no prefill, no second submission).
  const auth = useContext(AuthContext);
  const userId = auth?.user?.username ?? 'unknown';
  const [journalScope, setJournalScope] = useState<CreateJournalScope | null>(null);
  const [journal, setJournal] = useState<CreateJournalV1 | null>(null);
  const [journalChecked, setJournalChecked] = useState(false); // submit stays off until the journal read has answered
  const [journalNote, setJournalNote] = useState<string | null>(null); // why the form is back (a journal ended, editable)
  const [createdFromJournal, setCreatedFromJournal] = useState<{ boxId: string | null; name: string } | null>(null);
  const [journalStorageOk] = useState(journalStorageAvailable);
  // The template this form was started from. `fromProp` = started by "Start again" (its values prefill the form); a draft
  // restored after a Billing detour keeps the template only for what is sent (project, active hours, fromTemplate).
  const [tplId, setTplId] = useState<string | null>(templateId);
  const fromProp = templateId !== null;
  const startedWithTemplate = useRef(templateId !== null); // read once, by the mount-only draft restore
  const [tpl, setTpl] = useState<BoxTemplateV1 | null>(null);
  const [tplError, setTplError] = useState<string | null>(null);
  const [tplTick, setTplTick] = useState(0);
  const [tplApplied, setTplApplied] = useState(false);
  const [heldTemplateSize, setHeldTemplateSize] = useState<string | null>(null); // a prefilled size that must not be silently swapped
  const heldRegionRef = useRef<string | null>(null); // a prefilled region the live region list may not offer
  const [sshNote, setSshNote] = useState<string | null>(null);
  const [onDemandChoice, setOnDemandChoice] = useState<'mock' | 'spot' | null>(null);
  const [diskChoice, setDiskChoice] = useState<DiskChoice | null>(null);
  const [keptView, setKeptView] = useState<KeptDisksViewV1 | null>(null);
  const [keptReadErr, setKeptReadErr] = useState<string | null>(null);
  const [keptTick, setKeptTick] = useState(0);
  // A rejection at submit that concerns the template's old data disk (used up, replaced, held), said IN PLACE next to the
  // question it belongs to — not only in the error banner at the bottom. Cleared by the next submit.
  const [diskSubmitNote, setDiskSubmitNote] = useState<string | null>(null);
  // "Set active hours?" — asked when the template could not read the box's active hours (schedule = Not known). The answer
  // is never defaulted: a box is not silently created without hours.
  const [hoursAnswer, setHoursAnswer] = useState<ActiveHoursAnswer | null>(null);
  const hoursFields = useScheduleFields();

  // ── UI-P1-003 wave 6: the guided wizard (Mock 2) is the default view; the full form below is one click away ("Choose a size
  // directly") and unchanged. A template start (or a restored draft of one) opens the full form, which holds the template panel.
  // The wizard's answers live HERE, so a trip to the full form and back keeps them; they add `environment` and `workloadType`
  // (and the chosen active hours) to the one submission below — only when the wizard is the view that submits.
  const [view, setView] = useState<'wizard' | 'form'>(templateId !== null ? 'form' : 'wizard');
  const [wizard, setWizard] = useState<WizardAnswers>(initialWizardAnswers);
  const openFullForm = () => { debugLog('create.view', { from: 'wizard', to: 'form', step: wizard.step + 1 }); setView('form'); };

  const allowed = CAN_CREATE.includes(role);
  // clearIfFree: an EXPLICIT re-check may clear a sticky submit-402 when the fresh authoritative read
  // shows capacity again (a box was deleted, the plan upgraded elsewhere) — so a 402 can never poison
  // the mounted screen forever (codex R1-F3). The automatic post-402 refresh does NOT auto-clear
  // (the 402 was just as authoritative; silently flip-flopping the banner would invite a retry loop).
  // Reads are SEQUENCED by a generation counter: only the newest in-flight read may write state, so an
  // older at-cap response can never land after a newer all-clear and re-block the form (codex R2 minor).
  const planReqSeq = useRef(0);
  const refreshPlan = (clearIfFree: boolean) => {
    const seq = ++planReqSeq.current;
    return api.billing.me().then(
      (v) => {
        if (seq !== planReqSeq.current) return; // superseded by a newer read (or unmounted) — stale never wins
        setPlan(v);
        const ms = v.entitlement.maxServers;
        if (clearIfFree && v.canGrow && (ms === null || v.usage.servers < ms)) setLimit402(null);
      },
      () => {}, // pre-check unavailable → no banner; the server still enforces on submit
    );
  };
  useEffect(() => {
    if (!allowed) return;
    void refreshPlan(false);
    // Invalidate in-flight reads on unmount. planReqSeq is a request-generation COUNTER, not a DOM ref —
    // reading its live value at cleanup time is the point; the rule's stale-ref concern targets nodes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { planReqSeq.current++; };
  }, [allowed]);
  useEffect(() => {
    if (!allowed) return;
    setAccountsError(false);
    api.mt
      .accounts()
      .then((rows) => {
        const opts = rows.filter((a) => a.cloud === 'azure').map((a) => ({ value: a.id, label: `${a.name} · ${a.identity}`, scopeRg: a.scopeRg ?? null, subscriptionId: a.subscriptionId, clientId: a.clientId ?? null,
          expressPermissions: expressPlacementState(a) }));
        setAccounts(opts);
        // a RESTORED draft may reference a since-deleted/foreign account — keep it only if it still exists
        // (codex: submitting a stale account id would 4xx server-side; never let the form claim it's valid)
        setAccountId((cur) => (cur && opts.some((o) => o.value === cur) ? cur : opts[0]?.value ?? null));
      })
      .catch(() => {
        setAccounts(null); // codex cbr-R1: a FAILED load must not masquerade as "no accounts connected"
        setAccountsError(true);
      });
  }, [allowed, retryTick]);
  useEffect(() => {
    if (!allowed) return undefined;
    let live = true;
    const t0 = performance.now();
    Promise.resolve().then(() => api.mt.domains()).then(
      (rows: unknown) => {
        // An answer that is not a list is NOT "no domains": it is an unreadable answer, shown as the error state
        // ("Couldn't read your domains…"), never thrown from here as an unhandled rejection.
        if (!Array.isArray(rows)) {
          debugLog('create.wake.domains', { ok: false, malformed: true, ms: Math.round(performance.now() - t0) });
          if (live) setDomainRows('error');
          return;
        }
        const list = rows as MtDomain[];
        debugLog('create.wake.domains', { ok: true, count: list.length, verified: list.filter((d) => d.ownership === 'verified').length, ms: Math.round(performance.now() - t0) });
        if (live) setDomainRows(list);
      },
      (e: unknown) => {
        debugLog('create.wake.domains', { ok: false, status: e instanceof ApiError ? e.status : null, ms: Math.round(performance.now() - t0) });
        if (live) setDomainRows('error');
      },
    );
    return () => { live = false; };
  }, [allowed]);

  // Owner-requested guidance (2026-07-05): the CIDR field auto-fills with the caller's INTERNET EGRESS IP as /32.
  // Two-source chain (owner bug: on localhost the server only sees the LAN/bridge address — e.g. 172.22.0.1 —
  // which an Azure NSG could never use): (1) the server's proxy-aware caller IP, used ONLY when it is public;
  // (2) else a browser-side lookup via ipify.org (3s bound, validated IPv4) — the BROWSER's egress is exactly
  // what Azure will see. Autofill never overwrites a typed value; total failure just leaves the field manual.
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    // Hoisted so the effect's CLEANUP can reach it: an unmount must STOP the in-flight lookup, not
    // merely suppress its setState. Aborting also rejects the pending fetch, so the `finally` below
    // runs and the abort timer is cleared on that path too.
    let ctrl: AbortController | null = null;
    const apply = (ip: string, source: 'server' | 'ipify') => {
      if (cancelled || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return;
      setEgressIp(ip);
      setIpSource(source);
      setSshSourceCidr((cur) => (cur === '' ? `${ip}/32` : cur));
    };
    (async () => {
      try {
        const { ip, private: isPrivate } = await api.myIp();
        if (ip && !isPrivate) return apply(ip, 'server');
      } catch {
        /* fall through to the browser-side lookup */
      }
      if (cancelled) return; // unmounted during the server lookup — never open a second request
      try {
        const c = new AbortController();
        ctrl = c;
        const timer = setTimeout(() => c.abort(), 3000);
        try {
          const res = await fetch('https://api.ipify.org?format=json', { signal: c.signal });
          if (!res.ok) return;
          const { ip } = (await res.json()) as { ip?: string };
          if (ip) apply(ip, 'ipify');
        } finally {
          // MUST be `finally`. Previously `clearTimeout` sat after the `await`, so a REJECTED fetch
          // (offline, blocked egress, or a test stubbing fetch to throw) jumped straight to the outer
          // `catch` and left this 3s timer alive. It then fired `abort()` long after the component was
          // gone — under jsdom, after the test environment was torn down, which surfaced as the
          // intermittent "every test passed but the run exits 1" (flakeFinding_web_suite_2026_07_19).
          clearTimeout(timer);
        }
      } catch {
        /* assist only — no autofill; the field stays manual with its hint */
      }
    })();
    return () => {
      cancelled = true;
      ctrl?.abort();
    };
  }, [allowed]);

  // ── REQ-BOX-TEMPLATE: journal read, template load, the re-attach question ────────────────────────────────────────
  // The journal of THIS org and user is read once; an open one replaces the form (resumed FIRST, design §3.3 (b)).
  useEffect(() => {
    if (!allowed) return undefined;
    let live = true;
    Promise.resolve(api.orgContext?.()).catch(() => undefined).then((ctx) => {
      if (!live) return;
      const scope: CreateJournalScope = { orgId: ctx?.orgId ?? '-', userId };
      setJournalScope(scope);
      const open = loadJournal(scope);
      if (open) setJournal(open);
      setJournalChecked(true);
    });
    return () => { live = false; };
  }, [allowed, userId]);

  useEffect(() => {
    if (!tplId) { setTpl(null); return undefined; }
    let live = true;
    setTplError(null);
    Promise.resolve(api.mt.boxTemplates.get(tplId)).then(
      (t) => { if (live) setTpl(t); },
      (e: unknown) => { if (live) setTplError(e instanceof Error ? e.message : 'the template could not be read'); },
    );
    return () => { live = false; };
  }, [tplId, tplTick]);

  const tplDisk = tpl ? knownValue(tpl.settings.dataDisk) : undefined;
  // Only a template START asks the question; a draft restored after a Billing detour keeps the values the person left.
  const wantsKeptRead = fromProp && tpl !== null && tplDisk?.kind === 'kept' && tpl.reference?.state === 'available' && priority !== 'on-demand';
  useEffect(() => {
    if (!wantsKeptRead) return undefined;
    let live = true;
    setKeptView(null);
    setKeptReadErr(null);
    Promise.resolve(api.mt.disks.kept()).then(
      (v) => { if (live) setKeptView(v); },
      (e: unknown) => { if (live) setKeptReadErr(e instanceof Error ? e.message : 'the read failed'); },
    );
    return () => { live = false; };
  }, [wantsKeptRead, keptTick]);
  const verdict = useMemo(
    () => (fromProp && tpl ? keptDiskVerdict({ template: tpl, view: keptView, readError: keptReadErr, accountId, region, priority }) : ({ kind: 'not-applicable' } as const)),
    [fromProp, tpl, keptView, keptReadErr, accountId, region, priority],
  );
  const verdictLoading = wantsKeptRead && keptView === null && keptReadErr === null;
  // The question is asked once; re-attach is the cheaper, data-keeping default and stays visible and changeable.
  useEffect(() => { if (verdict.kind !== 'ask') setDiskChoice(null); }, [verdict.kind]);
  const effectiveDiskChoice: DiskChoice | null = verdict.kind === 'ask' ? diskChoice ?? 'reattach' : null; // derived, so the very first render of the question is already answered
  const reattachDisk = verdict.kind === 'ask' && effectiveDiskChoice === 'reattach' ? verdict.disk : null;
  const estDataDiskGb = reattachDisk ? 0 : dataDiskGb; // what is priced: a re-attached disk is not a new disk (it already bills)

  // PREFILL, precedence template > stored draft > auto-pick (design §3.3 (c)): runs once, after the accounts, the template
  // and the journal read have answered. Values are set with their `touched` flags so the auto-pickers never replace them;
  // one that is no longer offered stays selected and is said (see `startNotes`). CIDR is never copied (it is not saved).
  useEffect(() => {
    if (!fromProp || !tpl || !accounts || tplApplied || !journalChecked || journal) return;
    setTplApplied(true);
    const st = tpl.settings;
    const acc = knownValue(st.accountId);
    if (acc !== undefined) setAccountId(acc);
    const rg = knownValue(st.region);
    if (rg !== undefined) { heldRegionRef.current = rg; setRegion(rg); setRegionTouched(true); }
    const sz = knownValue(st.size);
    if (sz !== undefined) { setSize(sz); setSizeTouched(true); setHeldTemplateSize(sz); }
    const pr = knownValue(st.priority);
    if (pr !== undefined) setPriority(pr);
    const mp = knownValue(st.maxPrice);
    if (typeof mp === 'number') setMaxPrice(mp);
    const os = knownValue(st.osDiskGb);
    if (os !== undefined) setOsDiskGb(os);
    const ip = knownValue(st.publicIp);
    if (ip !== undefined) setAccess(ip ? 'public' : 'private');
    const dd = knownValue(st.dataDisk);
    if (dd?.kind === 'none') { setDiskMode('none'); setDataDiskGb(0); }
    else if (dd) { setDiskMode('new'); setDataDiskGb(dd.sizeGb); } // a kept disk's question is asked below; its size is the fallback
  }, [fromProp, tpl, accounts, tplApplied, journalChecked, journal]);

  // The saved SSH key is a REFERENCE: it is resolved through the caller's own key list. Not visible / unreadable → said.
  useEffect(() => {
    if (!fromProp || !tplApplied || !tpl) return undefined;
    const k = knownValue(tpl.settings.sshKey);
    if (!k) { setSshNote('The SSH key was not known when the template was saved — choose a key below.'); return undefined; }
    if (k.kind === 'none') { setSshNote('This template had no SSH key — add one below.'); return undefined; }
    let live = true;
    Promise.resolve(api.sshKeys.list()).then(
      (list) => {
        if (!live) return;
        const found = [...list.personal, ...list.org].find((x) => x.id === k.keyId);
        if (found) { setSshPublicKey(found.publicKey); setSshNote(null); }
        else setSshNote('The saved SSH key is not available to you any more — choose a key below.');
      },
      () => { if (live) setSshNote('Could not read your saved SSH keys — choose a key below.'); },
    );
    return () => { live = false; };
  }, [fromProp, tplApplied, tpl]);

  // The suggested name: the template's name with the first free number (a name is never silently taken).
  useEffect(() => {
    if (!fromProp || !tplApplied || !tpl) return undefined;
    let live = true;
    const suggest = (taken: string[]) => { if (live) setName((cur) => (cur === '' ? suggestFreeBoxName(tpl.name, taken) : cur)); };
    Promise.resolve(api.mt.vms.list()).then((rows) => suggest((rows ?? []).map((r) => r.name)), () => suggest([]));
    return () => { live = false; };
  }, [fromProp, tplApplied, tpl]);

  // Mode from the source (design §3.3 (c)): a REAL source is created for real — never silently as a mock. A real
  // ON-DEMAND source cannot be recreated live yet: the person chooses a mock box or a real spot box.
  const isOnDemandRealSource = !!tpl && tpl.source.kind === 'real' && knownValue(tpl.settings.priority) === 'on-demand';
  const needsLive = fromProp && !!tpl && tpl.source.kind === 'real' && !(isOnDemandRealSource && onDemandChoice === 'mock');
  useEffect(() => { if (tplApplied && needsLive && liveCreateEnabled) setProvisionMode('live'); }, [tplApplied, needsLive, liveCreateEnabled]);
  useEffect(() => {
    if (!tplApplied || !isOnDemandRealSource) return;
    if (onDemandChoice === 'mock') { setPriority('on-demand'); setProvisionMode('mock'); }
    else if (onDemandChoice === 'spot') setPriority('spot');
  }, [tplApplied, isOnDemandRealSource, onDemandChoice]);

  // §4.8 grammar: a data disk is an INTEGER 0 (none) or DATA_DISK_GB.min..max — anything else is not a creatable
  // managed disk (the server rejects it too: @IsInt + the 0-or-32..4095 rule). We mirror the FULL grammar (not just
  // the 1..31 gap) so the invariant "never quote an uncreatable config" holds for decimals/over-max too (codex r4).
  // Declared BEFORE the estimate effect because the effect gates on it (an uncreatable config is never quoted).
  // LIFE-1 W6: "New empty disk" is a real disk — 0 is not "none" there (None is its own choice), so it is an error.
  const dataDiskError = reattachDisk ? null : // a re-attached disk adds no new disk: its size is the old disk's
    !Number.isInteger(dataDiskGb) || dataDiskGb < DATA_DISK_GB.none || dataDiskGb > DATA_DISK_GB.max ||
    (dataDiskGb > DATA_DISK_GB.none && dataDiskGb < DATA_DISK_GB.min) || (diskMode === 'new' && dataDiskGb === DATA_DISK_GB.none)
      ? `${DATA_DISK_GB.min}–${DATA_DISK_GB.max} GiB (choose None for no data disk)` : null;

  useEffect(() => {
    let live = true;
    setSelectedPrice(null); // clear synchronously — a region/size change must NOT show the prior selection's rate (codex)
    // M16 — price the SELECTED size only (one Retail call; the whole-catalog list is specs-only). Defensive: if the
    // client lacks the method (partial-mock test), fail soft — no price line, the form still works.
    Promise.resolve(api.mt.cost.sizePrice?.(region, size))
      .then((p) => { if (live && p) setSelectedPrice(p); })
      .catch(() => { if (live) setSelectedPrice(null); });
    return () => { live = false; };
  }, [region, size]);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    // M17 — the account's LIVE region list. On an account switch we MUST reconcile (codex M17 #3): install the new
    // options, keep the selected region only if the NEW subscription offers it (else pick its first), reset the live
    // size meta (it was the old account's), and on a fetch failure install the static fallback — never keep another
    // account's regions labelled as this one's.
    const fallback: RegionV1[] = CREATE_BOX_REGIONS.map((r) => ({ name: r, displayName: regionLabel(r), geographyGroup: null }));
    const apply = (regions: RegionV1[]) => {
      if (!live) return;
      const opts = regions.map((r) => ({ value: r.name, label: r.displayName }));
      setRegionOptions(opts);
      setRegionMetadata({ accountId, regions });
      // a region prefilled from a template that this subscription no longer offers is HELD with an error, never swapped
      setRegion((cur) => (opts.some((o) => o.value === cur) || heldRegionRef.current === cur ? cur : (opts[0]?.value ?? cur)));
      setSelectedMeta(null);
    };
    Promise.resolve(api.mt.cost.regions?.(accountId))
      .then((r) => apply(r?.regions?.length ? r.regions : fallback))
      .catch(() => apply(fallback));
    return () => { live = false; };
  }, [accountId]);

  // DEV provision-mode config: is the server's live-create gate on? Drives whether "live" is selectable. If the gate
  // is OFF we also force the mode back to 'mock' so the client never sends a 'live' the server would refuse.
  useEffect(() => {
    let live = true;
    Promise.resolve(api.mt.vms.provisionConfig?.())
      .then((c) => { if (live && c) { setLiveCreateEnabled(c.liveCreateEnabled); if (!c.liveCreateEnabled) setProvisionMode('mock'); } })
      .catch(() => { if (live) { setLiveCreateEnabled(false); setProvisionMode('mock'); } });
    return () => { live = false; };
  }, []);

  // GRANT-1 W4: an express account still on an older permission set cannot create a box, and the server's capability
  // status says why ("… update the permissions …"). Read for the SELECTED account only; it only explains — the Live
  // option's enablement stays with the server switches above. Best-effort: no answer shows no reason.
  const [createCapability, setCreateCapability] = useState<{ accountId: string; reason: string } | null>(null);
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    Promise.resolve(api.mt.capabilities?.(accountId))
      .then((rows) => {
        const create = Array.isArray(rows) ? rows.find((row) => row.key === 'create') : undefined;
        if (live) setCreateCapability(create && !create.effective && create.reason?.includes('update the permissions') ? { accountId, reason: create.reason } : null);
      })
      .catch(() => { if (live) setCreateCapability(null); });
    return () => { live = false; };
  }, [accountId]);
  const createUpdateReason = createCapability && createCapability.accountId === accountId ? createCapability.reason : null;

  // A fresh price-warm cycle whenever the account or region changes (mirrors the explorer's reset).
  useEffect(() => { setAutoSizeTick(0); }, [accountId, region]);
  // AUTO-DEFAULT SIZE — keep the region and size defaults CONSISTENT: the default box is the cheapest CREATABLE
  // spot size for the CURRENT account+region (owner decision 2026-07-25). This is the root fix for the
  // restricted-default bug: the static CREATE_BOX_MIN_SIZE was defaulted blindly, so a size the subscription
  // cannot deploy in the selected region (e.g. "Standard_D2as_v5 is restricted in eastus") reached Create and
  // failed. Now the default is chosen from the region's LIVE catalog and can NEVER be a restricted size.
  // FETCH ONLY (no picking): the catalog (validation authority) and the bulk prices are fetched INDEPENDENTLY and
  // each stored the moment it resolves — so a hanging/slow price feed can NEVER leave the selected size unvalidated
  // (the request layer has no timeout — codex 2026-07-25). The state-derived pick/recover effect below consumes them.
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = `${accountId}|${region}`;
    const retry = (ms: number) => { if (autoSizeTick < 6) timer = setTimeout(() => { if (live) setAutoSizeTick((t) => t + 1); }, ms); };
    const catP = Promise.resolve(api.mt.cost.vmSizes?.(accountId, region)).catch(() => null);
    const priceP = Promise.resolve(api.mt.cost.sizes?.(region)).catch(() => null);
    catP.then((catalog) => {
      if (!live) return;
      if (!catalog?.sizes?.length) { retry(4000 + autoSizeTick * 2000); return; } // transient catalog failure → retry, don't strand
      // Never DOWNGRADE an authoritative stored catalog to a static-fallback for the same region: if Azure blips to
      // unreachable between fetches, keep the real restrictions we already have rather than erasing the block (codex).
      setRegionCatalog((prev) =>
        prev && prev.key === key && prev.source !== 'static-fallback' && catalog.source === 'static-fallback'
          ? prev
          : { key, sizes: catalog.sizes, source: catalog.source, fetchedAt: catalog.fetchedAt });
    });
    priceP.then((priceList) => {
      if (!live) return;
      setRegionPrices({ key, prices: new Map((priceList?.sizes ?? []).map((p) => [p.size, { spotHourly: p.spotHourly }])) });
    });
    // Warm-refetch DECISION only (this waits for both, but it never gates the storage above): while spot-price coverage
    // is low the feed is still warming (~1 min), so poll again until ~95% priced so the untouched default settles on
    // the true cheapest. Best-effort — a feed that never fully warms just leaves the default at the cheapest KNOWN price.
    Promise.all([catP, priceP]).then(([catalog, priceList]) => {
      if (!live || !catalog?.sizes?.length) return;
      const priceBy = new Map((priceList?.sizes ?? []).map((p) => [p.size, p.spotHourly]));
      const spotable = catalog.sizes.filter((z) => !z.restricted && z.spotCapable);
      const priced = spotable.filter((z) => priceBy.get(z.name) != null).length;
      if (spotable.length > 0 && priced < spotable.length * 0.95) retry(8000 + autoSizeTick * 5000);
    });
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [accountId, region, autoSizeTick]);

  // Live pre-create monthly estimate — recomputed (debounced ~400ms) whenever a cost-moving knob changes: size,
  // region, either disk, or public-vs-private (the IP is a 24/7 billable). maxPrice/name/SSH don't move the bill, so
  // they don't retrigger. The stale-fetch guard (cancelled) keeps a slow earlier response from overwriting a newer
  // one. On failure the block discloses "unavailable" — it NEVER falls back to $0 (DOMAIN §3). We do NOT quote an
  // INVALID config (dataDiskError): an uncreatable 1..31-GiB disk must never produce a number (codex round-3).
  useEffect(() => {
    if (!allowed || dataDiskError) { setEstimating(false); return; }
    let cancelled = false;
    setEstimating(true);
    setEstimateError(false);
    const publicIp = access === 'public';
    const key = `${region}|${size}|${osDiskGb}|${estDataDiskGb}|${publicIp}|${priority}`; // priority moves the rate → part of the key (codex)
    const timer = setTimeout(() => {
      const t0 = performance.now();
      debugLog('create.estimate.requested', { size, region, priority, publicIp, dataDiskGb: estDataDiskGb });
      api.mt.cost
        .estimate({ region, size, osDiskGb, dataDiskGb: estDataDiskGb, publicIp, priority })
        .then((r) => {
          debugLog('create.estimate.answered', { status: r?.status ?? null, ms: Math.round(performance.now() - t0) });
          if (!cancelled) { setEstimate({ result: r, key }); setEstimating(false); }
        })
        .catch(() => {
          debugLog('create.estimate.failed', { ms: Math.round(performance.now() - t0) });
          if (!cancelled) { setEstimateError(true); setEstimating(false); }
        });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [allowed, dataDiskError, region, size, osDiskGb, estDataDiskGb, access, priority]);
  // the estimate to DISPLAY: only when its key matches the CURRENT config AND the config is valid (else a config
  // change is mid-flight, or the data disk is invalid → null, so no stale/invalid number is shown)
  const estimateKey = `${region}|${size}|${osDiskGb}|${estDataDiskGb}|${access === 'public'}|${priority}`;
  const est = !dataDiskError && estimate && estimate.key === estimateKey ? estimate.result : null;

  // §4.8 typed-field errors — shown only after the user typed something (a valid prefix is progress, not an error)
  const nameError = name && !/^[a-z0-9-]+$/.test(name) ? 'lowercase letters, digits and hyphen only' : null;
  const keyError = sshPublicKey ? sshPublicKeyError(sshPublicKey) : null;
  const cidrError = access === 'public' && sshSourceCidr ? sshSourceCidrError(sshSourceCidr) : null;

  const selectedAccount = accounts?.find((a) => a.value === accountId) ?? null;
  const noScope = !!selectedAccount && !selectedAccount.scopeRg; // live create needs the RG grant (server: no-granted-scope)
  // The server's "update the permissions" reason cannot help a whole-subscription express connection (SCOPE=RG): it is
  // given the accounts screen's remedy instead (codex 5W2-B4, the same class as the placement hint).
  const liveCreateReason = createUpdateReason && selectedAccount?.expressPermissions === 'new-connection' ? EXPRESS_NEW_CONNECTION_TEXT : createUpdateReason;
  const [showGrantHelp, setShowGrantHelp] = useState(false); // "how do I grant it?" disclosure on the create-permission notice
  const [grantRg, setGrantRg] = useState(''); // the RG the operator will grant on + set as scope — live-fills the az command
  const [rgSuggestions, setRgSuggestions] = useState<string[]>([]); // best-effort discovery (managed-box RGs); may be empty on a fresh account
  const [scopeSaving, setScopeSaving] = useState(false);
  const [scopeSaveErr, setScopeSaveErr] = useState<string | null>(null);
  const [scopeSaved, setScopeSaved] = useState<string | null>(null); // the RG just written to the account's scope (keeps the guidance visible with a "next: grant + verify" note)
  // Set the entered RG as THIS account's scope (guidance step 2), in-place — the same org-admin, audited endpoint
  // Manage → scope uses. NOTE: changing scope intentionally clears the prior Network-Contributor DECLARATION (that
  // grant was on the OLD RG), so after this the operator still runs the command above (grant both roles on the new
  // RG) + Verify — the success note says exactly that. Local state is updated so the command + noScope reflect it.
  const setAsAccountScope = () => {
    const rg = grantRg.trim();
    if (!rg || !accountId) return;
    setScopeSaving(true);
    setScopeSaveErr(null);
    api.mt.accounts.update(accountId, { scopeRg: rg }).then(
      () => {
        setScopeSaving(false);
        setScopeSaved(rg);
        setAccounts((prev) => (prev ? prev.map((a) => (a.value === accountId ? { ...a, scopeRg: rg } : a)) : prev));
      },
      (e: unknown) => { setScopeSaving(false); setScopeSaveErr(e instanceof Error ? e.message : 'Couldn’t set the account scope'); },
    );
  };
  // Discover selectable resource groups for the grant command (best-effort). The endpoint lists RGs that already
  // hold MANAGED boxes, so a brand-new account returns none — then the operator just types the RG they'll create.
  // FAIL-OPEN: any error leaves suggestions empty (free text still works); never blocks the screen.
  useEffect(() => {
    if (!noScope || !accountId || !showGrantHelp) return;
    let alive = true;
    api.mt.accounts
      .resourceGroups(accountId)
      .then((r) => { if (alive) setRgSuggestions((r.resourceGroups ?? []).map((g) => g.resourceGroup)); })
      .catch(() => { if (alive) setRgSuggestions([]); });
    return () => { alive = false; };
  }, [noScope, accountId, showGrantHelp]);

  // Size validity vs the LIVE catalog (codex review 2026-07-25): only trust the catalog when it is for the CURRENT
  // account+region (a stale one must never validate). Before the catalog loads it is `null` → we can't PROVE invalid,
  // so we don't block (honest degrade; the server guards). The checks are PRIORITY-AWARE: `restricted`/absent means
  // Azure won't deploy the size on ANY purchase model, but spot-capability only matters when buying as spot — so the
  // on-demand path is never falsely blocked for a non-spot size (codex round-2).
  const currentCat = regionCatalog && regionCatalog.key === `${accountId}|${region}` ? regionCatalog : null;
  // AUTHORITATIVE sizes carry REAL Azure restrictions — live, or a cache still within the catalog's 1-day TTL. NOT
  // authoritative: a static-fallback (Azure unreachable → restricted:false guesses over a small subset), OR a cache
  // the server served past its TTL because a refresh failed (arbitrarily stale → its restrictions may be obsolete,
  // codex round-5). Either non-authoritative case degrades like "not loaded yet": no block, the server still guards.
  const CATALOG_MAX_AGE_MS = 26 * 3600_000; // the 1-day cache TTL + a little clock grace
  const catalogAuthoritative = !!currentCat && (
    currentCat.source === 'azure-live' ||
    (currentCat.source === 'cache' && Date.now() - new Date(currentCat.fetchedAt).getTime() < CATALOG_MAX_AGE_MS)
  );
  const liveCatalog = currentCat && catalogAuthoritative ? currentCat.sizes : null;
  const selectedInCatalog = liveCatalog?.find((z) => z.name === size) ?? null;
  const isSpot = priority === 'spot';
  // Spot-eligibility for a size: an authoritative catalog is definitive (absent ⇒ not creatable here ⇒ not spot),
  // so no stale previous-region meta leaks into the radio/badge; otherwise fall back to the selected-size live meta,
  // then the static catalog, then assume capable (a D-series default) before an authoritative catalog loads.
  const spotCapableOf = (sz: string): boolean => {
    if (liveCatalog) return liveCatalog.find((z) => z.name === sz)?.spotCapable ?? false;
    return selectedMeta?.name === sz ? selectedMeta.spotCapable : (SIZE_CATALOG.find((e) => e.size === sz)?.spotCapable ?? true);
  };
  // No size is creatable at all here for the current purchase model (spot → needs a non-restricted spot-capable size;
  // on-demand → any non-restricted size). Blocks Create with a "pick another region" message.
  const noCreatableSize = !!liveCatalog && (
    isSpot ? liveCatalog.every((z) => z.restricted || !z.spotCapable) : liveCatalog.every((z) => z.restricted)
  );
  // The SELECTED size can't be created here: absent/restricted (any model), or not spot-capable while buying spot.
  const sizeUnavailable = !!liveCatalog && !noCreatableSize &&
    (selectedInCatalog === null || selectedInCatalog.restricted || (isSpot && !selectedInCatalog.spotCapable));

  // STATE-DERIVED auto-default + recover (owner rule 2026-07-25): pick the region's cheapest creatable spot size from
  // the AUTHORITATIVE catalog + prices already in state — no fetch here, so it re-runs (and refines) the instant the
  // catalog or the warming prices land, and it can never be stranded by a hanging request (codex). Two modes:
  //  • UNTOUCHED default → keep it on the region's cheapest as prices fill in.
  //  • TOUCHED but now INVALID (region switched to one where the pick is restricted/absent/not-spot) → RECOVER by
  //    switching to the cheapest valid spot size ("switch to the best available"). When NO spot-capable replacement
  //    exists, we keep the pick and the red message forces a manual reselection (the owner's "force" branch).
  // Gated on `liveCatalog` (authoritative) so a static-fallback / stale catalog never auto-picks from guesses.
  const currentPrices = regionPrices && regionPrices.key === `${accountId}|${region}` ? regionPrices.prices : null;
  // REQ-BOX-TEMPLATE: a size prefilled from a template that is not creatable here stays selected with the red message
  // (submit is off) — the recover below would otherwise swap it silently for another size.
  const holdsTemplateSize = heldTemplateSize !== null && size === heldTemplateSize;
  useEffect(() => {
    if (!liveCatalog) return;
    const pick = pickCheapestSpotSize(liveCatalog, currentPrices ?? new Map(), CREATE_BOX_MIN_SIZE);
    if (!sizeTouched) {
      if (pick && pick.name !== size) { setSize(pick.name); setSelectedMeta(pick); }
    } else if (sizeUnavailable && pick && !holdsTemplateSize) {
      setSize(pick.name); setSelectedMeta(pick); setSizeTouched(false);
    }
  }, [liveCatalog, currentPrices, sizeTouched, sizeUnavailable, size, holdsTemplateSize]);

  // REQ-BOX-TEMPLATE: what keeps a template start from being submitted — each of these is also SAID (see `startNotes`)
  const tplMissingAccount = fromProp && tplApplied && !!tpl && knownValue(tpl.settings.accountId) !== undefined && accounts !== null && !accounts.some((o) => o.value === accountId);
  const tplMissingRegion = fromProp && tplApplied && heldRegionRef.current !== null && region === heldRegionRef.current
    && regionMetadata?.accountId === accountId && !regionOptions.some((o) => o.value === region);
  const liveBlocked = needsLive && (!liveCreateEnabled || provisionMode !== 'live');
  const tplBlocked = fromProp && (
    tplError !== null || tpl === null || !tplApplied || tplMissingAccount || tplMissingRegion || liveBlocked
    || (isOnDemandRealSource && onDemandChoice === null)
  );
  const hoursUnknown = !!tpl && tpl.settings.schedule.kind === 'unknown';
  const hoursBlocked = hoursUnknown && hoursAnswer === null;
  const complete =
    !tplBlocked && !hoursBlocked && !!accountId && !!name && !nameError && !dataDiskError && !!sshPublicKey && !keyError &&
    (diskMode !== 'kept' || keptCheck.ok) && // only a kept disk verified to fit is ever sent
    !sizeUnavailable && !noCreatableSize &&
    (access === 'private' || (!!sshSourceCidr && !cidrError));

  // Plan-cap state: at cap (or past due, or the server said 402) the Create button is DISABLED with a visible
  // upgrade affordance — never a dead button that errors (§9.2). maxServers === null = unlimited (wire Infinity).
  const maxServers = plan?.entitlement.maxServers ?? null;
  const atCap = plan != null && maxServers !== null && plan.usage.servers >= maxServers;
  const pastDue = plan != null && !plan.canGrow;
  const planBlocked = atCap || pastDue || !!limit402;

  // UI-P1-003 W6: the wizard keeps the server's on-demand gate in view — a LIVE on-demand create fails closed on the server
  // (mt-vms.service.ts), so the wizard never submits one; on-demand stays available for a mock create.
  const wizardOnDemandLive = view === 'wizard' && priority === 'on-demand' && provisionMode === 'live';
  // UI-F-008: the wake-address domains of the chosen account, and the one the wizard's create names (the only one, or the pick).
  const wake: WakeDomains = domainRows === null ? { state: 'loading' } : domainRows === 'error' ? { state: 'error' } : { state: 'ok', domains: eligibleWakeDomains(domainRows, accountId) };
  const wakeDomain = wakeDomainFor(wake, wizard.wakeDomainId);
  // several verified domains: the wizard REQUIRES a pick (never a silent default); still reading: wait, so a create never misses one
  const wakeUnanswered = view === 'wizard' && (wake.state === 'loading' || (wake.state === 'ok' && wake.domains.length > 1 && wakeDomain === null));
  const canSubmit = complete && !submitting && !planBlocked && journalChecked && !wizardOnDemandLive && !wakeUnanswered;
  // What still keeps Create off, in words (the wizard folds these fields into "Advanced settings", so it must say what is missing).
  const missing: string[] = [];
  if (!accountId) missing.push('a cloud account');
  if (!name) missing.push('a name'); else if (nameError) missing.push('a valid name');
  if (!sshPublicKey) missing.push('an SSH public key'); else if (keyError) missing.push('a valid SSH public key');
  if (access === 'public' && (!sshSourceCidr || cidrError)) missing.push('the allowed IP (as a CIDR)');
  if (dataDiskError) missing.push('a valid data disk size');
  if (diskMode === 'kept' && !keptCheck.ok) missing.push('a kept disk that fits');
  if (sizeUnavailable || noCreatableSize) missing.push('a size available in this region');
  if (wizardOnDemandLive) missing.push('spot, or Provision set to Mock (a real on-demand machine cannot be created yet)');
  if (wakeUnanswered) missing.push(wake.state === 'loading' ? 'this account’s domains (still loading)' : 'a wake address domain');
  // Whether a size can be created here for the current purchase model, from the AUTHORITATIVE catalog (unknown before it loads).
  const sizeAvailability = (sz: string): 'ok' | 'unavailable' | 'unknown' => {
    if (!liveCatalog) return 'unknown';
    const z = liveCatalog.find((x) => x.name === sz);
    return !z || z.restricted || (isSpot && !z.spotCapable) ? 'unavailable' : 'ok';
  };

  // REQ-BOX-TEMPLATE: every value that is held back, not known or copied is SAID — nothing is silently replaced.
  const templateSchedule = tpl ? knownValue(tpl.settings.schedule) : undefined;
  const startNotes: StartNote[] = [];
  if (fromProp && tpl && tplApplied) {
    const rows = settingRows(tpl);
    for (const key of ['accountId', 'region', 'size', 'priority', 'osDiskGb', 'publicIp', 'dataDisk']) {
      const r = rows.find((x) => x.key === key);
      if (r && !r.known) startNotes.push({ id: `unknown-${key}`, tone: 'warn', text: `${r.label}: ${r.text}. Choose it below.` });
    }
    if (tplMissingAccount) startNotes.push({ id: 'account-missing', tone: 'block', text: 'The cloud account of this template is not available any more — choose another account below.' });
    if (tplMissingRegion) startNotes.push({ id: 'region-missing', tone: 'block', text: `${regionLabel(region)} is not available any more for this account — choose another region below.` });
    if (sshNote) startNotes.push({ id: 'ssh', tone: 'warn', text: sshNote });
    // an UNKNOWN schedule is not a note: it is the one-question row below the panel (ActiveHoursQuestion)
    if (tpl.settings.schedule.kind === 'unknown') { /* asked, see ActiveHoursQuestion */ }
    else if (templateSchedule?.enabled) startNotes.push({ id: 'schedule', tone: 'info', text: `Active hours are copied from the template: ${daysPhrase(templateSchedule.days)} ${templateSchedule.openUk ?? '—'}–${templateSchedule.closeUk ?? '—'}${templateSchedule.tz ? ` (${templateSchedule.tz})` : ''}.` });
    else startNotes.push({ id: 'schedule', tone: 'info', text: 'The template has no active hours — the box starts manually, as usual.' });
    const proj = knownValue(tpl.settings.project);
    if (typeof proj === 'string') startNotes.push({ id: 'project', tone: 'info', text: `Project “${proj}” is copied from the template.` });
    if (needsLive && !liveCreateEnabled) startNotes.push({ id: 'live', tone: 'block', text: 'This template came from a real box, so it can only be created as a real box — and real creation is not switched on for this server (both server switches are needed). It will not be created as a mock instead.' });
    else if (needsLive && provisionMode !== 'live') startNotes.push({ id: 'live', tone: 'block', text: 'This template came from a real box — set Provision to Live below to create it (it will not be created as a mock).' });
    if (isOnDemandRealSource && onDemandChoice === null) startNotes.push({ id: 'ondemand', tone: 'block', text: 'Choose how to start this on-demand template (see the question below).' });
    if (diskSubmitNote) startNotes.push({ id: 'disk-submit', tone: 'warn', text: diskSubmitNote });
  }

  const onWorkload = (w: string) => {
    setWorkload(w as Workload);
    setIdle(w === 'dev'); // idle auto-sleep default: ON for dev box, OFF for serving/k8s (live traffic/pods)
  };

  // DRAFT restore (codex R1-F5): a form filled before an upgrade detour comes back exactly as left.
  // Runs ONCE on mount, before the save-effect below can overwrite the stored draft with defaults.
  const draftLoadedRef = useRef(false);
  useEffect(() => {
    if (draftLoadedRef.current) return;
    draftLoadedRef.current = true;
    if (startedWithTemplate.current) return; // template > draft: a "Start again" form never restores an older draft over the template's values
    const d = loadCreateDraft();
    if (!d) return;
    if (d.templateId) { setTplId(d.templateId); setView('form'); } // a template form's draft comes back as that form
    setAccountId(d.accountId);
    setName(d.name);
    setRegion(d.region);
    setRegionTouched(true); // a stored draft's region IS intent (only intent-bearing forms are saved)
    setSize(d.size);
    setSizeTouched(true); // a stored draft's size is the USER'S pick — the auto-default picker must not overwrite it
    setOsDiskGb(d.osDiskGb);
    setDataDiskGb(d.dataDiskGb);
    setDiskMode(d.dataDiskGb > 0 ? 'new' : 'none'); // a kept-disk choice is never drafted: it must be re-checked
    setAccess(d.access);
    setSshSourceCidr(d.sshSourceCidr);
    if (d.sshSourceCidr.trim() !== '') setCidrTouched(true); // restored input is the USER'S — autofill must not overwrite it (§4.8)
    setSshPublicKey(d.sshPublicKey);
    setMaxPrice(d.maxPrice);
    setPriority(d.priority as BoxPriorityV1);
    /**
     * The stored workload / idle are DELIBERATELY not restored. A draft saved before 2026-09-09 can carry
     * `dev` + auto-sleep on, and restoring it would put the old untrue display straight back on the screen —
     * the very thing this change removes. The values are inert either way (nothing sends them), so nothing is
     * lost by showing what will actually apply.
     */
    setDraftRestored(true);
  }, []);
  // DRAFT save: every meaningful field lands in sessionStorage as it changes, so an upgrade detour
  // (or an accidental view switch) loses nothing. All-default forms are not saved (no phantom drafts).
  useEffect(() => {
    if (!draftLoadedRef.current) return; // never save before the restore pass ran
    // USER INTENT = typed content OR any deliberate non-default choice (codex R2: a picked GPU size/region/
    // disk config is worth preserving too). The two AUTOFILL-prone fields stay excluded — the auto-selected
    // account and the autofilled egress CIDR must never create phantom drafts nor resurrect one after Discard.
    // size counts as intent purely by sizeTouched — the real default is now DYNAMIC (the cheapest catalog size), so
    // comparing against the old CREATE_BOX_MIN_SIZE constant is wrong: an explicit pick that happens to equal the old
    // constant is still intent and must be saved (codex review 2026-07-25). The AUTO-defaulted size never sets
    // sizeTouched, so it still can't create a phantom draft.
    const dirty = name.trim() !== '' || sshPublicKey.trim() !== ''
      || (regionTouched && region !== CREATE_BOX_REGIONS[0]) || sizeTouched
      || osDiskGb !== OS_DISK_GB.default || dataDiskGb !== DATA_DISK_GB.default
      || access !== 'public' || priority !== 'spot' || workload !== EFFECTIVE_WORKLOAD || idle !== EFFECTIVE_IDLE || maxPrice !== -1;
    if (!dirty) return;
    saveCreateDraft({ accountId, name, region, size, osDiskGb, dataDiskGb, access, sshSourceCidr, sshPublicKey, maxPrice, priority, workload, idle, templateId: tplId });
  }, [accountId, name, region, regionTouched, size, sizeTouched, osDiskGb, dataDiskGb, access, sshSourceCidr, sshPublicKey, maxPrice, priority, workload, idle, tplId]);

  const submit = async (confirmOnDemand = false) => {
    if (!canSubmit || !accountId) return;
    // the active hours the person chose for a template whose own were not known (the control names a problem itself)
    const askedHours = hoursUnknown && hoursAnswer === 'yes' ? hoursFields.build() : null;
    if (hoursUnknown && hoursAnswer === 'yes' && !askedHours) return;
    setSubmitting(true);
    setError(null);
    setDiskSubmitNote(null);
    setCreated(null);
    setJournalNote(null);
    // ONE id per logical attempt (REQ-BOX-TEMPLATE C4): minted here and written — with the EXACT payload — to the journal
    // BEFORE the request goes out. A lost answer, a reload or a crash then finds the first attempt again; only a rejection
    // that proves no attempt exists (or a failed-safely answer) lets the next submit use a NEW id.
    const requestId = newRequestId();
    // UI-P1-003 W6: what the wizard adds — its purpose, the workload its answers describe, and the active hours it chose
    const wizardSchedule = view === 'wizard' ? scheduleFor(wizard.schedule, wizard.tz) : null;
    const wizardWorkload = view === 'wizard' ? workloadTypeFor(wizard.workloads) : undefined;
    // UI-F-005: the wizard's idle choice — none for the organisation default (nothing is written; the box follows the org default)
    const wizardIdle = view === 'wizard' ? idleRequestFor(effectiveIdleChoice(wizard.idle, wizardWorkload, CAN_SET_IDLE.includes(role))) : undefined;
    const payload: CreateBoxRequestV1 = {
      name,
      accountId,
      region,
      size,
      priority,
      ...(priority === 'spot' ? { maxPrice } : {}), // maxPrice is spot-only (server rejects it for on-demand)
      ...(confirmOnDemand ? { confirmOnDemand: true } : {}),
      sshPublicKey: sshPublicKey.trim(),
      osDiskGb,
      ...(reattachDisk ? { dataDiskGb: 0, existingDataDiskId: reattachDisk.id }
        : diskMode === 'kept' && keptCheck.ok && keptDiskId ? { dataDiskGb: 0, existingDataDiskId: keptDiskId } : { dataDiskGb }),
      publicIp: access === 'public',
      ...(access === 'public' ? { sshSourceCidr: sshSourceCidr.trim() } : {}),
      provisionMode, // DEV per-box choice: 'mock' (default) or 'live' (only selectable when the server gate is on)
      ...(view === 'wizard' ? {
        environment: wizard.purpose, ...(wizardWorkload ? { workloadType: wizardWorkload } : {}), ...(wizardSchedule ? { schedule: wizardSchedule } : {}),
        ...(wizardIdle !== undefined ? { idle: wizardIdle } : {}),
        // UI-F-008: the wake address — the verified domain of this account the wizard showed or the person picked; none → no field
        ...(wakeDomain ? { address: { domainId: wakeDomain.id } } : {}),
      } : {}),
      // the template's project and active hours ride along (design §3.3 (a), decision Q4) and say where the form came from
      ...(tpl ? {
        ...(typeof knownValue(tpl.settings.project) === 'string' ? { project: knownValue(tpl.settings.project) } : {}),
        ...(templateSchedule?.enabled ? { schedule: templateSchedule } : askedHours ? { schedule: askedHours } : {}),
        fromTemplate: { templateId: tpl.id, versionId: tpl.versionId },
      } : {}),
      requestId,
    };
    const entry: CreateJournalV1 = { v: 1, requestId, scope: journalScope ?? { orgId: '-', userId }, name, templateId: tplId, payload, startedAt: new Date().toISOString() };
    saveJournal(entry);
    const t0 = performance.now();
    debugLog('create.submit', { view, requestId, environment: payload.environment ?? null, workloadType: payload.workloadType ?? null, idle: payload.idle ?? null, address: payload.address?.domainId ?? null, size, region, priority, provisionMode, scheduled: !!payload.schedule, confirmOnDemand });
    try {
      const vm = await api.mt.vms.create(payload);
      debugLog('create.result', { ok: true, requestId, id: vm.id, workloadNotApplied: vm.workloadNotApplied?.requested ?? null, idleNotApplied: vm.idleNotApplied?.requested ?? null, address: vm.address?.host ?? null, addressNotMapped: vm.addressNotMapped?.reason ?? null, ms: Math.round(performance.now() - t0) });
      clearJournal(); // the box exists — the journal's job is done
      setCreated(vm);
      clearCreateDraft(); // …and so is the draft's
    } catch (e) {
      const msg = (e as Error).message || 'create failed';
      debugLog('create.result', { ok: false, requestId, status: e instanceof ApiError ? e.status : null, code: e instanceof ApiError ? e.code ?? null : null, ms: Math.round(performance.now() - t0) });
      const planLimit = e instanceof ApiError && e.status === 402 && e.code === 'PLAN_LIMIT';
      // PLAN_LIMIT is the refusal of the reservation itself and ON_DEMAND_CONFIRM_REQUIRED a validation answer: no attempt exists
      const noAttempt = journalVerdict(e) === 'none' || planLimit || msg.includes('ON_DEMAND_CONFIRM_REQUIRED');
      if (noAttempt) clearJournal();
      if (planLimit) {
        // the org hit its plan's box ceiling — render the upgrade panel, not a dead "Create failed" (§9.2);
        // also refresh the pre-check so the banner shows the live usage numbers (no auto-clear — see refreshPlan)
        setLimit402({ message: msg, upgradeTo: e.planLimit?.upgradeTo ?? null });
        void refreshPlan(false);
      } else if (msg.includes('ON_DEMAND_CONFIRM_REQUIRED')) {
        // the server needs an explicit ack for an over-threshold on-demand box (§5.5) — surface the amount + a confirm
        setConfirmMsg(msg.replace(/^.*ON_DEMAND_CONFIRM_REQUIRED:\s*/, ''));
      } else if (noAttempt) {
        // the template's disk was used, replaced or is held since the form read it: say so and fall back to a new disk
        if (e instanceof ApiError && (e.code === 'TEMPLATE_REFERENCE_CONSUMED' || e.code === 'DISK_REPLACED' || e.code === 'DISK_HELD')) {
          setDiskChoice('new');
          setKeptTick((n) => n + 1);
          const purpose = typeof e.body?.purpose === 'string' ? e.body.purpose : null;
          setDiskSubmitNote(
            e.code === 'DISK_HELD'
              ? `Nothing was created: your old data disk is held by ${holdPurposeWords(purpose)} right now, so it could not be re-attached. A new empty disk is selected instead — submit again to continue, or wait until the hold ends and start again from the template.`
              : e.code === 'DISK_REPLACED'
                ? 'Nothing was created: a different disk now sits at the old disk’s address, so the old data is not on it. A new empty disk is selected instead — submit again to continue.'
                : 'Nothing was created: your old data disk was used by another start in the meantime. A new empty disk is selected instead — submit again to continue.',
          );
        }
        setError(msg);
      } else {
        setJournal(entry); // the attempt may exist: the journal stays and is resumed — a status read, never a blind second send
      }
    } finally {
      setSubmitting(false);
    }
  };

  // How a resumed journal ended (design §3.3 (b)): the box exists → shown; failed-safely / no attempt → the form, editable.
  const onJournalEnd = (end: JournalEnd) => {
    clearJournal();
    setJournal(null);
    if (end.kind === 'succeeded') { clearCreateDraft(); setCreatedFromJournal({ boxId: end.boxId, name: end.name }); }
    else if (end.kind === 'checked') setJournalNote('You marked this attempt as checked in Azure. Anything you saw there stays yours to delete; a create you submit now is a new request, and a new machine.');
    else if (end.kind === 'failed-safely') setJournalNote('Your earlier create did not start anything in Azure — it failed before any resource was created. You can submit again; that is a new request.');
    else setJournalNote(`Your earlier create was rejected before anything was reserved: ${end.message}`);
  };

  if (!allowed) {
    return <Alert color="gray" title="Not available">Creating boxes needs the Admin role (creation spends money).</Alert>;
  }

  // An open journal REPLACES the form: no prefill, no new submission, nothing that could start a second machine.
  if (journal) {
    return <CreateJournalBanner journal={journal} pollMs={journalPollMs} onEnd={onJournalEnd} onStartNew={() => { clearJournal(); setJournal(null); setJournalNote('Started over — the next create is a new request, and a new machine.'); }} />;
  }
  if (createdFromJournal) {
    return (
      <Card withBorder maw={620} mx="auto">
        <Stack gap="sm">
          <Text fw={600}>{createdFromJournal.name} was created</Text>
          <Text size="sm" c="dimmed">Your earlier create was confirmed — the box appears on the Boxes page as it comes up. Nothing was created twice.</Text>
          <Group><Button variant="default" onClick={() => setCreatedFromJournal(null)}>Create another</Button></Group>
        </Stack>
      </Card>
    );
  }

  if (created) {
    const isMock = created.azureId.startsWith('/subscriptions/mock/');
    return (
      <Card withBorder maw={620} mx="auto">
        <Stack gap="sm">
          <Group>
            <Text fw={600}>{created.name}</Text>
            <Badge color={isMock ? 'gray' : 'teal'} variant="light">{isMock ? (liveCreateEnabled ? 'mock — you chose Mock' : 'mock — live create disabled (owner gate)') : 'creating on Azure'}</Badge>
          </Group>
          <Text size="sm" c="dimmed">
            {isMock
              ? (liveCreateEnabled
                ? 'You chose Mock, so the full create path ran without creating anything in Azure — nothing is billed.'
                : 'The full create path ran as a mock — no Azure resources and no money. A real create needs BOTH server switches on: IDLEZERO_ALLOW_LIVE_CREATE=1 and the owner\'s per-run ALLOW_LIVE_VM_CREATE=true.')
              : `Provisioning ${created.size} in ${created.region} — the box appears in Boxes as it comes up.`}
          </Text>
          {/* UI-P1-003 W6: the box exists, but the workload type it was asked for was not applied — it keeps the default
              (Serving: never sleeps when idle, so it can cost more) until it is set. Said, never only logged. */}
          {created.workloadNotApplied ? (
            <Alert {...ALERT_A11Y} color="yellow" title="Workload type not set">
              The machine was created, but its workload type ({WORKLOAD_TYPE_LABEL[created.workloadNotApplied.requested]}) could not be set — set it on
              the machine’s page under Schedule and sleep → Workload type.
            </Alert>
          ) : null}
          {/* UI-F-005: the box exists, but the idle choice it was asked for was not applied — it follows the organisation's idle
              default until it is set on its page. Said, never only logged. */}
          {created.idleNotApplied ? (
            <Alert {...ALERT_A11Y} color="yellow" title="Idle setting not applied">
              The machine was created, but its idle setting ({IDLE_LABEL[idleChoiceOf(created.idleNotApplied.requested)]}) could
              not be set — it follows your organisation’s idle default until you change it on the machine’s page (its Idle card).
            </Alert>
          ) : null}
          {/* UI-F-008: the wake address the create mapped, or — in plain words — why the one it asked for was not set (the box exists). */}
          {created.address ? (
            <Text size="sm">
              Wake address: <Text span fw={700}>{created.address.host}</Text> — opening it wakes the machine once routing is active (its page shows when).
            </Text>
          ) : null}
          {created.addressNotMapped ? (
            <Alert {...ALERT_A11Y} color="yellow" title="Wake address not set">
              The machine was created. {ADDRESS_NOT_MAPPED_WORDS[created.addressNotMapped.reason]}
            </Alert>
          ) : null}
          <Group>
            <Button variant="default" onClick={() => setCreated(null)}>Create another</Button>
          </Group>
        </Stack>
      </Card>
    );
  }

  const sectionTitle = (t: string) => (
    <Text size="xs" fw={800} tt="uppercase" c="teal.9" style={{ letterSpacing: '0.8px' }}>{t}</Text>
  );

  const fmtHr = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toFixed(3)}/hr`);
  const fmtMo = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${Math.round(n)}/mo`);
  // The selected size's price line — BOTH spot and on-demand (owner rule) for the one chosen size. A non-spot size
  // is labelled "on-demand only" (never a fake spot rate). "24/7" is the on-demand monthly (a spot box scales to zero).
  const selectedPriceLine = () => {
    const p = selectedPrice;
    if (!p || p.size !== size) return '';
    const od = `on-demand ${fmtHr(p.onDemandHourly)} · 24/7 ${fmtMo(p.onDemandMonthly247)}`;
    return spotCapableOf(size) ? `spot ${fmtHr(p.spotHourly)} · ${od}` : `on-demand only · ${od}`;
  };
  // The selected size's spec line — live capabilities (vCPU/RAM/GPU/disks) when the explorer supplied them, else the
  // static spec for the default size before the explorer is opened.
  const sizeSpecLine = () => {
    const m = selectedMeta;
    if (m && m.name === size) {
      const gpu = m.gpus != null && m.gpus > 0 ? ` · ${m.gpus} GPU` : m.category === 'gpu' ? ' · GPU' : '';
      return `${m.vCpus ?? '—'} vCPU · ${m.ramGiB ?? '—'} GiB${gpu}${m.maxDataDisks != null ? ` · up to ${m.maxDataDisks} data disks` : ''}`;
    }
    return formatSizeSpec(size);
  };

  // The blocks the full form and the guided wizard share — the same elements, the same state, so both views run one
  // create screen (UI-P1-003 wave 6). The form places them exactly where they were.
  const topNotes = (
    <>
      {journalNote ? <Alert {...ALERT_A11Y} color="blue" withCloseButton onClose={() => setJournalNote(null)} title="About your earlier create">{journalNote}</Alert> : null}
      {!journalStorageOk ? (
        <Alert {...ALERT_A11Y} color="yellow" title="Resuming a lost create is unavailable">
          This browser cannot keep the create journal (storage is blocked), so if the answer to a create is lost you cannot resume it here — check the Boxes page before creating again.
        </Alert>
      ) : null}
    </>
  );
  const draftAlert = (
    <>
      {draftRestored && (
        <Alert color="blue" withCloseButton onClose={() => setDraftRestored(false)} title="Draft restored">
          <Group gap="sm">
            <Text size="sm">Your earlier, unfinished box configuration was brought back.</Text>
            <Button
              size="compact-xs"
              variant="light"
              color="gray"
              onClick={() => {
                clearCreateDraft();
                if (!fromProp) setTplId(null); // a discarded draft is no longer a template start (nothing is sent as `fromTemplate`)
                setAccountId(null);
                setName('');
                setRegion(CREATE_BOX_REGIONS[0]);
                setRegionTouched(false);
                setSize(CREATE_BOX_MIN_SIZE);
                setSizeTouched(false); // let the auto-default picker re-choose the cheapest creatable size
                setAutoSizeTick(0);
                setOsDiskGb(OS_DISK_GB.default);
                setDataDiskGb(DATA_DISK_GB.default);
                setAccess('public');
                setSshSourceCidr('');
                setCidrTouched(false);
                setSshPublicKey('');
                setMaxPrice(-1);
                setPriority('spot');
                setWorkload(EFFECTIVE_WORKLOAD);
                setIdle(EFFECTIVE_IDLE);
                setDraftRestored(false);
              }}
            >
              Discard draft
            </Button>
          </Group>
        </Alert>
      )}
    </>
  );
  const planAlert = (
    <>
      {planBlocked && (() => {
        // prefer the server's own 402 suggestion; else derive the smallest tier that fits one more box
        const suggested = limit402?.upgradeTo ?? (atCap && plan ? smallestTierForServersV1(plan.usage.servers + 1) : null);
        const suggestedLabel = suggested && suggested in PLAN_CATALOG_V1 ? PLAN_CATALOG_V1[suggested as PlanTierV1].label : null;
        return (
          <Alert {...ALERT_A11Y} color={pastDue ? 'red' : 'yellow'} title={pastDue ? 'Subscription past due' : 'Box limit reached'}>
            <Stack gap="xs">
              <Text size="sm">
                {pastDue
                  ? 'Your subscription is past due — creating new boxes is paused until billing is resolved.'
                  : limit402
                    ? limit402.message
                    : `${plan!.usage.servers} of ${maxServers} boxes used on the ${PLAN_CATALOG_V1[plan!.planTier].label} plan — upgrade to create more.`}
              </Text>
              <Group gap="xs">
                {onUpgrade && (
                  <Button size="xs" color={pastDue ? 'red' : undefined} onClick={onUpgrade}>
                    {pastDue ? 'Open billing' : suggestedLabel ? `Upgrade to ${suggestedLabel}` : 'View plans & upgrade'}
                  </Button>
                )}
                {/* explicit recovery: capacity may have freed since the block (box deleted, plan upgraded
                    in another tab) — re-reads the authoritative usage and unblocks if it now fits */}
                <Button size="xs" variant="default" onClick={() => void refreshPlan(true)}>Re-check limit</Button>
              </Group>
            </Stack>
          </Alert>
        );
      })()}
    </>
  );
  const placementEl = (
    <>
      {isSpot ? <PlacementHint accountId={accountId} expressPermissions={selectedAccount?.expressPermissions ?? null} size={size} region={region} candidateRegions={regionOptions.map((o) => o.value)} regionMetadata={regionMetadata?.accountId === accountId ? regionMetadata.regions : []} /> : null}
    </>
  );
  const explorerEl = (
    <>
      <SizeExplorer
        opened={explorerOpen} accountId={accountId} region={region} current={size}
        onSelect={(z, chosenRegion) => { setSize(z.name); setSizeTouched(true); setSelectedMeta(z); setRegion(chosenRegion); setRegionTouched(true); if (priority === 'spot' && !z.spotCapable) setPriority('on-demand'); setExplorerOpen(false); setWizard((w) => ({ ...w, sizePicked: true })); }}
        onClose={() => setExplorerOpen(false)}
      />
    </>
  );
  const dataDiskEl = (
    <>
      {reattachDisk ? (
        <Stack gap={2}>
          <Text size="sm" fw={500}>Data disk</Text>
          <Text size="sm">Re-attaching {reattachDisk.name} ({reattachDisk.sizeGiB ?? '?'} GiB) — your answer to the question at the top. No new disk is created.</Text>
        </Stack>
      ) : (
      <DataDiskChoice accountId={accountId} region={region} live={provisionMode === 'live'}
        mode={diskMode} onMode={(m) => {
          setDiskMode(m);
          // the size follows the choice: none and a kept disk add no new disk; a new one starts at the smallest size
          setDataDiskGb(m === 'new' ? (dataDiskGb > 0 ? dataDiskGb : DATA_DISK_GB.min) : 0);
        }}
        dataDiskGb={dataDiskGb} onDataDiskGb={setDataDiskGb} dataDiskError={dataDiskError}
        keptId={keptDiskId} onKept={(id, check) => { setKeptDiskId(id); setKeptCheck(check); }} />
      )}
    </>
  );
  const cidrField = (
    <>
      {access === 'public' && (
        <TextInput
          label="SSH allowed from"
          description={egressIp && sshSourceCidr === `${egressIp}/32` && !cidrTouched
            ? `auto-filled with your current IP${ipSource === 'ipify' ? ' (detected via ipify.org)' : ''} — edit if you connect from elsewhere`
            : 'your IP as CIDR — never internet-open'}
          value={sshSourceCidr} error={cidrError} placeholder="203.0.113.7/32"
          onChange={(e) => { setCidrTouched(true); setSshSourceCidr(e.currentTarget.value); }}
          rightSectionWidth={92}
          rightSection={egressIp ? (
            <Button size="compact-xs" variant="subtle" onClick={() => { setCidrTouched(true); setSshSourceCidr(`${egressIp}/32`); }}>
              Use my IP
            </Button>
          ) : undefined}
        />
      )}
    </>
  );
  const sshKeyBlock = (
    <>
      <SavedSshKeyPicker currentKey={sshPublicKey} onPick={setSshPublicKey} onManageKeys={onManageKeys} onMatchedSaved={setSavedKeyMatch} />
      {savedKeyMatch ? (
        <Card withBorder p="xs" component="section" aria-label="Selected SSH key" role="status">
          <Group justify="space-between" wrap="nowrap" align="flex-start">
            <Stack gap={0} style={{ minWidth: 0 }}>
              <Text size="sm">Using saved key “{savedKeyMatch.label}”</Text>
              <Text size="xs" c="dimmed" ff="monospace" truncate title={savedKeyMatch.fingerprint}>{savedKeyMatch.fingerprint}</Text>
            </Stack>
            <Button size="compact-xs" variant="subtle" onClick={() => setSshPublicKey('')} aria-label="Clear the selected SSH key">
              Clear
            </Button>
          </Group>
          <Text size="xs" c="dimmed" mt={4}>
            Key text hidden for tidiness — it is PUBLIC-key material (not a secret) and is sent as entered.
          </Text>
        </Card>
      ) : (
        <Textarea
          label="SSH public key" description="your own key — pasted as-is, never altered"
          value={sshPublicKey} error={keyError} placeholder="ssh-ed25519 AAAA… you@laptop" autosize minRows={2} maxRows={4}
          onChange={(e) => setSshPublicKey(e.currentTarget.value)}
        />
      )}
    </>
  );
  const errorAlerts = (
    <>
      {error && <Alert color="red" title="Create failed">{error}</Alert>}
      {confirmMsg && (
        <Alert {...ALERT_A11Y} color="yellow" title="Confirm on-demand spend">
          <Stack gap="xs">
            <Text size="sm">{confirmMsg}</Text>
            <Group gap="xs">
              <Button size="xs" loading={submitting} onClick={() => { setConfirmMsg(null); void submit(true); }}>Confirm & create</Button>
              <Button size="xs" variant="default" onClick={() => setConfirmMsg(null)}>Cancel</Button>
            </Group>
          </Stack>
        </Alert>
      )}
    </>
  );
  const provisionBlock = (
    <>
      <div>
        <Group gap="sm" align="center" wrap="wrap">
          <Text size="sm" fw={500}>Provision (dev)</Text>
          <SegmentedControl
            size="xs"
            value={provisionMode}
            onChange={(v) => setProvisionMode(v as 'mock' | 'live')}
            data={[
              { label: 'Mock (safe)', value: 'mock' },
              { label: 'Live (real VM)', value: 'live', disabled: !liveCreateEnabled },
            ]}
            aria-label="Provision mode"
          />
          {provisionMode === 'live'
            ? <Badge size="xs" color="red" variant="light">spends real money</Badge>
            : <Badge size="xs" color="gray" variant="light">no cloud · no cost</Badge>}
        </Group>
        {liveCreateReason && (
          <Text size="xs" mt={4}>Live create on this account: {liveCreateReason.replace(/\.$/, '')}.</Text>
        )}
        {!liveCreateEnabled && (
          <Text size="xs" c="dimmed" mt={4}>“Live” is available only when both server switches are on: <b>IDLEZERO_ALLOW_LIVE_CREATE=1</b> (this server may create real boxes) and <b>ALLOW_LIVE_VM_CREATE=true</b> (the owner’s consent to spend money, set for one run). Until then every create is a safe mock.</Text>
        )}
        {provisionMode === 'live' && (
          <Text size="xs" c="red" mt={4}>This creates a REAL Azure spot VM — it spends real money (compute + disk{access === 'public' ? ' + IP' : ''}) and keeps billing until you delete it.</Text>
        )}
      </div>
    </>
  );
  // UI-P1-003 wave 6: the guided "New machine" wizard (Mock 2) — the default view for a fresh create. It runs THIS screen's
  // state and its one submission; "Choose a size directly" switches to the full form below with every answer kept.
  if (view === 'wizard') {
    const sizeProblem = noCreatableSize
      ? `No ${isSpot ? 'spot-capable ' : ''}size is available in ${regionLabel(region)} for this subscription — pick another region.`
      : sizeUnavailable
        ? (selectedInCatalog && !selectedInCatalog.restricted && isSpot && !selectedInCatalog.spotCapable
          ? `${size} can’t be bought as spot in ${regionLabel(region)} — pick another size or switch to On-demand.`
          : `${size} isn’t available in ${regionLabel(region)} for this subscription — pick another option or open “All sizes”.`)
        : null;
    const keptLabel = reattachDisk
      ? `${reattachDisk.name} (${reattachDisk.sizeGiB ?? '?'} GiB, re-attached)`
      : diskMode === 'kept' ? (keptCheck.disk ? `${keptCheck.disk.name} (${keptCheck.disk.sizeGiB ?? '?'} GiB, kept)` : 'a kept disk (not chosen yet)') : null;
    return (
      <CreateWizard
        answers={wizard}
        setAnswers={setWizard}
        accounts={accounts ? accounts.map((o) => ({ value: o.value, label: o.label })) : null}
        accountsError={accountsError}
        onRetryAccounts={() => setRetryTick((t) => t + 1)}
        accountId={accountId}
        onAccount={setAccountId}
        noScope={noScope}
        region={region}
        regionOptions={regionOptions}
        onRegion={(r) => { setRegion(r); setRegionTouched(true); }}
        size={size}
        sizeSpec={sizeSpecLine()}
        onPickSize={(sz) => { setSize(sz); setSizeTouched(true); setSelectedMeta(liveCatalog?.find((z) => z.name === sz) ?? null); }}
        sizeAvailability={sizeAvailability}
        sizeProblem={sizeProblem}
        selectedPrice={selectedPrice && selectedPrice.size === size ? selectedPrice : null}
        priority={priority}
        onPriority={setPriority}
        maxPrice={maxPrice}
        onMaxPrice={setMaxPrice}
        onDemandAllowed={provisionMode !== 'live'}
        provisionMode={provisionMode}
        name={name}
        onName={(v) => setName(v.toLowerCase())}
        nameError={nameError}
        access={access}
        onAccess={setAccess}
        osDiskGb={osDiskGb}
        dataDisk={keptLabel !== null ? { kind: 'kept', label: keptLabel } : diskMode === 'new' && dataDiskGb > 0 ? { kind: 'new', sizeGb: dataDiskGb } : { kind: 'none' }}
        onApplyDataDisk={(gb) => {
          if (reattachDisk || diskMode === 'kept') return; // an existing disk the person chose is never replaced by the advice
          if (gb > 0) { setDiskMode('new'); setDataDiskGb(gb); } else { setDiskMode('none'); setDataDiskGb(0); }
        }}
        dataDiskError={dataDiskError}
        estimateInput={dataDiskError ? null : { region, size, osDiskGb, dataDiskGb: estDataDiskGb, priority }}
        est={est}
        estimating={estimating}
        estimateError={estimateError}
        plan={plan ? { used: plan.usage.servers, max: maxServers } : null}
        canSetIdle={CAN_SET_IDLE.includes(role)}
        wake={wake}
        canSubmit={canSubmit}
        submitting={submitting}
        missing={missing}
        onCreate={() => void submit()}
        onOpenFullForm={openFullForm}
        onStartTemplate={onStartTemplate}
        onOpenTemplates={onOpenTemplates}
        explorerOpen={explorerOpen}
        onToggleExplorer={() => setExplorerOpen((o) => !o)}
        slots={{
          top: <>{topNotes}{planAlert}</>,
          draft: draftAlert,
          sshKey: sshKeyBlock,
          cidr: cidrField,
          provision: provisionBlock,
          errors: errorAlerts,
          placement: placementEl,
          explorer: explorerEl,
          dataDisk: dataDiskEl,
        }}
      />
    );
  }

  return (
    // A single centered column, WIDENED to ~880 (was 620) so the inline size-chooser panel (design B: filter rail +
    // results) has room to breathe under the Size field WITHOUT being torn away from it — while the form's own fields
    // stay readable (most sit in 2-col grids). The live cost + Create stay in the footer, directly under the form.
    <Stack maw={880} mx="auto" gap="md">
      {/* REQ-BOX-TEMPLATE: where this form came from, and what an earlier create attempt came to */}
      {fromProp && tplError ? (
        <Alert {...ALERT_A11Y} color="red" title="Could not load the template">
          <Group gap="sm"><Text size="sm">{tplError}</Text><Button size="compact-xs" variant="default" onClick={() => setTplTick((n) => n + 1)}>Retry</Button></Group>
        </Alert>
      ) : null}
      {fromProp && !tpl && !tplError ? <Text size="sm" c="dimmed" role="status">Loading the template…</Text> : null}
      {fromProp && tpl ? (
        <TemplateStartPanel
          template={tpl} notes={startNotes} verdict={verdict} verdictLoading={verdictLoading} diskChoice={effectiveDiskChoice} onDiskChoice={setDiskChoice}
          onRetryDisks={() => setKeptTick((n) => n + 1)}
          onDemand={isOnDemandRealSource ? { value: onDemandChoice, onChange: setOnDemandChoice } : undefined}
        />
      ) : null}
      {tpl && tpl.settings.schedule.kind === 'unknown' ? (
        <ActiveHoursQuestion reason={tpl.settings.schedule.reason} answer={hoursAnswer} onAnswer={setHoursAnswer} fields={hoursFields} />
      ) : null}
      {/* UI-P1-003 W6: a fresh create opened from the guided setup can go back to it with every answer kept */}
      {!fromProp && tplId === null ? (
        <Group justify="flex-end">
          <Button size="compact-sm" variant="subtle" onClick={() => { debugLog('create.view', { from: 'form', to: 'wizard', step: wizard.step + 1 }); setView('wizard'); }}>← Back to guided setup</Button>
        </Group>
      ) : null}
      {topNotes}
      {draftAlert}
      {/* PLAN LIMIT (§9.2) — an at-cap/past-due org sees the upgrade path the moment the screen opens,
          and the Create button below is disabled for the same reason (never a dead erroring button). */}
      {planAlert}
      {/* MACHINE — which account, what box, where, how big */}
      <Card withBorder>
        <Stack gap="sm">
          {sectionTitle('Machine')}
          {accountsError ? (
            <Group gap="sm">
              <Text size="sm" c="red.8">Couldn’t load cloud accounts.</Text>
              <Button size="compact-xs" variant="default" onClick={() => setRetryTick((t) => t + 1)}>Retry</Button>
            </Group>
          ) : accounts && accounts.length === 0 ? (
            <Text size="sm" c="dimmed">No Azure account connected — connect one under Connections first.</Text>
          ) : (
            <Select label="Cloud account" data={accounts ?? []} value={accountId} onChange={setAccountId} placeholder={accounts ? 'Select account' : 'Loading…'} />
          )}
          {(noScope || scopeSaved) && (
            <Alert color={scopeSaved ? 'blue' : 'orange'} variant="light" p="sm">
              <Stack gap={6}>
                <Text size="sm" fw={700}>{scopeSaved ? `Scope set to “${scopeSaved}” — two steps left` : 'Creating a box needs access on this account'}</Text>
                {scopeSaved && (
                  <Text size="sm">
                    Now run the command below to grant both roles <b>on “{scopeSaved}”</b>, then <b>Verify</b> on
                    Connections → Permissions. (Setting a new scope clears the earlier network declaration, so the
                    grant must be re-done on this resource group.)
                  </Text>
                )}
                <Text size="sm">
                  The “Create box” capability needs two Azure roles assigned to the service principal,
                  <b> scoped to a single resource group</b> — <b>Virtual Machine Contributor</b> + <b>Network
                  Contributor</b> — plus that resource group set as the account’s <b>scope</b>. Until it’s granted,
                  the <b>mock (dry-run) path still works</b>.
                </Text>
                <Group gap="xs">
                  <Button size="compact-xs" variant="default" onClick={() => setShowGrantHelp((v) => !v)}>
                    {showGrantHelp ? 'Hide' : 'How do I grant it? (az command)'}
                  </Button>
                  <Text size="xs" c="dimmed">
                    For this account’s ready-filled commands + live verify: <b>Connections → Permissions</b>.
                  </Text>
                </Group>
                <Collapse in={showGrantHelp}>
                  <Stack gap={6}>
                    <Text size="xs" c="dimmed">
                      1) Pick the <b>resource group</b> you’ll grant on (an existing one, or a name you’ll create), then
                      assign both roles on it (
                      <Anchor href="https://learn.microsoft.com/azure/role-based-access-control/role-assignments-cli" target="_blank" rel="noreferrer">az role assignment</Anchor>):
                    </Text>
                    <Group align="flex-end" gap="xs" wrap="nowrap">
                      <Autocomplete
                        label="Resource group"
                        description={rgSuggestions.length ? 'Suggestions are RGs that already hold managed boxes — or type any name.' : 'No managed resource groups found yet — type the RG you’ll create/use.'}
                        placeholder="my-spot-rg"
                        data={rgSuggestions}
                        value={grantRg}
                        onChange={(v) => { setGrantRg(v); setScopeSaved(null); setScopeSaveErr(null); }}
                        style={{ flex: 1 }}
                        maw={360}
                      />
                      <Button variant="default" onClick={setAsAccountScope} loading={scopeSaving} disabled={!grantRg.trim()}>
                        Set as account scope
                      </Button>
                    </Group>
                    <Text size="xs" c="dimmed">
                      Sets this RG as the account’s scope here (same as Cloud accounts → Manage → scope), so the command
                      below fills in and step 2 is done — you still grant the roles + Verify.
                    </Text>
                    {scopeSaveErr && <Text size="xs" c="red.8">{scopeSaveErr}</Text>}
                    <Code block>{(() => {
                      // Pre-filled from the SELECTED account (SP client id — a PUBLIC identifier, never the secret —
                      // + subscription id) AND the RG the operator entered above → copy-paste-run. Any missing field
                      // falls back to a clear <PLACEHOLDER>, never a wrong value.
                      const sp = selectedAccount?.clientId || '<SP_CLIENT_ID>';
                      const sub = selectedAccount?.subscriptionId || '<SUBSCRIPTION_ID>';
                      const rg = grantRg.trim() || '<RESOURCE_GROUP>';
                      const scope = `/subscriptions/${sub}/resourceGroups/${rg}`;
                      return `az role assignment create --assignee ${sp} \\
  --role "Virtual Machine Contributor" \\
  --scope ${scope}
az role assignment create --assignee ${sp} \\
  --role "Network Contributor" \\
  --scope ${scope}`;
                    })()}</Code>
                    <Text size="xs" c="dimmed">
                      Filled in for <b>{selectedAccount?.label ?? 'this account'}</b>
                      {grantRg.trim() ? <> — ready to copy-paste-run.</> : <> — enter a resource group above to complete it.</>}
                    </Text>
                    <Text size="xs" c="dimmed">
                      2) Set that same resource-group name as the account’s <b>scope</b>: <b>Cloud accounts → Manage
                      → scope</b>. Full action list + rationale: <Code>docs/AZURE-RBAC-CREATE.md</Code>. After it’s
                      granted, <b>verify</b> on the Permissions screen — “Create box” turns green and this notice clears.
                    </Text>
                  </Stack>
                </Collapse>
              </Stack>
            </Alert>
          )}
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md">
            <TextInput label="Box name" value={name} error={nameError} placeholder="devbox-ali" onChange={(e) => setName(e.currentTarget.value.toLowerCase())} />
            <Select label="Region" data={regionOptions} value={region} onChange={(v) => { if (v) { setRegion(v); setRegionTouched(true); } }} searchable />
          </SimpleGrid>
          {/* Spot capacity advice for THIS size in THIS region — beside the two controls it is about, because a
              placement score is only useful at the moment somebody is choosing. Advice, never a gate. */}
          {/* SPOT boxes only (DA6): an on-demand box never waits on spot capacity, and its quota is the per-family
              on-demand one — spot odds and "better odds elsewhere" would advise on the wrong question. */}
          {placementEl}
          {/* M16 — the SELECTED size (from the live Azure catalog). “Change” opens the searchable/filterable explorer. */}
          <div>
            <Text component="label" size="sm" fw={500} style={{ display: 'block', marginBottom: 4 }}>Size</Text>
            <Group justify="space-between" wrap="nowrap" gap="sm" style={{ border: '1px solid var(--mantine-color-indigo-4)', borderRadius: 8, padding: '8px 12px' }}>
              <div>
                <Group gap={6}>
                  <Text size="sm" fw={600}>{size}</Text>
                  {selectedMeta?.name === size && <Badge size="xs" variant="light" color="indigo">{VM_SIZE_CATEGORY_META[selectedMeta.category].label}</Badge>}
                  {selectedMeta?.name === size && (selectedMeta.category === 'gpu' || (selectedMeta.gpus ?? 0) > 0) && <Badge size="xs" variant="light" color="grape">GPU{selectedMeta.gpus != null ? ` ×${selectedMeta.gpus}` : ''}</Badge>}
                  {!spotCapableOf(size) && <Badge size="xs" variant="light" color="gray">on-demand only</Badge>}
                </Group>
                <Text size="xs" c="dimmed">{sizeSpecLine()}</Text>
              </div>
              <Button
                size="compact-sm" variant="default" disabled={!accountId}
                aria-expanded={explorerOpen} aria-controls="size-explorer-panel"
                onClick={() => setExplorerOpen((o) => !o)}
              >{explorerOpen ? 'Close ▴' : 'Change ▾'}</Button>
            </Group>
            {noCreatableSize && (
              <Text size="xs" c="red" mt={4}>
                No {isSpot ? 'spot-capable ' : ''}size is available in {regionLabel(region)} for this subscription — pick another region.
              </Text>
            )}
            {sizeUnavailable && (
              <Text size="xs" c="red" mt={4}>
                {selectedInCatalog && !selectedInCatalog.restricted && isSpot && !selectedInCatalog.spotCapable
                  ? `${size} can’t be bought as spot in ${regionLabel(region)} — pick another size or switch to On-demand.`
                  : `${size} isn’t available in ${regionLabel(region)} for this subscription — open “Change” and pick another size.`}
              </Text>
            )}
            {selectedPriceLine() && <Text size="xs" c="dimmed" mt={4}>{selectedPriceLine()}</Text>}
            <Text size="xs" c="dimmed">PAYG list price, compute-only — an unknown rate shows —, never $0.</Text>
          </div>
          {explorerEl}
          {/* Purchase model BELOW the list (owner rule): radio, with the option this size can't use disabled. */}
          <Radio.Group
            label="Purchase model" value={priority} onChange={(v) => setPriority(v as BoxPriorityV1)}
          >
            <Stack gap={6} mt={6}>
              <Radio
                value="spot" disabled={!spotCapableOf(size)}
                label={spotCapableOf(size) ? 'Spot (recommended)' : 'Spot — not available for this size'}
                description="Cheapest, scale-to-zero; may be evicted when Azure needs capacity (the box stays down until you restart)."
              />
              <Radio
                value="on-demand" label="On-demand"
                description="A regular VM: no eviction, but it bills the on-demand rate whenever running."
              />
            </Stack>
          </Radio.Group>
        </Stack>
      </Card>

      {/* STORAGE */}
      <Card withBorder>
        <Stack gap="sm">
          {sectionTitle('Storage')}
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md">
            <NumberInput label="OS disk (GiB)" description="system disk — Premium SSD" hideControls allowDecimal={false} allowNegative={false} min={OS_DISK_GB.min} max={OS_DISK_GB.max} value={osDiskGb} onChange={(v) => setOsDiskGb(Number(v) || OS_DISK_GB.default)} />
          </SimpleGrid>
          {dataDiskEl}
        </Stack>
      </Card>

      {/* ACCESS — the security surface: never internet-open */}
      <Card withBorder>
        <Stack gap="sm">
          {sectionTitle('Access')}
          <SegmentedControl aria-label="Access" value={access} onChange={setAccess} data={[
            { value: 'public', label: 'Public IP' }, { value: 'private', label: 'Private' },
          ]} w="fit-content" />
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md">
            {cidrField}
            {sshKeyBlock}
          </SimpleGrid>
          <UnstyledButton onClick={() => setKeyHelpOpen((o) => !o)} aria-expanded={keyHelpOpen} aria-controls="ssh-key-help">
            <Text size="xs" c="teal.9" fw={700}>Where do I find my SSH key? {keyHelpOpen ? '⌃' : '⌄'}</Text>
          </UnstyledButton>
          <Collapse in={keyHelpOpen} id="ssh-key-help">
            <Stack gap={4} pl="xs">
              <Text size="xs" c="dimmed">Print your PUBLIC key (safe to paste — it is not a secret):</Text>
              <Text size="xs" ff="monospace">macOS / Linux:&nbsp;&nbsp;cat ~/.ssh/id_ed25519.pub</Text>
              <Text size="xs" ff="monospace">Windows:&nbsp;&nbsp;type %USERPROFILE%\.ssh\id_ed25519.pub</Text>
              <Text size="xs" c="dimmed">No key yet? Create one, then run the print command above:</Text>
              <Text size="xs" ff="monospace">ssh-keygen -t ed25519</Text>
              <Text size="xs" c="dimmed">Never paste the file WITHOUT .pub — that one is your private key.</Text>
            </Stack>
          </Collapse>
        </Stack>
      </Card>

      {/* ADVANCED — rarely touched; collapsed by default (progressive disclosure, design A) */}
      <Card withBorder p={0}>
        <UnstyledButton
          onClick={() => setAdvancedOpen((o) => !o)} aria-expanded={advancedOpen} aria-controls="create-advanced" px="md" py="sm" w="100%"
        >
          <Group justify="space-between">
            <Text size="sm" fw={700} c="dimmed">
              Advanced — max spot price ({maxPrice}) · workload ({workload === 'dev' ? 'Dev box' : workload}) · idle auto-sleep ({idle ? 'on' : 'off'}, not yet applied)
            </Text>
            <Text c="dimmed" aria-hidden>{advancedOpen ? '⌃' : '⌄'}</Text>
          </Group>
        </UnstyledButton>
        <Collapse in={advancedOpen} id="create-advanced">
          <Stack gap="sm" px="md" pb="md">
            <NumberInput
              label="Max spot price ($/hr)"
              description={priority === 'on-demand' ? 'Not applicable to on-demand' : '-1 = evicted on capacity only, never on price'}
              hideControls min={-1} max={1000} step={0.01} value={maxPrice} onChange={(v) => setMaxPrice(typeof v === 'number' ? v : -1)}
              disabled={priority === 'on-demand'}
            />
            {/* F08 / D9 option A — these two SHOW what the server will apply and are not editable yet.
                They used to be editable and their values were never sent, so a person could pick "Dev box, sleep
                when idle" and get a serving box that is never slept. Disabled with the reason beats removed:
                the setting is real and coming, and a control that vanished would say the opposite. */}
            <div>
              <Text size="sm" fw={500} mb={4}>Workload type</Text>
              <SegmentedControl
                aria-label="Workload type" disabled value={workload} onChange={onWorkload} data={[
                  { value: 'dev', label: 'Dev box' }, { value: 'serving', label: 'Serving' }, { value: 'k8s', label: 'k8s' },
                ]}
              />
            </div>
            <Group justify="space-between">
              <div>
                <Text size="sm" fw={500}>Idle auto-sleep</Text>
                <Text size="xs" c="dimmed">off for a serving box — it is never slept just because nobody is logged in</Text>
              </div>
              <Switch checked={idle} disabled onChange={(e) => setIdle(e.currentTarget.checked)} aria-label="Idle auto-sleep" />
            </Group>
            <Text size="xs" c="dimmed">
              Not yet choosable. Every box is created as <b>Serving</b> with auto-sleep <b>off</b>, and these show
              that. They become editable when automatic sleeping itself ships — until then a choice here would
              change nothing, and saying otherwise would be the more expensive mistake.
            </Text>
          </Stack>
        </Collapse>
      </Card>

      {errorAlerts}
      {/* FOOTER — the live estimated monthly cost + Create together, directly under the form. Every figure is the
          whole truth or "—", never $0 (DOMAIN cost-honesty). */}
      <Card withBorder>
        <Stack gap="sm">
          {/* ESTIMATED MONTHLY COST — running (compute+disk+IP) vs idle floor (disk+IP, 24/7). Every figure is the
              whole truth or "—", NEVER $0 (DOMAIN §3). Recomputes as the user changes size/disk/IP. */}
          <Stack gap={4} aria-label="Estimated monthly cost" style={{ opacity: estimating && est ? 0.55 : 1 }}>
            <Text size="xs" fw={700} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.4px' }}>Estimated monthly cost</Text>
            {dataDiskError ? (
              // an uncreatable config is never quoted (codex round-3) — point at the fix, don't show a number or "Estimating…"
              <Text size="sm" c="dimmed">Enter a valid data disk size ({DATA_DISK_GB.min}–{DATA_DISK_GB.max} GiB, or choose None) to see the estimate.</Text>
            ) : estimateError && !est ? (
              // the fetch failed with no usable figure — disclose the floor-not-free truth, NEVER a fabricated $0
              <Text size="sm" c="dimmed">
                Estimate unavailable right now — a running box still bills compute + disk{access === 'public' ? ' + IP' : ''}, and an
                asleep box still bills disk{access === 'public' ? ' + IP' : ''} 24/7. Unknown, never $0.
              </Text>
            ) : !est ? (
              <Text size="sm" c="dimmed">Estimating…</Text>
            ) : (
              <>
                {/* always BOTH rows — each figure is the whole truth or "—" (never $0); captions match `est`'s own config */}
                <Group gap="xs" wrap="wrap">
                  <Text size="sm"><b>Running</b> ~{fmtMonthly(est.runningMonthly, est.currency)}/mo</Text>
                  <Text size="xs" c="dimmed">compute + disk{access === 'public' ? ' + IP' : ''} · {priority === 'spot' ? 'spot rate, varies' : 'on-demand rate'}</Text>
                </Group>
                <Group gap="xs" wrap="wrap">
                  <Text size="sm"><b>Idle base</b> ~{fmtMonthly(est.idleMonthly, est.currency)}/mo</Text>
                  <Text size="xs" c="dimmed">disk{access === 'public' ? ' + IP' : ''}, 24/7 — asleep still bills, not free</Text>
                </Group>
                {(est.runningMonthly === null || est.idleMonthly === null) && (
                  <Text size="xs" c="dimmed">Some rates are unavailable right now — “—” means unknown, never $0.</Text>
                )}
                {diskMode === 'kept' && keptCheck.disk ? <Text size="xs">{keptDiskEstimateLine(keptCheck.disk)}</Text> : null}
                {reattachDisk ? <Text size="xs">{keptDiskEstimateLine(reattachDisk)}</Text> : null}
                <Text size="xs" c="dimmed">Excludes snapshot storage &amp; network egress (billed actuals include them).</Text>
              </>
            )}
          </Stack>
          {/* DEV provision mode — mock (safe) vs live (a REAL Azure spot VM, spends money). 'live' is selectable ONLY
              when the server can run one (IDLEZERO_ALLOW_LIVE_CREATE and ALLOW_LIVE_VM_CREATE both on); the server also enforces it. */}
          {provisionBlock}
          <Group justify="space-between" align="center" wrap="wrap">
            <Text size="xs" c="dimmed" style={{ flex: 1, minWidth: 260 }}>
              {priority === 'spot'
                ? 'Spot — if capacity is unavailable the box stays down (no automatic on-demand fallback). '
                : 'On-demand — a regular VM: no eviction, bills the on-demand rate whenever running. '}
              Running = compute + disk{access === 'public' ? ' + static IP' : ''};
              <b> asleep still bills disk{access === 'public' ? ' + IP' : ''} — not free</b>.{' '}
              {provisionMode === 'live'
                ? <b>This box is set to LIVE — creating it spends real money now.</b>
                : 'Runs the safe mock path (no cloud, no money) unless you switch Provision to Live.'}
            </Text>
            <Group>
              {planBlocked && <Text size="xs" c="red.8">Paused by your plan limit — see the panel above.</Text>}
              <Button variant="default" disabled={submitting} onClick={() => { setName(''); setSshPublicKey(''); setSshSourceCidr(''); setError(null); clearCreateDraft(); if (!fromProp) setTplId(null); }}>Cancel</Button>
              <Button disabled={!canSubmit} loading={submitting} onClick={() => submit()}>Create box</Button>
            </Group>
          </Group>
        </Stack>
      </Card>
    </Stack>
  );
}
