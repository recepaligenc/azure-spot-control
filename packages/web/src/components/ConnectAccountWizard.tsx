import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, Anchor, Badge, Button, Card, CloseButton, Code, Collapse, Divider, Group, List, Loader, Modal, Paper,
  PasswordInput, Popover, ScrollArea, SegmentedControl, SimpleGrid, Stack, Stepper, Table, Text, Textarea, TextInput,
  ThemeIcon, Timeline, Select,
} from '@mantine/core';
import { Calendar } from '@mantine/dates';
import { notifications } from '@mantine/notifications';
import { StatusBadge } from './StatusBadge';
import { ManagedResourceGroups } from './ManagedResourceGroups';
import { TypedNameConfirm } from './TypedNameConfirm';
import { GrantStepsV1 } from './GrantStepsV1';
import { CONNECTION_SCREEN_NAMES, NEW_CONNECTION_GENERATION, requiredCapability } from '@idlezero/contracts';

/** A4 (B3): the advanced custom-role action list — DERIVED from the canonical permission model, exported for the
 *  kept parity test (a hand-typed drift here once shipped a non-existent `query/action` string). */
export const CUSTOM_ROLE_ACTIONS: readonly string[] = [
  ...requiredCapability('observe').actions,
  ...requiredCapability('power').actions, // incl. Resources/tags/write — the Tags-API migration (2026-07-23) makes it the REAL tag-write grant
  ...requiredCapability('cost-billed').actions,
];
import { costVerifiedNow, roleVerifiedNow } from '../ui-model/connectionState';
import { ExpressConnectFlow } from './ExpressConnectFlow';
import { MicrosoftConnectionManager } from './MicrosoftConnectionManager';
import { MicrosoftConnectionWizard } from './MicrosoftConnectionWizard';
import { AzureDirectoryFields, azureDirectoryError } from './AzureDirectoryFields';
import { SP_WIZARD_STEPS } from '../ui-model/clusters';
import { formatGuidInput, guidChange, guidHex } from '../ui-model/guid-input';
import { AWS_ACCOUNT_MASK, GCP_PROJECT_MASK, maskedChange } from '../ui-model/masked-input';
import { api } from '../api';
import { ALERT_A11Y } from './alert-a11y';
import { evidenceTime } from '../lib/evidence-time';
import type {
  OnboardingProvider, OnboardingTier, IacForm, OnboardingBindV1, DryRunPlanV1,
  OnboardedAccountV1, CompleteBindV1, MtAccount, ExpectedAccountV1,
} from '../api';

/** The names the API gives a connection made now. */
const NEW_NAMES = CONNECTION_SCREEN_NAMES[NEW_CONNECTION_GENERATION];

/**
 * Connect / manage account WIZARD (M7 onboarding) — conforms to design/saas-mockups.html #accounts (the 3-step
 * flow) + design/track-b/m7-onboarding-DESIGN.md. Graduated access tier → least-priv role JSON (+ download) →
 * apply method (Terraform/Bicep/StackSet) with a dry-run plan + permission checker + uninstall note. Secret-less
 * assurance + cost honesty are always shown.
 *
 * MUTATION BOUNDARY (hard, §1.7 gate-1 / no-azure-vm-mutations): the real cloud APPLY that grants RBAC is ⛔ GATE-D,
 * owner-run. The wizard SIMULATES the whole flow on the mock API — createBind + plan (dry-run, read-only) +
 * complete (a SIMULATED register that updates the mock store). The live "apply in your cloud" step is a
 * clearly-marked owner action: there is NO live cloud call wired here. `simulateRegister` stands in for "the
 * customer applied the signed IaC in their own account, with their own admin", then we register the result.
 */

const PROVIDERS: { id: OnboardingProvider; label: string; color: string }[] = [
  { id: 'azure', label: 'Azure', color: 'blue' },
  { id: 'aws', label: 'AWS', color: 'orange' },
  { id: 'gcp', label: 'GCP', color: 'green' },
];
// Tier UI RETIRED (settled GATE-B decision: the granted role at its scope IS the connection).
// requestedTier remains an internal fixed value only while the onboarding contract requires one.
// Apply forms per cloud (design §4.4). Azure → Bicep; AWS → CloudFormation StackSet; GCP → Terraform.
const FORMS_FOR: Record<OnboardingProvider, { value: IacForm | 'portal'; label: string }[]> = {
  azure: [{ value: 'bicep', label: 'Bicep' }, { value: 'terraform', label: 'Terraform' }, { value: 'portal', label: 'Portal' }],
  aws: [{ value: 'cfn-stackset', label: 'CloudFormation StackSet' }, { value: 'terraform', label: 'Terraform' }],
  gcp: [{ value: 'gcp-tf', label: 'Terraform' }, { value: 'portal', label: 'Console' }],
};
const SECRETLESS_NOTE: Record<OnboardingProvider, string> = {
  azure: 'Multi-tenant Entra app + admin consent → a scoped SP. We hold a non-secret app/tenant id, never a key.',
  aws: 'Cross-account IAM role assumed with a per-customer ExternalId. We hold a role ARN, never a key.',
  gcp: 'Workload Identity Federation (dual-audience). We hold a provider/SA name, never an exported key.',
};

type CheckState =
  | { s: 'idle' }
  | { s: 'running' }
  | { s: 'done'; result: OnboardedAccountV1 }
  | { s: 'error'; m: string };

// RBAC-propagation window (wizard-v2 Round-3): a fresh 403 right after assigning can be propagation lag OR a missing
// role — indistinguishable from one probe. Auto-retry for ~5 minutes from the FIRST blocked sighting, THEN call it
// missing (a timed heuristic, not a claim of distinguishability — codex round-1 High-5).
const RBAC_LAG_WINDOW_MS = 5 * 60_000;
const RBAC_RETRY_EVERY_MS = 30_000;

/**
 * The 3-check Verify panel (wizard-v2 Round-3, GATE-B 2026-07-04) — shared by the connect flow's verify view and the
 * fix flow's Verify step. All THREE checks are LIVE probes the recheck endpoint runs: sign-in, scoped VM
 * inventory (role-usable), and the OPTIONAL billed-cost read (2026-07-04 — no longer design-forward). "OK + 0 managed VMs" is a
 * SUCCESS (role works, nothing tagged yet). While role-blocked inside the RBAC-lag window, auto-retries via onRetry.
 */
export function VerifyChecksPanel({ row, onRetry, retrying, retryLabel = '“Re-check”', onAckCost }: { row: MtAccount; onRetry?: () => void; retrying?: boolean; retryLabel?: string; onAckCost?: (ack: boolean) => void | Promise<void> }) {
  // GATE-B1 pick "A" (cost-401-guidance, owner 2026-07-04): the unauthorized remediation checklist sits
  // behind a "Why & how to fix" expander — closed by default (low-density rule; one card, one primary job).
  const [showCostFix, setShowCostFix] = useState(false);
  // cost-forbidden-guidance (owner 2026-07-04): the forbidden state gets its own step-by-step grant guide,
  // same closed-by-default expander pattern. useId: the panel renders in BOTH the connect flow and the fix
  // modal — a static collapse id could duplicate (codex round-1 a11y).
  const [showCostGrant, setShowCostGrant] = useState(false);
  const costGrantStepsId = useId();
  const costFixStepsId = useId();
  const signInChecked = row.lastTokenOkAt != null || row.healthStatus === 'token-error' || row.healthStatus === 'secret-expired';
  const signInOk = row.lastTokenOkAt != null && row.healthStatus !== 'token-error' && row.healthStatus !== 'secret-expired';
  // Evidence FRESHNESS (owner finding 2026-07-04): a dependent check's old ✓ must NEVER read as a fresh
  // approval. While sign-in is failing, role/cost are UNKNOWABLE (no token → no RBAC probe): their rows
  // show the unknowable state with the last-verified time explicitly marked NOT re-verified.
  const signInFailingNow = row.healthStatus === 'token-error' || row.healthStatus === 'secret-expired';
  // Day-honest evidence marks (bucket-C 2026-07-04): a previous-day probe time carries its day — HH:MM alone
  // made yesterday's ✓ read as fresh. Same-day stays compact.
  const hhmm = (iso: string) => evidenceTime(iso);
  const roleBlocked = signInOk && !!row.lastRoleError;
  const roleOk = signInOk && !roleBlocked && row.lastRoleOkAt != null;
  const scopeLabel = row.scopeRg ? `resource group “${row.scopeRg}”` : 'the whole subscription';
  // First-blocked timestamp anchors the lag window; render-time Date.now() is fine (never globally mock Date, §4.6).
  const firstBlockedAt = useRef<number | null>(null);
  if (roleBlocked && firstBlockedAt.current == null) firstBlockedAt.current = Date.now();
  if (!roleBlocked) firstBlockedAt.current = null;
  const inLagWindow = roleBlocked && firstBlockedAt.current != null && Date.now() - firstBlockedAt.current < RBAC_LAG_WINDOW_MS;
  useEffect(() => {
    if (!inLagWindow || !onRetry || retrying) return;
    const t = setTimeout(onRetry, RBAC_RETRY_EVERY_MS);
    return () => clearTimeout(t);
  });
  return (
    <Stack gap={6}>
      {retrying ? <Text size="xs" c="teal.8">↻ Probing now — the marks below refresh with this run.</Text> : null}
      <Paper withBorder p="xs" style={{ borderColor: signInOk ? 'var(--mantine-color-green-4)' : undefined }}>
        <Text size="xs" fw={700} c={signInOk ? 'green.8' : signInChecked ? 'red.8' : 'dimmed'}>
          {signInOk ? '✓' : signInChecked ? '✗' : '◌'} Signs in
        </Text>
        <Text size="xs" c="dimmed">
          {signInOk ? 'Entra token acquired — client id + secret/cert + tenant are right.'
            : signInChecked ? row.healthDetail
            : 'Not probed yet.'}
        </Text>
        {signInChecked && !signInOk ? (
          <Text size="xs" c="dimmed" mt={2}>Fix: Diagnose → <b>Step 3</b> (Tenant + Client id) or <b>Step 4</b> (Credential).</Text>
        ) : null}
      </Paper>
      <Paper withBorder p="xs" style={{ borderColor: roleOk && !signInFailingNow ? 'var(--mantine-color-green-4)' : roleBlocked ? 'var(--mantine-color-red-4)' : undefined }}>
        <Text size="xs" fw={700} c={signInFailingNow ? 'dimmed' : roleOk ? 'green.8' : roleBlocked ? 'red.8' : 'dimmed'}>
          {signInFailingNow ? '◌' : roleOk ? '✓' : roleBlocked ? '✗' : '◌'} Reads VM inventory in {scopeLabel}
        </Text>
        <Text size="xs" c="dimmed">
          {signInFailingNow
            ? `Unknowable right now — sign-in is failing, so RBAC cannot be checked.${row.lastRoleOkAt ? ` Last verified ${hhmm(row.lastRoleOkAt)} — NOT re-verified by this check.` : ''}`
            : roleOk
              ? row.lastRoleBoxCount === 0
                ? `Role usable (ok · ${row.lastRoleOkAt ? hhmm(row.lastRoleOkAt) : '—'}) — 0 managed VMs visible yet (NOT an error; ${row.nameGeneration ? `boxes tagged ${CONNECTION_SCREEN_NAMES[row.nameGeneration].managedTag} are managed` : 'take a box under management to see it here'}).`
                : `Role usable (ok · ${row.lastRoleOkAt ? hhmm(row.lastRoleOkAt) : '—'}) — ${row.lastRoleBoxCount} managed VM${row.lastRoleBoxCount === 1 ? '' : 's'} visible.`
              : roleBlocked
                ? `${row.lastRoleError} — sign-in alone cannot catch this (a valid token says nothing about RBAC).`
                : 'Runs after sign-in succeeds.'}
        </Text>
        <Text size="xs" c="dimmed" mt={2}>Start/stop rights are disclosed, not proven — proving them would mutate a VM, so we never fabricate a ✓ the app hasn’t earned.</Text>
      </Paper>
      {roleBlocked ? (
        inLagWindow ? (
          <Alert {...ALERT_A11Y} color="yellow" variant="light" title="⏳ Just assigned the role? RBAC can lag a few minutes.">
            <Text size="xs">
              A fresh 403 can be propagation lag OR a missing role — indistinguishable from here. Auto-retrying every
              30s for ~5 minutes{retrying ? ' (probing now…)' : ''}; after that, treat it as missing.
              Fix now if you know the cause: <b>Step 6</b> (re-do the grant) · <b>Step 5</b> (wrong/missing resource group).
            </Text>
          </Alert>
        ) : (
          <Alert color="red" variant="light" title="The role looks genuinely missing (not propagation lag).">
            <Text size="xs">
              The lag window has passed. Fix: <b>Step 6</b> — re-do the grant at {scopeLabel}; or, if you granted a
              different resource group, <b>Step 5</b> — fix the stored scope.
            </Text>
          </Alert>
        )
      ) : null}
      {(() => {
        const costOk = costVerifiedNow(row);
        const costBlocked = signInOk && !!row.lastCostError;
        // Owner finding 2026-07-04: the grant-role hint under a TRANSIENT failure reads as "role
        // missing" (unavailable ≠ forbidden — the probe's categories are distinct). The hint may
        // only accompany the states it is true advice for: forbidden, or not-probed-yet.
        // Branching is CATEGORY-DRIVEN (design COST-401-GUIDANCE §4 — the old `blocked && !forbidden
        // → transient` catch-all silently misclassified every new category as retryable). The string
        // sniff survives ONLY as the legacy fallback for rows probed before the field existed, and can
        // only distinguish forbidden-vs-transient (old rows predate `unauthorized`).
        const cat = row.lastCostErrorCategory;
        const costForbidden = costBlocked &&
          (cat != null ? cat === 'forbidden' : /forbidden|lacks permission/i.test(row.lastCostError ?? ''));
        // unauthorized: the cost API REJECTED the subscription/credential (unsupported offer type /
        // tenant mismatch / <48h-new subscription) — permanent-shaped; a role grant will NOT fix it.
        const costUnauthorized = costBlocked && cat === 'unauthorized';
        const costTransient = costBlocked && (cat === 'transient' || (cat == null && !costForbidden));
        // An UNKNOWN future category renders neutrally: no retry promise, no role hint (fail honest).
        const showRoleHint = !signInFailingNow && (costForbidden || (!costOk && !costBlocked));
        return (
          <Paper withBorder p="xs" style={{ borderColor: costOk ? 'var(--mantine-color-green-4)' : costBlocked ? 'var(--mantine-color-yellow-5)' : undefined }}>
            <Text size="xs" fw={700} c={costOk ? 'green.8' : costBlocked ? 'yellow.9' : 'dimmed'}>
              {costOk ? '✓' : costBlocked ? '△' : '◌'} Billed cost access
            </Text>
            <Text size="xs" c="dimmed">
              {signInFailingNow
                ? `Unknowable right now — sign-in is failing.${row.lastCostOkAt ? ` Last verified ${hhmm(row.lastCostOkAt)} — NOT re-verified by this check.` : ''}`
                : costOk
                  ? `Billed-cost read verified (ok · ${row.lastCostOkAt ? hhmm(row.lastCostOkAt) : '—'}) — billed actuals can populate.`
                  : costUnauthorized
                    ? `${row.lastCostError} — granting a role will NOT fix it. Optional: VMs still work; cost shows a disclosed reason.`
                    : costBlocked
                      ? `${row.lastCostError} — optional: VMs still work; cost shows a disclosed reason until access is verified.${costTransient ? ` Try again with ${retryLabel} below.` : ''}`
                      : 'Not probed yet — runs after sign-in succeeds.'}
            </Text>
            {showRoleHint ? (
              <Text size="xs" c="dimmed" mt={2}>Needs the “Cost Management Reader” role; without it cost degrades to a disclosed reason — VMs still work.</Text>
            ) : null}
            {costForbidden ? (
              <>
                <Anchor component="button" type="button" size="xs" fw={600} mt={2} aria-expanded={showCostGrant} aria-controls={costGrantStepsId} onClick={() => setShowCostGrant((v) => !v)}>
                  How to grant “Cost Management Reader” — step by step {showCostGrant ? '▲' : '▼'}
                </Anchor>
                <Collapse in={showCostGrant} id={costGrantStepsId}>
                  <List size="xs" spacing={4} mt={4} c="dimmed" type="ordered">
                    <List.Item>
                      <b>What to grant</b> — the built-in, read-only role <b>“Cost Management Reader”</b>, at the{' '}
                      <b>subscription</b> scope (a resource-group grant is not enough for cost).
                    </List.Item>
                    <List.Item>
                      <b>Portal</b> — Subscriptions → {row.subscriptionId ? <Code>{row.subscriptionId}</Code> : 'your subscription'} →{' '}
                      <b>Access control (IAM)</b> → <b>+ Add</b> → <b>Add role assignment</b> → Role:{' '}
                      <i>Cost Management Reader</i> → Members: your app → <b>Review + assign</b>.
                    </List.Item>
                    <List.Item>
                      <b>Or one CLI command</b> (values pre-filled from this account):
                      <CostGrantCommand subscriptionId={row.subscriptionId} assignee={row.clientId} />
                    </List.Item>
                    <List.Item>
                      <b>Just granted?</b> RBAC usually propagates in a few minutes (can take up to 10) — then hit{' '}
                      {retryLabel}; the mark flips to ✓ only on a live pass.
                    </List.Item>
                  </List>
                </Collapse>
              </>
            ) : null}
            {costUnauthorized ? (
              <>
                <Anchor component="button" type="button" size="xs" fw={600} mt={2} aria-expanded={showCostFix} aria-controls={costFixStepsId} onClick={() => setShowCostFix((v) => !v)}>
                  Why &amp; how to fix {showCostFix ? '▲' : '▼'}
                </Anchor>
                {/* Acknowledge (PERMISSIONS-AT-CONNECT §4): unauthorized-only; suppresses the ATTENTION escalation
                    (health/badge/alerts) — this evidence card itself always keeps showing the live truth. */}
                {onAckCost ? (
                  row.costAcknowledgedAt ? (
                    <Text size="xs" c="dimmed" mt={2}>
                      Acknowledged {evidenceTime(row.costAcknowledgedAt)} — the account no longer nags about cost.{' '}
                      <Anchor component="button" type="button" size="xs" onClick={() => void onAckCost(false)}>Undo</Anchor>
                    </Text>
                  ) : (
                    <Text size="xs" c="dimmed" mt={2}>
                      Can’t be fixed for this subscription type?{' '}
                      <Anchor component="button" type="button" size="xs" fw={600} onClick={() => void onAckCost(true)}>
                        Acknowledge — stop the attention nag
                      </Anchor>{' '}
                      (this card keeps showing the truth)
                    </Text>
                  )
                ) : null}
                <Collapse in={showCostFix} id={costFixStepsId}>
                  <List size="xs" spacing={4} mt={4} c="dimmed" type="ordered">
                    <List.Item>
                      <b>Check the offer type</b> — Portal → Subscriptions → Overview → <i>Offer ID</i>. Sponsorship
                      (MS-AZR-0036P / 0136P), Azure for Students (0170P / 0144P) and classic CSP (0145P) are{' '}
                      <b>not supported</b>: billed cost stays unavailable on this subscription; VMs are unaffected.
                    </List.Item>
                    <List.Item>
                      <b>Check the tenant</b> — the service principal’s tenant must be the subscription’s home tenant.
                      If it isn’t, re-connect the account with the right tenant.
                    </List.Item>
                    <List.Item>
                      <b>Brand-new subscription?</b> Cost Management can take up to 48 hours to activate — re-check later.
                    </List.Item>
                  </List>
                </Collapse>
              </>
            ) : null}
          </Paper>
        );
      })()}
      {(() => {
        // Verify check 4 (A5): Monitoring access — a zero-VM-safe Activity-Log probe. OPTIONAL like cost; a
        // LIVE ✓ is DISTINCT from the operator's declaration (an unproven declaration renders "declared", never ✓).
        const monOk = signInOk && row.lastMonitoringOkAt != null && !row.lastMonitoringError;
        const monFailed = signInOk && !!row.lastMonitoringError;
        const declaredAt = row.declaredGrants?.monitoringReader ?? null;
        if (signInFailingNow && (row.lastMonitoringOkAt || declaredAt)) {
          return (
            <Paper withBorder p="xs">
              <Text size="xs" fw={700} c="dimmed">? Monitoring (activity log) — unknowable while sign-in is failing</Text>
              <Text size="xs" c="dimmed">
                {row.lastMonitoringOkAt ? `Last verified ${hhmm(row.lastMonitoringOkAt)} — NOT re-verified.` : 'Declared by the operator — not re-verifiable without a working sign-in.'}
              </Text>
            </Paper>
          );
        }
        return (
          <Paper withBorder p="xs" style={{ borderColor: monOk ? 'var(--mantine-color-green-4)' : undefined }}>
            <Text size="xs" fw={700} c={monOk ? 'green.8' : monFailed ? 'orange.8' : 'dimmed'}>
              {monOk ? '✓' : monFailed ? '✗' : '◌'} Monitoring (activity log){!monOk && declaredAt ? ' — declared, not verified' : ''}
            </Text>
            <Text size="xs" c="dimmed">
              {monOk ? `Activity-log read verified live${row.lastMonitoringOkAt ? ` · ${hhmm(row.lastMonitoringOkAt)}` : ''} — works even with zero VMs.`
                : monFailed ? row.lastMonitoringError
                : declaredAt ? 'The operator recorded the grant; no live probe has confirmed it yet — re-check to verify.'
                : 'Optional. Not probed yet — grant “Monitoring Reader” on the subscription, then re-check.'}
            </Text>
          </Paper>
        );
      })()}
    </Stack>
  );
}

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// One-field-per-step rail titles for the SP branch (design/wizard-v2) — shared by the CONNECT flow and the FIX
// mode's "the wizard's own step" numbering (module-level so the fix early-return can reference it).
// Tenant id + Client id share ONE step — both are read off the SAME Azure screen (App registration → Overview), so
// collecting them together matches the real portal UX and saves a click.
// The canonical 6-step SP sequence (wizard-v2 Round-3, GATE-B 2026-07-04): Resource group is its OWN step (5 of 6) —
// it was an optional input buried in Grant's CLI branch, which is exactly where the create-vs-reuse choice got lost.
// Step order DERIVES from the azure-connection cluster canon (design/UI-CONSISTENCY.md §1, subsequence rule).
const SP_STEPS = SP_WIZARD_STEPS.map((s) => s.label);
// Azure resource-group name grammar (client-side mirror of the API DTO): 1–90 of alphanumerics/._()-, no trailing dot.
const RG_NAME = /^[A-Za-z0-9._()-]{1,90}$/;
const rgNameError = (rg: string): string | null =>
  RG_NAME.test(rg) && !rg.endsWith('.') ? null : 'Resource-group name: 1–90 letters/digits/._()- and no trailing period';
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/; // mirrors the real id-grammar.ts isGcpProjectId
// The NON-SECRET IaC-OUTPUT grammars — MIRROR the real backend id-grammar.ts (isAwsRoleArn / isGcpWifProvider /
// isGcpSaEmail) EXACTLY, so what the wizard accepts is exactly what the real `complete` accepts (no client/server
// drift — the mock→real swap is a seam flip, not a re-validation). The WIF provider uses the project NUMBER (digits)
// + the `//iam.googleapis.com/...` full-resource prefix, so it can NOT be derived from the project id — it must be
// collected from the customer's WIF output (codex F1: fabricating `projects/<id>/...` was rejected by the real API).
const AWS_ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,128}$/;
const GCP_WIF_PROVIDER = /^\/\/iam\.googleapis\.com\/projects\/\d{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{1,64}\/providers\/[a-z0-9-]{1,64}$/;
const GCP_SA_EMAIL = /^[a-z0-9-]{1,64}@[a-z0-9.-]{1,128}\.(iam\.)?gserviceaccount\.com$/;
type ApplyError = { field: 'arn' | 'wif' | 'sa'; message: string };
// Per-cloud identity inputs the bind needs (contract `expectedAccount` — the real backend grammar-validates these,
// so the wizard must collect + validate them, not send placeholders). Returns an { field, message } so the error
// attaches to the RIGHT input (a11y — the tenant error must mark the tenant field, not the subscription one).
type IdError = { field: 'account' | 'tenant'; message: string };
function validateIdentity(provider: OnboardingProvider, accountId: string, azureTenant: string): IdError | null {
  const id = accountId.trim();
  if (!id) return { field: 'account', message: provider === 'azure' ? 'Subscription id is required' : provider === 'aws' ? 'AWS account id is required' : 'GCP project id is required' };
  if (provider === 'azure') {
    if (!GUID.test(id)) return { field: 'account', message: 'Subscription id must be a GUID' };
    if (!GUID.test(azureTenant.trim())) return { field: 'tenant', message: 'Tenant id must be a GUID (it pins the consent-callback tenant check)' };
  }
  if (provider === 'aws' && !/^\d{12}$/.test(id)) return { field: 'account', message: 'AWS account id must be 12 digits' };
  if (provider === 'gcp' && !GCP_PROJECT.test(id)) return { field: 'account', message: 'Project id must be 6–30 chars: lowercase letter, then letters/digits/-, ending alphanumeric' };
  return null;
}
function expectedAccountOf(provider: OnboardingProvider, accountId: string, azureTenant: string): ExpectedAccountV1 {
  if (provider === 'azure') return { subscriptionId: accountId.trim(), azureTenantId: azureTenant.trim() };
  if (provider === 'aws') return { awsAccountId: accountId.trim() };
  return { gcpProjectId: accountId.trim() };
}

/** Human label for an account's credential model (§3 reconcile-back) — used in the SP result + the Manage banner. */
function credentialLabel(source?: MtAccount['source']): string {
  if (source === 'express-app') return 'Microsoft application';
  return source === 'sp-cert' ? 'SP · certificate' : source === 'sp-secret' ? 'SP · client secret' : 'federated (secret-less)';
}
/** True when the account authenticates via a stored secret/cert we vault (vs secret-less WIF) — drives source-aware copy + Manage. */
function isVaultedSp(source?: MtAccount['source']): boolean {
  return source === 'sp-secret' || source === 'sp-cert';
}

/** STRUCTURAL cert-PEM checks shared by the connect form and the Manage → Edit & fix form (mirrors the backend
 *  validateSpCertPem regexes; the authoritative X.509 PARSE stays server-side). Returns the field error or null. */
function certPemError(pemRaw: string): string | null {
  const pem = pemRaw.trim();
  if (!pem || pem.length > 20000) return 'Certificate PEM is required (1–20 000 characters)';
  if (!/-----BEGIN CERTIFICATE-----/.test(pem)) return 'Must contain a CERTIFICATE block';
  if (!/-----END CERTIFICATE-----/.test(pem)) return 'The CERTIFICATE block is not closed (missing -----END CERTIFICATE-----)';
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(pem)) return 'The private key must NOT be passphrase-encrypted (the Azure SDK needs an unencrypted key)';
  if (!/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(pem)) return 'Must include an unencrypted PRIVATE KEY block alongside the certificate';
  // codex Med: catch obvious NON-base64 "PEM-shaped garbage" in the cert body client-side (the authoritative
  // X.509 parse for expiry stays server-side). Lenient on length — a minimal valid body still passes.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test((pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/)?.[1] ?? '').replace(/\s+/g, ''))) return 'The CERTIFICATE block is not valid base64';
  return null;
}

/** LIVE per-field validity mark for a GUID input: green ✓ when the value is a valid GUID, a dimmed n/32 digit
 *  counter while it's a partial (the auto-formatting input — guidChange — makes every in-progress value a valid
 *  PREFIX, so "incomplete" must not be styled as "wrong", §4.8), red ✗ only for a value that can never become a
 *  GUID (programmatic/legacy). Gives the operator immediate "is what I pasted valid?" feedback (not only on submit). */
/** §4.8 lossy-paste feedback (codex R1-6): keeping salvaged hex from a paste that wasn't a GUID is
 *  silent data loss unless it's NAMED — a wrong-field paste (a secret, a resource name) must not
 *  quietly become plausible-looking gibberish. */
const guidPasteHint = (info: { kept: number; required: number; pastedContent: number }) =>
  info.pastedContent > info.required
    ? `Pasted text has ${info.pastedContent} hex characters — a GUID has exactly ${info.required}. Check you copied the right value.`
    : `Pasted text didn't contain a full GUID — kept ${info.kept} of ${info.required} hex digits. Check you copied the right value.`;

function guidMark(v: string) {
  const s = v.trim();
  if (!s) return null;
  if (GUID.test(s)) return <Text span c="green.7" fw={700} size="sm" aria-label="valid" style={{ pointerEvents: 'none' }}>✓</Text>;
  const hex = guidHex(s);
  return s === formatGuidInput(hex)
    ? <Text span c="dimmed" size="xs" aria-label={`incomplete — ${hex.length} of 32 digits`} style={{ pointerEvents: 'none', whiteSpace: 'nowrap' }}>{hex.length}/32</Text>
    : <Text span c="red.7" fw={700} size="sm" aria-label="not a GUID" style={{ pointerEvents: 'none' }}>✗</Text>;
}

/** DateInput's `dateParser` — parse a TYPED/PASTED expiry as **DD/MM/YYYY** (the Azure Portal format, so a copied value
 *  pastes correctly) OR **YYYY-MM-DD**. Returns a LOCAL-midnight Date (what DateInput/the calendar use), or null on a
 *  non-date / impossible calendar date (rejects 31/02). NOTE: DateInput's `valueFormat` only controls DISPLAY — without
 *  this parser it reads 01/07/2028 as MM/DD (Jan 7), so the parser is REQUIRED for the DD/MM/YYYY intent. */
function parseExpiryInput(input: string): Date | null {
  const s = input.trim();
  let y: number, mo: number, d: number;
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); // DD/MM/YYYY
  if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; } // YYYY-MM-DD
  else return null;
  const dt = new Date(y, mo - 1, d); // local midnight
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d ? dt : null; // reject overflow
}

/** Display form of a committed expiry: zero-padded DD/MM/YYYY (the Azure Portal format). */
function formatExpiry(d: Date): string {
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

/** §4.8 NORMALIZE-tier mask step for the expiry text — a PURE function of (previous text, raw new text,
 *  caret-at-end), applied on every controlled change. A complete valid value (incl. a pasted YYYY-MM-DD) is
 *  kept verbatim; an 8-digit paste ("01072028") is regrouped to DD/MM/YYYY; otherwise the charset is filtered
 *  to [0-9/], duplicate/leading separators collapse, and while the user is APPENDING digits at the end the
 *  day/month "/" is inserted for them ("01" → "01/", "01/07" → "01/07/"). A user-typed single-digit day/month
 *  ("1/7/2028") is never regrouped — whether "17" means day 17 or 1/7 is the user's call, not the mask's. */
export function maskExpiryText(prev: string, next: string, caretAtEnd: boolean): string {
  // §4.8 paste extraction: strip OUTER decoration (quotes/braces/brackets/whitespace) so a value copied as
  // "{01072028}" or '"2028-07-01"' still lands as one clean date (codex r1 F3).
  const stripped = next.trim().replace(/^["'{([\s]+/, '').replace(/["'})\]\s]+$/, '');
  if (parseExpiryInput(stripped)) return stripped;
  if (/^\d{8}$/.test(stripped)) return `${stripped.slice(0, 2)}/${stripped.slice(2, 4)}/${stripped.slice(4)}`;
  let v = next.replace(/[^\d/]/g, '').replace(/\/{2,}/g, '/').replace(/^\//, '');
  let parts = v.split('/');
  if (parts.length > 3) parts = [parts[0], parts[1], parts.slice(2).join('')]; // a 3rd "/" never starts a 4th group
  // Grammar caps live in the MASK on EVERY shape, not only keydown (codex r1 F4 + r2): the change path
  // (mobile/IME/paste) can never grow a 3-digit day/month or a 5-digit year. When APPENDING at the end an
  // overlong group FLOWS FORWARD ("011" → "01/1", "010720289" → "01/07/2028", excess past the year dropped) —
  // deterministic, because an overlong group is never valid; short user-typed groups are never merged.
  // Mid-string edits instead truncate within the edited group, so one inserted digit never cascades
  // through every following group.
  const caps = [2, 2, 4];
  if (caretAtEnd) {
    const out: string[] = [];
    let rest = '';
    for (let i = 0; i < 3 && (i < parts.length || rest); i++) {
      const g = rest + (parts[i] ?? '');
      out.push(g.slice(0, caps[i]));
      rest = g.slice(caps[i]);
    }
    v = out.join('/');
  } else {
    v = parts.slice(0, 3).map((g, i) => g.slice(0, caps[i])).join('/');
  }
  if (caretAtEnd && next.length > prev.length && (/^\d{2}$/.test(v) || /^\d{1,2}\/\d{2}$/.test(v))) v += '/';
  return v;
}

/** Day-granular "on or after" (mirrors DateInput's minDate semantics — the time of day is irrelevant). */
function onOrAfterDay(d: Date, min: Date): boolean {
  const num = (x: Date) => x.getFullYear() * 10000 + (x.getMonth() + 1) * 100 + x.getDate();
  return num(d) >= num(min);
}

/** The Secret-expiry field: a controlled text input with the §4.8 typing assist + a calendar popover —
 *  shared by BOTH instances (connect step + fix mode). It OWNS its text state, so the mask is an ordinary
 *  setState (no DOM-value mutation mid-event — that raced React's controlled-input restore and flaked).
 *  Commit semantics mirror Mantine's DateInput, which this replaces: a parseable in-range text commits the
 *  date; a partial/invalid text leaves the last commit untouched; blur canonicalizes the display back to the
 *  committed value; the calendar picks commit directly. Backspace/forward-Delete across an auto-inserted "/"
 *  removes the digit beside it too, so the mask never re-inserts what the user is deleting. */
function ExpiryDateInput({ label, value, onChange, error, description, inputWrapperOrder, placeholder, size, minDate }: {
  label: string;
  value: Date | null;
  onChange: (d: Date | null) => void;
  error?: string;
  description?: string;
  inputWrapperOrder?: ('label' | 'input' | 'description' | 'error')[];
  placeholder?: string;
  size?: string;
  minDate: Date;
}) {
  const [text, setText] = useState(value ? formatExpiry(value) : '');
  const [opened, setOpened] = useState(false);
  const [month, setMonth] = useState<Date>(value ?? new Date());
  const inputRef = useRef<HTMLInputElement>(null);
  const caretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    // Restore the caret after a mask rewrite (pair-delete / mid-string edits) — end-appends need no help.
    if (caretRef.current !== null) {
      inputRef.current?.setSelectionRange(caretRef.current, caretRef.current);
      caretRef.current = null;
    }
  }, [text]);
  useEffect(() => {
    // The parent cleared the committed value (method switch / reset): drop a stale full-date display.
    // A PARTIAL text is the user's in-progress typing (value is null then too) — never clobber it.
    if (value === null) setText((t) => (parseExpiryInput(t.trim()) ? '' : t));
  }, [value]);

  const commit = (v: string) => {
    if (v.trim() === '') { onChange(null); return; }
    const d = parseExpiryInput(v.trim());
    if (d && onOrAfterDay(d, minDate)) { onChange(d); setMonth(d); }
  };
  const apply = (v: string, caret: number | null) => {
    caretRef.current = caret;
    setText(v);
    commit(v);
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.currentTarget.value;
    const caretAtEnd = (e.currentTarget.selectionStart ?? raw.length) === raw.length;
    setOpened(true);
    apply(maskExpiryText(text, raw, caretAtEnd), caretAtEnd ? null : e.currentTarget.selectionStart);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      // With the calendar open, Escape closes ONLY the calendar (codex r1 F1). The surrounding Modal
      // listens on WINDOW in the CAPTURE phase, so stopPropagation here is too late — the containment is
      // the data-mantine-stop-propagation attribute set on the input while the calendar is open (below),
      // Mantine's own opt-out that its window listener checks. A second Escape closes the wizard normally.
      if (opened) { e.preventDefault(); setOpened(false); }
      return;
    }
    const start = e.currentTarget.selectionStart ?? text.length;
    const end = e.currentTarget.selectionEnd ?? start;
    if (e.key === 'Backspace' && start === end && start > 0 && text[start - 1] === '/') {
      e.preventDefault();
      const cut = Math.max(0, start - 2);
      apply(text.slice(0, cut) + text.slice(start), cut);
      return;
    }
    if (e.key === 'Delete' && start === end && text[start] === '/') {
      e.preventDefault();
      apply(text.slice(0, start) + text.slice(start + 2), start);
      return;
    }
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return; // navigation/shortcuts pass through
    if (!/[\d/]/.test(e.key)) { e.preventDefault(); return; } // date charset only (ISO "-" arrives via paste)
    if (e.key === '/' && (start === 0 || text[start - 1] === '/' || text.slice(0, start).split('/').length > 2)) { e.preventDefault(); return; }
    if (/\d/.test(e.key) && start === end && /^\d{2}\/\d{2}\/\d{4}$/.test(text)) e.preventDefault(); // grammar full
  };

  const handleBlur = () => {
    setOpened(false);
    // Canonicalize like DateInput's fixOnBlur: a parseable text renders zero-padded; anything else reverts
    // to the committed value (or empty) — the field never sits on uncommitted garbage after leaving it.
    const d = parseExpiryInput(text.trim());
    setText(d && onOrAfterDay(d, minDate) ? formatExpiry(d) : value ? formatExpiry(value) : '');
  };

  return (
    <Popover opened={opened} position="bottom-start" trapFocus={false} withinPortal shadow="md">
      <Popover.Target>
        <TextInput
          ref={inputRef} label={label} value={text} error={error} description={description}
          inputWrapperOrder={inputWrapperOrder} placeholder={placeholder} size={size} autoComplete="off"
          data-mantine-stop-propagation={opened ? 'true' : undefined}
          onChange={handleChange} onKeyDown={handleKeyDown} onBlur={handleBlur}
          onFocus={() => setOpened(true)} onClick={() => setOpened(true)}
          rightSection={text ? (
            <CloseButton size="sm" aria-label="Clear expiry" onMouseDown={(e) => e.preventDefault()}
              onClick={() => { onChange(null); setText(''); }} />
          ) : null}
        />
      </Popover.Target>
      {/* preventDefault keeps focus in the input while picking, so a calendar click never blur-reverts */}
      <Popover.Dropdown onMouseDown={(e) => e.preventDefault()}>
        <Calendar
          size="xs" minDate={minDate} date={month} onDateChange={setMonth}
          getDayProps={(day) => ({
            selected: !!value && formatExpiry(day) === formatExpiry(value),
            onClick: () => { onChange(day); setText(formatExpiry(day)); setMonth(day); setOpened(false); },
          })}
        />
      </Popover.Dropdown>
    </Popover>
  );
}

/** The client-secret expiry (a local-midnight Date from the DateInput) → a UTC-midnight ISO string, WITHOUT a timezone
 *  shift (Date.toISOString would move 01/07 → 30/06 in a +TZ). Takes the picked y/m/d as UTC midnight so the stored date
 *  is exactly what the operator selected/pasted. */
function expiryToIso(d: Date): string {
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString();
}

/** Expert "paste everything" fast path (GATE-B decision, design/wizard-v2). Extract SP fields from a pasted blob —
 *  accepts the `az ad sp create-for-rbac` JSON output (appId/password/tenant), env-var style (AZURE_CLIENT_ID=…),
 *  or our own key names — so an operator who already has the values skips the per-field steps. Returns only the
 *  fields it could confidently read; never throws (a paste it can't parse just yields an empty object). */
/**
 * The OPTIONAL billed-cost grant, offered on BOTH az-command grant surfaces (connect Step 6 CLI
 * branch + fix-mode grant) via this single component so the copies never drift (§1.4). Cost is
 * optional by design (project rule: without the role, cost degrades to a disclosed reason — VMs
 * still work) and the role must sit at the SUBSCRIPTION scope (billed-cost access is
 * subscription-level, independent of the VM role's RG scope).
 */
export function OptionalCostGrant({ subscriptionId, assignee }: { subscriptionId?: string | null; assignee?: string | null }) {
  return (
    <Paper withBorder p="xs" mt={4}>
      <Text size="xs" fw={600}>Optional — billed cost (add now or any time later)</Text>
      <Text size="xs" c="dimmed">
        Billed actuals need the “Cost Management Reader” role at the <b>subscription</b> scope (an
        RG scope is not enough for cost). Without it, cost shows a disclosed reason — VMs still work.
      </Text>
      <CostGrantCommand subscriptionId={subscriptionId} assignee={assignee} />
    </Paper>
  );
}

/** The single az-command source for the Cost Management Reader grant (§1.4): the optional-grant card AND the
 *  verify panel's forbidden-state step-by-step guide render THIS block, so the two copies can never drift. */
export function CostGrantCommand({ subscriptionId, assignee }: { subscriptionId?: string | null; assignee?: string | null }) {
  return (
    <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{`az role assignment create \\
  --assignee ${assignee || '<CLIENT_ID>'} \\
  --role "Cost Management Reader" \\
  --scope /subscriptions/${subscriptionId || '<SUB_ID>'}`}</Code>
  );
}

/** The portal/IAM path's optional-cost step body (re-audit F2) — exported for its own render test. */
export function PortalCostStepBody() {
  return (
    <Text size="xs" c="dimmed">
      Want billed cost too? Repeat “Add role assignment” with the <b>“Cost Management Reader”</b> role at the
      <b> subscription</b> scope (an RG scope is not enough for cost). Optional — without it, cost shows a
      disclosed reason; VMs still work.
    </Text>
  );
}

export function parsePastedCredentials(text: string): { name?: string; sub?: string; tenant?: string; client?: string; secret?: string; rg?: string } {
  // Object.create(null) so a pasted key like `__proto__` can never pollute Object.prototype (codex — even though norm()
  // strips it, a null-proto map is belt-and-braces).
  const kv: Record<string, string> = Object.create(null);
  const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
  const s = (text ?? '').trim();
  if (!s) return {};
  // (1) Extract the FIRST JSON object even if extra lines follow it (codex Med: a blob = az JSON + a `subscriptionId=…`
  //     line used to lose the JSON fields, because JSON.parse on the whole string failed). Handles pretty (multi-line) JSON.
  const jsonMatch = s.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const p: unknown = JSON.parse(jsonMatch[0]);
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        for (const [k, v] of Object.entries(p as Record<string, unknown>)) if (typeof v === 'string' && v.trim()) kv[norm(k)] = v.trim();
      }
    } catch { /* not valid JSON — env lines below still run */ }
  }
  // (2) KEY=VALUE / KEY: VALUE env-style lines. Strip ONLY a MATCHED surrounding quote pair; do NOT strip trailing commas
  //     (they may be part of a secret, codex Low — JSON commas are already handled by (1)). A key already set by the JSON
  //     object wins (don't let a duplicate line clobber it).
  for (const line of s.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z0-9_.\- ]+?)\s*[:=]\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const key = norm(m[1]);
    if (kv[key]) continue;
    let val = m[2].trim();
    const q = val[0];
    if ((q === '"' || q === "'") && val.length >= 2 && val[val.length - 1] === q) val = val.slice(1, -1);
    if (val) kv[key] = val;
  }
  const get = (...aliases: string[]): string | undefined => { for (const a of aliases) if (kv[a]) return kv[a]; return undefined; };
  const out: { name?: string; sub?: string; tenant?: string; client?: string; secret?: string; rg?: string } = {};
  const name = get('name', 'accountname', 'displayname'); if (name) out.name = name;
  const sub = get('subscriptionid', 'subscription', 'subid', 'azuresubscriptionid'); if (sub) out.sub = sub;
  const tenant = get('tenant', 'tenantid', 'azuretenantid', 'directorytenantid', 'azuretenant'); if (tenant) out.tenant = tenant;
  const client = get('appid', 'clientid', 'applicationid', 'azureclientid'); if (client) out.client = client;
  const secret = get('password', 'clientsecret', 'azureclientsecret', 'secret'); if (secret) out.secret = secret;
  const rg = get('resourcegroup', 'rg', 'resourcegroupname'); if (rg) out.rg = rg;
  return out;
}

/**
 * The removal confirm's line about boxes. Removing an account takes the records of the boxes reached through it —
 * they leave every screen and stop counting toward the plan — but the VMs are NOT deleted in Azure, and a VM nobody
 * manages still bills: compute while it runs, and its disk and public IP even while stopped (a stopped VM is not free).
 */
export function removalBoxesLine(count: number | null): string {
  const azure = 'The VMs are NOT deleted in Azure: a running one keeps billing compute, disk and public IP, and a stopped one still bills disk and public IP. Delete a box here first if you want it gone.';
  if (count === 0) return 'No boxes are managed through this account.';
  if (count === null) return `Any boxes managed through this account leave this workspace. ${azure}`;
  return `${count} box${count === 1 ? '' : 'es'} managed through this account leave${count === 1 ? 's' : ''} this workspace. ${azure}`;
}

type ConnectAccountWizardProps = {
  opened: boolean;
  managing?: MtAccount | null;
  initialInteractiveConnection?: { connection: string; name: string };
  onClose: () => void;
  // A typed outcome (not a bare string) so the parent shows the RIGHT toast — an offboard must never read as
  // "Account connected" (codex F4), and an SP credential that is only STORED (RBAC not yet verified) must never read as
  // "is now managed" (codex domain-conformance: storing a credential ≠ usable management). `accountName` is a human label.
  onChanged: (outcome: { kind: 'connected' | 'registered' | 'upgraded' | 'offboarded' | 'fixed'; accountName: string }) => void;
  // The row changed WITHOUT the flow finishing (an in-place Edit & fix / a recheck) — the parent refreshes the list
  // behind the still-open modal, so the operator can fix → verify → close in one sitting.
  onRowChanged?: (changedAccountId?: string) => void;
  onVerify?: (id: string, manual?: boolean, afterChange?: boolean) => Promise<MtAccount | null>;
};

export function ConnectAccountWizard(props: ConnectAccountWizardProps) {
  if (props.managing?.source === 'express-app') return <ExpressAccountModal key={props.managing.id} {...props} account={props.managing}/>;
  return <LegacyConnectAccountWizard {...props}/>;
}

function ExpressAccountModal({ account, opened, onClose, onRowChanged, onVerify }: ConnectAccountWizardProps & { account: MtAccount }) {
  const [reconfirm, setReconfirm] = useState(false);
  return <Modal opened={opened} onClose={onClose} title="Manage Microsoft connection" size="xl">
    {reconfirm ? <MicrosoftConnectionWizard opened role="admin" accounts={[account]} accountsStatus="ready"
      onConnectionsChange={() => {}} reauthorizeAccount={account} onClose={() => setReconfirm(false)}
      onSaved={() => onRowChanged?.()} onOpenAccount={() => setReconfirm(false)} onVerify={onVerify}/>
      : <MicrosoftConnectionManager account={account} onBack={onClose} onChanged={() => onRowChanged?.()}
        onRemoved={() => { onRowChanged?.(); onClose(); }} onReconfirm={() => setReconfirm(true)} onVerify={onVerify}/>}
  </Modal>;
}

function LegacyConnectAccountWizard({ opened, managing, onClose, onChanged, onRowChanged, onVerify, initialInteractiveConnection }: ConnectAccountWizardProps) {
  // Express "connect a NEW subscription" inputs — non-secret identifiers only.
  const [expressName, setExpressName] = useState(initialInteractiveConnection?.name ?? '');
  const [expressStarted, setExpressStarted] = useState(!!initialInteractiveConnection);
  /**
   * Directories this org was already approved in. Offering them turns "connect another subscription" into a single
   * scope choice — the approval is per directory and still in force, so re-asking would be theatre.
   */
  const [expressDirs, setExpressDirs] = useState<Array<{ tenantId: string; grantedAt: string; verified: boolean }>>([]);
  const [expressDir, setExpressDir] = useState<string | null>(null);
  const [expressNewDirectory, setExpressNewDirectory] = useState('');
  const expressDirectory = expressDir ?? (expressNewDirectory.trim().toLowerCase() || undefined);
  const canStartExpress = !!expressName.trim() && !azureDirectoryError(expressDirectory ?? '');
  const [active, setActive] = useState(0);
  const [provider, setProvider] = useState<OnboardingProvider>(managing?.cloud ?? 'azure');
  // Tier UI retired: the single internal grant request is the product's core promise (manage/power
  // boxes) — 'the granted role IS the tier'. Kept only while the onboarding contract requires a value.
  const [tier, setTier] = useState<OnboardingTier>('power');
  const [form, setForm] = useState<string>(FORMS_FOR[managing?.cloud ?? 'azure'][0].value);
  // The account identity the bind is pinned to (grammar-validated; the real backend rejects malformed ids — A8).
  const [accountId, setAccountId] = useState('');
  const [azureTenant, setAzureTenant] = useState('');
  const [idError, setIdError] = useState<IdError | null>(null);
  const [bind, setBind] = useState<OnboardingBindV1 | null>(null);
  const [plan, setPlan] = useState<DryRunPlanV1 | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [check, setCheck] = useState<CheckState>({ s: 'idle' });
  // The NON-SECRET IaC outputs the customer reports AFTER applying the module out-of-band (the role ARN / WIF
  // provider + runtime SA email). The real backend grammar-validates these and REJECTS a malformed value, so the
  // wizard COLLECTS + validates them — it must not fabricate a placeholder the real `complete` would reject (F1).
  const [awsRoleArn, setAwsRoleArn] = useState('');
  const [gcpWifProvider, setGcpWifProvider] = useState('');
  const [gcpSaEmail, setGcpSaEmail] = useState('');
  const [applyError, setApplyError] = useState<ApplyError | null>(null);

  // ── Credential-model choice (design/CONNECT-WIZARD-CREDENTIAL-MODELS.md). 'choose' = the Step-0 fork; 'wif' = the
  // existing secret-less IaC/consent flow (unchanged); 'sp' = the NEW Service-Principal branch (secret OR cert → Vault).
  type CredModel = 'choose' | 'sp' | 'wif' | 'express';
  const [credModel, setCredModel] = useState<CredModel>(initialInteractiveConnection ? 'express' : 'choose');
  // SP branch form + result state. The secret/cert never leaves this component except in the create call; it is never
  // stored in the row or logged (§5.3). `spResult` (Step 2) is the honest "credential registered — access not verified".
  const [spName, setSpName] = useState('');
  const [spSub, setSpSub] = useState('');
  const [spTenant, setSpTenant] = useState('');
  const [spClient, setSpClient] = useState('');
  const [spMethod, setSpMethod] = useState<'secret' | 'cert'>('secret');
  const [spSecret, setSpSecret] = useState('');
  const [spCert, setSpCert] = useState('');
  const [spExpiry, setSpExpiry] = useState<Date | null>(null); // a client secret's expiry — REQUIRED (F4); DateInput
  const [spErrors, setSpErrors] = useState<Record<string, string>>({});
  const [spSubmitting, setSpSubmitting] = useState(false);
  const [spResult, setSpResult] = useState<MtAccount | null>(null);
  // Once the account is saved its own names count; until then, the names a new connection gets.
  const spManagedTag = CONNECTION_SCREEN_NAMES[spResult?.nameGeneration ?? NEW_CONNECTION_GENERATION].managedTag;
  const [spRechecking, setSpRechecking] = useState(false);
  const [spHelp, setSpHelp] = useState(false); // the collapsible "how do I create these?" (Azure Portal + az) panel
  // Step 5 (Resource group) — the THREE-WAY scope choice (wizard-v2 Round-3). The chosen RG is SENT to the API
  // (`scopeRg`, stored on the account) so the verify probe + worker list at the scope the role was granted on.
  const [spScopeChoice, setSpScopeChoice] = useState<'existing' | 'new' | 'subscription'>('existing');
  const [spRg, setSpRg] = useState(''); // the RG name (existing or to-create); '' only valid with the subscription choice
  const [spRgRegion, setSpRgRegion] = useState('westeurope'); // the `az group create` region — free entry, not hardcoded
  const [iamMethod, setIamMethod] = useState<'cli' | 'portal'>('cli'); // the IAM-grant step wizard: ONE method at a time, not both
  const [iamAdvanced, setIamAdvanced] = useState(false); // "even tighter — a custom role" (collapsed by default to cut clutter)
  // One-field-per-step wizard (design/wizard-v2, GATE-B 2026-07-02). The SP branch collects ONE thing per screen so the
  // grant command on the Grant step is fully assembled (no <CLIENT_ID>/<SUB_ID> placeholders). Steps: 0 name · 1 sub ·
  // 2 tenant · 3 client · 4 credential · 5 resource-group · 6 grant+register. spResult then drives verify/done.
  const [spStep, setSpStep] = useState(0);
  const [spPaste, setSpPaste] = useState(''); // expert "paste everything" fast path (GATE-B) — parsed, never sent as-is
  const [spPasteOpen, setSpPasteOpen] = useState(false);

  // Guard async completions: a wizard closed mid-flight must NOT cascade/toast after unmount (no stale connect).
  const alive = useRef(true);
  // How many boxes are reached through the account being managed — the number the removal confirm must state,
  // because removing the account takes their records with it. null = not known (the confirm then says so generally).
  const [boxesOnAccount, setBoxesOnAccount] = useState<number | null>(null);
  useEffect(() => {
    setBoxesOnAccount(null);
    if (!managing) return;
    let live = true;
    void api.mt.vms.list()
      .then((vms) => {
        if (!live) return;
        // A server older than this screen sends no `accountId`, and counting then would say "No boxes" about an
        // account that has some. Unknown is the honest answer, and the confirm still warns (version skew).
        if (vms.some((v) => typeof v.accountId !== 'string')) { setBoxesOnAccount(null); return; }
        setBoxesOnAccount(vms.filter((v) => v.accountId === managing.id).length);
      })
      .catch(() => { if (live) setBoxesOnAccount(null); });
    return () => { live = false; };
  }, [managing]);
  // Loaded when the express card opens; an empty list simply means nothing to offer yet.
  useEffect(() => {
    if (credModel !== 'express' || initialInteractiveConnection) return;
    let live = true;
    void api.mt.express.directories()
      .then((d) => { if (live) setExpressDirs(d); })
      .catch(() => { if (live) setExpressDirs([]); });
    return () => { live = false; };
  }, [credModel, initialInteractiveConnection]);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // Validate the SP form against the backend grammar (CreateMtAccountDto + validateSpCertPem's STRUCTURAL rules) so the
  // form catches what it can before sending (design §2.1). ONE authoritative check stays server-side: the X.509 cert
  // PARSE (certNotAfter) — the browser has no X509Certificate, so a structurally-valid-but-unparseable cert is caught by
  // the API's 400 (surfaced via spErrors.form), not here. Returns field→message (empty = valid).
  const validateSp = (): Record<string, string> => {
    const e: Record<string, string> = {};
    const name = spName.trim();
    if (name.length < 1 || name.length > 80) e.name = 'Name is required (1–80 characters)';
    if (!GUID.test(spSub.trim())) e.sub = 'Subscription id must be a GUID';
    if (!GUID.test(spTenant.trim())) e.tenant = 'Tenant id must be a GUID';
    if (!GUID.test(spClient.trim())) e.client = 'Client (application) id must be a GUID';
    if (spMethod === 'secret') {
      if (!spSecret || spSecret.length > 500) e.secret = 'Client secret is required (1–500 characters)';
      // codex Low: block an ALREADY-EXPIRED secret client-side — it can never authenticate, so registering it would just
      // create a false-"registered" row that fails at first use. DateInput yields a valid Date or null (no bad-format case).
      if (!spExpiry) e.expiry = 'Secret expiry is required — a client secret always expires, and we warn you before it does';
      else if (spExpiry.getTime() <= Date.now()) e.expiry = 'Secret expiry must be a FUTURE date — an already-expired secret can’t authenticate';
    } else {
      // STRUCTURAL checks only (the shared certPemError — mirrors validateSpCertPem's regex). The X.509 PARSE
      // (certNotAfter must be readable) is SERVER-AUTHORITATIVE — the browser has no X509Certificate — so a
      // structurally-valid-but-unparseable cert is caught by the API's 400, which submitSp surfaces via
      // spErrors.form (client-looser-than-server is fine at a validate-at-the-boundary trust point, §5.1).
      const err = certPemError(spCert);
      if (err) e.cert = err;
    }
    // Step 5 scope: an existing/new-RG choice needs a valid RG name; the subscription choice needs none.
    if (spScopeChoice !== 'subscription') {
      const err = rgNameError(spRg.trim());
      if (err) e.rg = err;
    }
    return e;
  };

  // Register the SP credential → POST /mt/accounts (the secret/cert lands org+user-scoped in Vault, R3.4). On success we
  // move to Step 2 (registered — access not yet verified); we do NOT call onChanged yet (that closes the wizard) so the
  // operator can run the permission check first. A malformed value is caught HERE (never sent for the real API to reject).
  const submitSp = async () => {
    const e = validateSp();
    setSpErrors(e);
    if (Object.keys(e).length) return;
    setSpSubmitting(true);
    try {
      const input = {
        name: spName.trim(), subscriptionId: spSub.trim(), azureTenantId: spTenant.trim(), clientId: spClient.trim(),
        ...(spMethod === 'secret'
          ? { clientSecret: spSecret, secretExpiresAt: expiryToIso(spExpiry!) }
          : { clientCertificatePem: spCert.trim() }),
        // The Step-5 scope choice is STORED on the account (drives the scoped verify probe + worker list).
        ...(spScopeChoice !== 'subscription' && spRg.trim() ? { scopeRg: spRg.trim() } : {}),
      };
      const row = await api.mt.accounts.createSp(input);
      if (!alive.current) return;
      // Minimize the secret's lifetime in the JS heap (§5.3): once it's been sent + vaulted, drop the plaintext from
      // component state immediately — the Step-2 result + recheck never need it again (codex hardening).
      setSpSecret(''); setSpCert('');
      setSpResult(row);
    } catch {
      // §5.3 (codex High): NEVER render a raw server/proxy message on this secret-bearing form — it could echo
      // request detail back at the operator. The grammar is already validated client-side (validateSp), so a failure
      // here is a duplicate / Vault-unavailable / permission issue → a FIXED, secret-safe message suffices (the real,
      // un-echoed error is logged server-side).
      if (alive.current) setSpErrors({ form: 'Could not register the service principal — check the ids and try again. If it persists, the credential store may be unavailable.' });
    } finally {
      if (alive.current) setSpSubmitting(false);
    }
  };

  // Live auth probe on the just-registered SP account (proves the credential AUTHENTICATES — not that its RBAC scope is
  // least-privilege; that is deferred). In this env with no `az` the real probe fails honestly; the mock simulates ok.
  // Acknowledge/undo the unauthorized cost state (PERMISSIONS-AT-CONNECT §4) — refreshes the row so the
  // suppressed/unsuppressed health shows immediately; evidence on the card stays live either way.
  const ackCostSp = async (ack: boolean) => {
    if (!spResult) return;
    try {
      const row = ack ? await api.mt.ackCost(spResult.id) : await api.mt.clearCostAck(spResult.id);
      if (alive.current) setSpResult(row);
    } catch (err) {
      if (alive.current) notifications.show({ color: 'orange', message: err instanceof Error ? err.message : 'Could not update the acknowledgment.' });
    }
  };

  const verifyAccount = async (id: string, manual: boolean, afterChange = false): Promise<MtAccount> => {
    const current = onVerify ? await onVerify(id, manual, afterChange) : await api.mt.accounts.recheck(id);
    if (!current || current.id !== id) throw new Error('The access check could not finish. Review the saved results and try again.');
    return current;
  };

  const recheckSp = async (manual = false) => {
    if (!spResult) return;
    setSpRechecking(true);
    try {
      const row = await verifyAccount(spResult.id, manual);
      if (alive.current) setSpResult(row);
    } catch (err) {
      if (alive.current) notifications.show({ color: 'orange', message: err instanceof Error ? err.message : 'Sign-in check failed — the credential could not acquire a management token (expected without live Azure here).' });
    } finally {
      if (alive.current) setSpRechecking(false);
    }
  };

  // Leaving the SP form (Back → credential-model choice) SCRUBS the secret/cert from state — no plaintext
  // credential should linger just because the operator stepped back before submitting (codex Low, §5.3).
  const leaveSp = () => { setSpSecret(''); setSpCert(''); setSpPaste(''); setSpPasteOpen(false); setSpErrors({}); setCredModel('choose'); };

  const reset = () => {
    setActive(0); setProvider(managing?.cloud ?? 'azure'); setTier('power'); setForm(FORMS_FOR[managing?.cloud ?? 'azure'][0].value);
    setAccountId(''); setAzureTenant(''); setIdError(null);
    setBind(null); setPlan(null); setCheck({ s: 'idle' });
    setAwsRoleArn(''); setGcpWifProvider(''); setGcpSaEmail(''); setApplyError(null);
    setCredModel('choose');
    setExpressName(''); setExpressStarted(false); setExpressDir(null); setExpressNewDirectory('');
    setSpName(''); setSpSub(''); setSpTenant(''); setSpClient(''); setSpMethod('secret');
    setSpSecret(''); setSpCert(''); setSpExpiry(null); setSpErrors({}); setSpResult(null); setSpHelp(false); setSpRg('');
    setSpScopeChoice('existing'); setSpRgRegion('westeurope');
    setIamMethod('cli'); setIamAdvanced(false); setSpStep(0); setSpPaste(''); setSpPasteOpen(false);
    // reset the FIX flow too — no credential plaintext outlives the modal (§5.3; sp fields scrubbed above)
    setFixStep('diagnose'); setFixVerify({ s: 'idle' }); setFixErr(null); setFixTriage('credential'); setQuickName(managing?.name ?? '');
  };
  const close = () => { alive.current = false; reset(); onClose(); };

  // Step 1 → 2: validate the identity, start the onboarding bind, then fetch the dry-run plan (read-only — no mutation).
  const toReview = async () => {
    const v = validateIdentity(provider, accountId, azureTenant);
    setIdError(v);
    if (v) return;
    setPlanLoading(true);
    try {
      const b = await api.mt.onboarding.createBind({ provider, requestedTier: tier, expectedAccount: expectedAccountOf(provider, accountId, azureTenant) });
      const p = await api.mt.onboarding.plan(b.bindId);
      if (!alive.current) return;
      setBind(b);
      setPlan(p);
      setForm(FORMS_FOR[provider][0].value);
      // Seed the register-step inputs with the derived, grammar-VALID defaults (editable — the customer overrides
      // with the exact value their IaC output). The AWS role name + GCP SA email match the catalog template; the WIF
      // provider has NO derivable default (it needs the project NUMBER, not the id), so it stays empty with a format
      // placeholder the customer pastes their WIF output into.
      const acct = accountId.trim();
      setAwsRoleArn(provider === 'aws' ? `arn:aws:iam::${acct}:role/${NEW_NAMES.guideAwsRole}` : '');
      setGcpSaEmail(provider === 'gcp' ? `${NEW_NAMES.guidePrefix}runtime@${acct}.iam.gserviceaccount.com` : '');
      setGcpWifProvider('');
      setApplyError(null);
      setActive(1);
    } catch (e) {
      if (alive.current) notifications.show({ color: 'red', message: e instanceof Error ? e.message : 'Could not start the connection' });
    } finally {
      if (alive.current) setPlanLoading(false);
    }
  };

  const downloadRoleJson = () => {
    if (!plan) return;
    const blob = new Blob([JSON.stringify(plan.rolePolicyJson, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `spot-devboxes-${provider}-${tier}-role.json`;
    a.click();
    URL.revokeObjectURL(url);
    notifications.show({ color: 'blue', message: 'Least-privilege role JSON downloaded — share it with your security reviewer.' });
  };

  // Build the completion body from the IaC outputs the customer REPORTS (the role ARN / WIF provider + SA email the
  // module produced). The IaC that CREATED these is the customer admin's out-of-band, ⛔ GATE-D apply — the wizard
  // only REGISTERS the reported result. These are grammar-validated CLIENT-SIDE with the SAME rules the real backend
  // enforces (id-grammar.ts), so a malformed value is caught here, not silently sent for the real API to reject (F1:
  // the previous version FABRICATED a `projects/<id>/...` WIF name that the real grammar rejects). Returns null +
  // sets the field-attached `applyError` on a grammar failure. NOTE: Azure has NO completion body — it completes via
  // the Entra admin-consent callback (a live SP provision = ⛔ GATE-D), so the wizard NEVER calls `complete` for Azure.
  const completeBodyFor = (): CompleteBindV1 | null => {
    if (provider === 'aws') {
      const arn = awsRoleArn.trim();
      if (!AWS_ROLE_ARN.test(arn)) {
        setApplyError({ field: 'arn', message: 'Role ARN must be arn:aws:iam::<12-digit-account>:role/<name> — paste the exact ARN your StackSet/Terraform output.' });
        return null;
      }
      return { aws: { assumeRoleArn: arn } };
    }
    if (provider === 'gcp') {
      const wif = gcpWifProvider.trim();
      const sa = gcpSaEmail.trim();
      if (!GCP_WIF_PROVIDER.test(wif)) {
        setApplyError({ field: 'wif', message: 'WIF provider must be //iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider> — copy it from your Terraform/Console output (it uses the project NUMBER, not the id).' });
        return null;
      }
      if (!GCP_SA_EMAIL.test(sa)) {
        setApplyError({ field: 'sa', message: 'Service-account email must be <name>@<project>.iam.gserviceaccount.com.' });
        return null;
      }
      return { gcp: { wifProvider: wif, serviceAccountEmail: sa } };
    }
    return null; // azure → consent callback, never here
  };

  // REGISTER the (customer-applied) identity. There is NO live cloud call: complete only registers metadata; the
  // backend's cloud probe is a mocked GATE-D seam. A `verified` result cascades into the list; a `needs-attention`
  // (partial) result stays in the wizard for an explicit accept/re-apply (no silent downgrade, §6).
  const registerApplied = async () => {
    if (!bind) return;
    setApplyError(null);
    const completeBody = completeBodyFor();
    if (!completeBody) return; // azure path, or a client-side grammar failure (applyError is now set on the field)
    setCheck({ s: 'running' });
    try {
      const result = await api.mt.onboarding.complete(bind.bindId, completeBody);
      if (!alive.current) return;
      setCheck({ s: 'done', result });
      if (result.accountState === 'verified') {
        onChanged({ kind: 'connected', accountName: `${result.provider} account ${result.accountId}` });
      }
    } catch (e) {
      if (alive.current) setCheck({ s: 'error', m: e instanceof Error ? e.message : 'Registration failed — rolled back, nothing was granted' });
    }
  };

  const acceptPartial = async () => {
    if (check.s !== 'done') return;
    try {
      // Accept the actually-requested tier via an audited grant (design §6, no silent auto-downgrade). The grant
      // RE-PROBES: it only verifies if the perms now exist. We RESPECT the returned accountState — a still-partial
      // grant does NOT cascade as connected (no false success); only a verified grant finishes the flow.
      const granted = check.result.grantedTier;
      const res = await api.mt.accountGrant(check.result.accountId, { tier: granted });
      if (!alive.current) return;
      if (res.accountState === 'verified') {
        onChanged({ kind: 'connected', accountName: `${res.provider} account ${res.accountId} (${res.grantedTier})` });
      } else {
        setCheck({ s: 'done', result: res });
        notifications.show({ color: 'orange', message: 'Still partial — the granted permissions are not present yet. Re-apply the IaC, then re-check.' });
      }
    } catch (e) {
      if (alive.current) notifications.show({ color: 'red', message: e instanceof Error ? e.message : 'Could not accept the tier' });
    }
  };

  const title = managing ? `Manage account · ${managing.name}` : 'Connect account';
  const isAzure = provider === 'azure';

  // ── MANAGE an EXISTING account (the per-row Manage/Fix) — operates on managing.id via the grant /
  // permission-check / offboard endpoints; it does NOT mint a new onboarding bind (that is the connect flow). ──
  // The account's CURRENT granted tier (structured) — Manage offers ONLY strictly-higher tiers, so an "Upgrade"
  const [manageBusy, setManageBusy] = useState<null | 'check' | 'grant' | 'offboard'>(null);
  const [manageMsg, setManageMsg] = useState<string | null>(null);

  // ── FIX MODE (design/wizard-v2 04/05 — GATE-B "uygula", 2026-07-02). The fix is NOT a second form family:
  // Diagnose maps the failure to the ONE wizard step that repairs it (secret dead/expiring → Credential; token-error
  // → Triage → Tenant/Client/Credential; unchecked → Verify), re-entering the SAME step machinery the connect flow
  // uses (same field state, same validators, the SP_STEPS numbering — "FIX MODE · STEP n OF 6"). Saving an
  // auth-relevant fix PATCHes `/mt/accounts/:id` and ALWAYS lands on Verify next (the backend resets health to
  // "unchecked" — no premature green). The stored secret/PEM is never shown back; a fix always takes a fresh value.
  // `row` is the LIVE row — refreshed by every save/probe so the banner reflects a fix immediately.
  const [row, setRow] = useState<MtAccount | null>(managing ?? null);
  // 2/3/4/5 = the SP_STEPS indices (Tenant+Client · Credential · Resource group · Grant) — the wizard's own numbering.
  type FixStep = 'diagnose' | 2 | 3 | 4 | 5 | 'verify' | 'done';
  const [fixStep, setFixStep] = useState<FixStep>('diagnose');
  const [fixBusy, setFixBusy] = useState(false);
  const [fixErr, setFixErr] = useState<string | null>(null);
  const [fixVerify, setFixVerify] = useState<{ s: 'idle' | 'running' } | { s: 'done'; ok: boolean; detail: string }>({ s: 'idle' });
  const [fixTriage, setFixTriage] = useState<'ids' | 'credential'>('credential');
  const [quickName, setQuickName] = useState(managing?.name ?? ''); // Diagnose "nothing broken" rename — plain save, no verify chain

  // The LIVE verify chain (all three probes are built + live: sign-in, role-usable, optional billed-cost).
  const fixRunVerify = async (id: string, manual = false, afterChange = false) => {
    setFixVerify({ s: 'running' });
    try {
      const probed = await verifyAccount(id, manual, afterChange);
      if (!alive.current) return;
      setRow(probed);
      if (!onVerify) onRowChanged?.();
      setFixVerify({ s: 'done', ok: probed.health === 'healthy', detail: probed.healthDetail });
    } catch (e) {
      // §5.3 (codex impl-1): NEVER render a raw transport/server message here — the SUCCESS path's healthDetail is
      // sanitized by the API, but this catch could carry a proxy/500 body. Fixed safe copy only; `e` stays unused.
      void e;
      if (alive.current) setFixVerify({ s: 'done', ok: false, detail: 'The access check could not finish. Review the saved results and try Re-check.' });
    }
  };

  // Step 4 (Credential) in fix mode: rotate via PATCH, scrub the plaintext, then auto-run Verify (one motion).
  const fixSaveCredential = async () => {
    if (!row) return;
    if (spMethod === 'secret') {
      if (!spSecret || spSecret.length > 500) { setFixErr('Client secret is required (1–500 characters)'); return; }
      if (!spExpiry) { setFixErr('Secret expiry is required — a client secret always expires, and we warn you before it does'); return; }
      if (spExpiry.getTime() <= Date.now()) { setFixErr('Secret expiry must be a FUTURE date — an already-expired secret can’t authenticate'); return; }
    } else {
      const err = certPemError(spCert);
      if (err) { setFixErr(err); return; }
    }
    setFixBusy(true); setFixErr(null);
    try {
      const saved = await api.mt.accounts.update(row.id, spMethod === 'secret'
        ? { clientSecret: spSecret, secretExpiresAt: expiryToIso(spExpiry!) }
        : { clientCertificatePem: spCert.trim() });
      if (!alive.current) return;
      setSpSecret(''); setSpCert(''); setSpExpiry(null); // §5.3: the plaintext's lifetime ends at the vault write
      setRow(saved);
      onRowChanged?.(saved.id);
      setFixStep('verify');
      void fixRunVerify(saved.id, true, true);
    } catch {
      // §5.3: NEVER render a raw server/proxy message on a secret-bearing form — fixed, secret-safe copy only.
      if (alive.current) setFixErr('Could not save the credential — check the value and try again. If it persists, the credential store may be unavailable.');
    } finally {
      if (alive.current) setFixBusy(false);
    }
  };

  // Step 2 (Tenant + Client id) in fix mode — both live on the same App-registration Overview screen, so a triage-picked
  // id correction re-collects BOTH, PATCHes them together, then Verify.
  const fixSaveIds = async () => {
    if (!row) return;
    const t = spTenant.trim(); const c = spClient.trim();
    // Both ids are shown; the operator corrects the suspect one and may leave the other BLANK (= unchanged). PATCH
    // only what was entered, and validate only that (blank ≠ error).
    if (!t && !c) { setFixErr('Enter the corrected tenant id and/or client id'); return; }
    if (t && !GUID.test(t)) { setFixErr('Tenant id must be a GUID'); return; }
    if (c && !GUID.test(c)) { setFixErr('Client (application) id must be a GUID'); return; }
    setFixBusy(true); setFixErr(null);
    try {
      const saved = await api.mt.accounts.update(row.id, { ...(t ? { azureTenantId: t } : {}), ...(c ? { clientId: c } : {}) });
      if (!alive.current) return;
      setRow(saved);
      onRowChanged?.(saved.id);
      setFixStep('verify');
      void fixRunVerify(saved.id, true, true);
    } catch {
      if (alive.current) setFixErr('Could not save the correction — check the value and try again.');
    } finally {
      if (alive.current) setFixBusy(false);
    }
  };

  // Step 5 (Resource group) in fix mode: correct the STORED scope (wrong/missing RG → the role probe checked the
  // wrong place), then auto-verify. `clear` = back to subscription-wide. Scope is not a secret — plain PATCH.
  const fixSaveScope = async (clear: boolean) => {
    if (!row) return;
    const next = clear ? null : spRg.trim();
    if (!clear) {
      const err = rgNameError(spRg.trim());
      if (err) { setFixErr(err); return; }
    }
    setFixBusy(true); setFixErr(null);
    try {
      const saved = await api.mt.accounts.update(row.id, { scopeRg: next });
      if (!alive.current) return;
      setRow(saved);
      onRowChanged?.(saved.id);
      setFixStep('verify');
      void fixRunVerify(saved.id, true, true);
    } catch {
      if (alive.current) setFixErr('Could not save the scope — check the name and try again.');
    } finally {
      if (alive.current) setFixBusy(false);
    }
  };

  // Diagnose "nothing broken" rename — plain save; nothing about auth changed, so NO verify chain is forced.
  const fixQuickRename = async () => {
    if (!row) return;
    const n = quickName.trim();
    if (!n || n.length > 80) { setFixErr('Name is required (1–80 characters)'); return; }
    setFixBusy(true); setFixErr(null);
    try {
      const saved = await api.mt.accounts.update(row.id, { name: n });
      if (!alive.current) return;
      setRow(saved);
      setManageMsg('Saved.');
      onRowChanged?.();
    } catch {
      if (alive.current) setFixErr('Could not rename the account — try again.');
    } finally {
      if (alive.current) setFixBusy(false);
    }
  };

  const doRecheck = async () => {
    if (!managing) return;
    setManageBusy('check'); setManageMsg(null);
    try {
      const r = await api.mt.accountPermissionCheck(managing.id);
      if (!alive.current) return;
      setManageMsg(r.status === 'ok' ? 'Permission check: sufficient — all least-privilege permissions present.' : `Permission check: ${r.status}${r.missing.length ? ` · missing ${r.missing.join(', ')}` : ''}`);
    } catch (e) {
      if (alive.current) setManageMsg(e instanceof Error ? e.message : 'Re-check failed');
    } finally {
      if (alive.current) setManageBusy(null);
    }
  };
  const doOffboard = async () => {
    if (!managing) return;
    setManageBusy('offboard'); setManageMsg(null);
    try {
      await api.mt.accountOffboard(managing.id);
      if (!alive.current) return;
      // The parent renders the offboarded toast via onChanged (kind: 'offboarded') — a single, ACCURATE notification
      // (codex F4: reusing the connect path here showed "Account connected" on an offboard). No local toast → no dup.
      onChanged({ kind: 'offboarded', accountName: managing.name });
    } catch (e) {
      if (alive.current) setManageMsg(e instanceof Error ? e.message : 'Offboard failed');
    } finally {
      if (alive.current) setManageBusy(null);
    }
  };

  // ── SP-account Manage actions (source-aware, design §3): an SP account uses the /mt/accounts routes — a live auth
  // recheck + a remove (which destroys its Vault secret) — NOT the WIF grant/offboard onboarding routes. ──
  const doSpRemove = async () => {
    if (!managing) return;
    setManageBusy('offboard'); setManageMsg(null);
    try {
      await api.mt.accounts.remove(managing.id);
      if (!alive.current) return;
      onChanged({ kind: 'offboarded', accountName: managing.name }); // parent shows the accurate "removed" toast + reloads
    } catch (e) {
      if (alive.current) setManageMsg(e instanceof Error ? e.message : 'Remove failed');
    } finally {
      if (alive.current) setManageBusy(null);
    }
  };

  // ── A vaulted SP account opens the FIX FLOW (design/wizard-v2 04/05 — GATE-B "uygula", 2026-07-02): Diagnose →
  // the wizard's own step → Verify → Fixed. Never a flat edit form — the fix re-enters the SAME step machinery
  // (field state, validators, SP_STEPS numbering) the connect flow uses. ──
  if (managing && isVaultedSp(managing.source)) {
    const acct = row ?? managing;
    const hs = acct.healthStatus ?? (acct.health === 'healthy' ? 'ok' : 'unchecked');
    const credFixLabel = acct.source === 'sp-cert' ? 'paste a NEW certificate (PEM)' : 'paste a NEW secret + its expiry';
    const startCredentialFix = () => { setSpMethod(acct.source === 'sp-cert' ? 'cert' : 'secret'); setFixErr(null); setFixStep(3); };
    const fixRail = (i: number) => (
      <div>
        <Text size="xs" fw={700} c="orange.8" mb={4}>
          FIX MODE · STEP {i + 1} OF {SP_STEPS.length} <Text span size="xs" c="dimmed" fw={400}>— the wizard&apos;s own step · everything else is on file</Text>
        </Text>
        <Stepper active={i} size="xs" iconSize={22} color="green" allowNextStepsSelect={false}>
          {SP_STEPS.map((label, k) => <Stepper.Step key={label} aria-label={`Step ${k + 1}: ${label}`} />)}
        </Stepper>
      </div>
    );
    return (
      <Modal opened={opened} onClose={close} title={`${hs === 'ok' ? 'Manage' : 'Fix account'} · ${acct.name}`} size="lg" scrollAreaComponent={ScrollArea.Autosize}>
        <Stack>
          {fixStep === 'diagnose' ? (
            <>
              {hs === 'ok' ? (
                <>
                  <Text size="xs" fw={700} c="teal.8">ACCOUNT</Text>
                  <Text fw={700} size="lg">Manage {acct.name}</Text>
                </>
              ) : (
                <>
                  <Text size="xs" fw={700} c="orange.8">DIAGNOSIS</Text>
                  <Text fw={700} size="lg">What&apos;s wrong</Text>
                </>
              )}
              <Group gap={6}>
                <StatusBadge color="gray">{credentialLabel(acct.source)}</StatusBadge>
                <StatusBadge color={acct.health === 'healthy' ? 'green' : acct.health === 'degraded' ? 'yellow' : 'red'}>{acct.healthDetail}</StatusBadge>
              </Group>

              {hs === 'ok' ? (
                <>
                  <Alert color="green" variant="light" title="Nothing is broken — the credential signs in.">
                    <Text size="xs">Sign-in verified. Least-privilege is NOT proven here — grant &amp; confirm it in YOUR portal.</Text>
                  </Alert>
                  <Paper withBorder p="sm">
                    <Text size="sm" fw={600} mb={4}>Rename</Text>
                    <Group align="flex-end" gap="xs">
                      <TextInput label="Account name" size="xs" value={quickName} style={{ flex: 1 }}
                        onChange={(e) => { setQuickName(e.currentTarget.value); setFixErr(null); }} />
                      <Button size="xs" variant="light" loading={fixBusy} onClick={() => void fixQuickRename()}>Save</Button>
                    </Group>
                    <Text size="xs" c="dimmed" mt={4}>Plain save — nothing about auth changes, so no re-verify is forced.</Text>
                  </Paper>
                  {/* Post-grant RG scope editor (A3) — auto-populated; saving PATCHes scopeRg + resets role verification. */}
                  <Paper withBorder p="sm">
                    <ManagedResourceGroups
                      accountId={acct.id}
                      currentScopeRg={acct.scopeRg}
                      onSaved={(scopeRg, updated) => { setRow((r) => updated ?? (r ? { ...r, scopeRg } : r)); onRowChanged?.(acct.id); }}
                    />
                  </Paper>
                  <Group gap="xs">
                    <Button size="xs" variant="light" onClick={() => { setFixStep('verify'); void fixRunVerify(acct.id, true); }}>Verify it signs in</Button>
                    <Button size="xs" variant="subtle" onClick={startCredentialFix}>Rotate the credential anyway</Button>
                  </Group>
                </>
              ) : hs === 'role-blocked' ? (
                <>
                  <Alert {...ALERT_A11Y} color="orange" variant="light" title="Signs in, but can't see or manage VMs — no usable role at the scope.">
                    <Text size="xs">{acct.healthDetail}</Text>
                    <Text size="xs" c="dimmed" mt={4}>
                      Scope on file: <b>{acct.scopeRg ? `resource group “${acct.scopeRg}”` : 'whole subscription'}</b>.
                      The credential is fine — this is RBAC, the exact state a green sign-in used to hide. Two causes:
                    </Text>
                  </Alert>
                  <List size="xs" spacing={4}>
                    <List.Item><b>The role was never assigned</b> (or landed at a different scope) → re-do the grant — <b>Wizard Step 6</b>.</List.Item>
                    <List.Item><b>The stored scope names the wrong resource group</b> → fix the scope — <b>Wizard Step 5</b>.</List.Item>
                  </List>
                  <Group gap="xs">
                    <Button onClick={() => { setFixErr(null); setFixStep(5); }}>Re-do the grant (Step 6) →</Button>
                    <Button variant="light" onClick={() => { setSpRg(acct.scopeRg ?? ''); setFixErr(null); setFixStep(4); }}>Fix the scope (Step 5) →</Button>
                  </Group>
                </>
              ) : hs === 'token-error' ? (
                <>
                  <Alert {...ALERT_A11Y} color="orange" variant="light" title="Sign-in fails — Azure rejected the credential.">
                    <Text size="xs">{acct.healthDetail}</Text>
                    <Text size="xs" c="dimmed" mt={4}>Sanitized category — the probe cannot name the exact field. Pick the suspect:</Text>
                  </Alert>
                  <SegmentedControl
                    value={fixTriage} onChange={(v) => setFixTriage(v as typeof fixTriage)} size="xs" aria-label="Pick the suspect"
                    data={[
                      { value: 'ids', label: 'Tenant / Client id (Step 3)' },
                      { value: 'credential', label: 'Credential (Step 4)' },
                    ]}
                  />
                  <Button onClick={() => { setFixErr(null); if (fixTriage === 'ids') { setSpTenant(''); setSpClient(''); setFixStep(2); } else startCredentialFix(); }}>
                    Start the fix →
                  </Button>
                </>
              ) : hs === 'unchecked' ? (
                <>
                  <Alert color="blue" variant="light" title="Stored but unproven — run the sign-in check.">
                    <Text size="xs">The credential is on file but no probe has confirmed it yet.</Text>
                  </Alert>
                  <Button onClick={() => { setFixStep('verify'); void fixRunVerify(acct.id, true); }}>Start the fix → (Verify)</Button>
                </>
              ) : (
                <>
                  <Alert {...ALERT_A11Y} color={hs === 'secret-expired' ? 'red' : 'yellow'} variant="light" title={acct.healthDetail}>
                    <Text size="xs">
                      {hs === 'secret-expired'
                        ? 'Sign-in cannot succeed until the credential is rotated. Everything else on file is present and well-formed.'
                        : 'Rotate before it lapses — sign-in still works today, but it WILL stop.'}
                    </Text>
                  </Alert>
                  <Text size="sm" fw={600}>The fix — 2 steps:</Text>
                  <List size="sm" spacing={4}>
                    <List.Item><b>Wizard Step 4 · Credential</b> — {credFixLabel}</List.Item>
                    <List.Item><b>Verify access</b> — runs automatically after the save</List.Item>
                  </List>
                  <Button onClick={startCredentialFix}>Start the fix →</Button>
                </>
              )}

              <Text size="xs" c="dimmed">
                Verify runs the LIVE sign-in + scoped-inventory (role-usable) + optional billed-cost checks; a
                missing cost grant degrades cost to a disclosed reason. It NEVER proves least-privilege — that stays your portal&apos;s job.
              </Text>
              {fixErr ? <Alert color="red" variant="light">{fixErr}</Alert> : null}
              {manageMsg ? <Alert color="gray" variant="light">{manageMsg}</Alert> : null}

              <TypedNameConfirm
                name={acct.name}
                title="Remove account"
                actionLabel={`Remove ${acct.name}`}
                consequences={[
                  'Deletes the account and destroys its vaulted secret.',
                  removalBoxesLine(boxesOnAccount),
                  'Vendor-side use stops immediately.',
                  'The app registration in your tenant persists until you delete it there.',
                ]}
                busy={manageBusy === 'offboard'}
                onConfirm={() => void doSpRemove()}
              />
              <Group justify="flex-end">
                <Button variant="subtle" onClick={close}>Close</Button>
              </Group>
            </>
          ) : null}

          {fixStep === 2 ? (
            <>
              {fixRail(2)}
              <Text fw={700} size="lg">Tenant + Client id</Text>
              <Text size="xs" c="dimmed">Enter the CORRECT values — the stored ids are suspected wrong. Both are on the app registration&apos;s Overview page.</Text>
              <TextInput label={'Tenant id — “Directory (tenant) ID”'} placeholder="00000000-0000-0000-0000-000000000000" value={spTenant}
                error={fixErr && /tenant/i.test(fixErr) ? fixErr : undefined} size="sm" rightSection={guidMark(spTenant)}
                onChange={guidChange(spTenant, (v) => { setSpTenant(v); setFixErr(null); }, (info) => { if (info) setFixErr(`Tenant id: ${guidPasteHint(info)}`); })} />
              <TextInput label={'Client id — “Application (client) ID”'} placeholder="00000000-0000-0000-0000-000000000000" value={spClient}
                error={fixErr && /client/i.test(fixErr) ? fixErr : undefined} size="sm" rightSection={guidMark(spClient)}
                onChange={guidChange(spClient, (v) => { setSpClient(v); setFixErr(null); }, (info) => { if (info) setFixErr(`Client id: ${guidPasteHint(info)}`); })} />
              <Text size="xs" c="dimmed">Portal → App registrations → your app → Overview.</Text>
              <Group justify="space-between">
                <Button variant="subtle" onClick={() => { setFixErr(null); setFixStep('diagnose'); }}>← Back to Diagnose</Button>
                <Button loading={fixBusy} onClick={() => void fixSaveIds()}>Save &amp; verify →</Button>
              </Group>
            </>
          ) : null}

          {fixStep === 3 ? (
            <>
              {fixRail(3)}
              <Text fw={700} size="lg">Credential</Text>
              <Alert color="blue" variant="light">
                <Text size="xs">Everything else is already on file — only this one thing is needed. The OLD credential is never shown; paste a fresh VALUE.</Text>
              </Alert>
              <SegmentedControl
                value={spMethod} size="xs" aria-label="Credential method"
                onChange={(v) => { const m = v as 'secret' | 'cert'; setSpMethod(m); setFixErr(null); if (m === 'cert') { setSpSecret(''); setSpExpiry(null); } else setSpCert(''); }}
                data={[{ value: 'secret', label: 'Client secret' }, { value: 'cert', label: 'Certificate (PEM)' }]}
              />
              {spMethod === 'secret' ? (
                <Group grow align="flex-start">
                  <PasswordInput label="New client secret" placeholder="the new client-secret VALUE" value={spSecret}
                    error={fixErr?.startsWith('Client secret') ? fixErr : undefined} size="xs"
                    onChange={(e) => { setSpSecret(e.currentTarget.value); setFixErr(null); }} />
                  <ExpiryDateInput
                    label="Secret expiry" value={spExpiry} error={fixErr?.startsWith('Secret expiry') ? fixErr : undefined} size="xs"
                    placeholder="DD/MM/YYYY  (e.g. 01/07/2028)"
                    minDate={new Date(Date.now() + 24 * 60 * 60 * 1000)}
                    onChange={(d) => { setSpExpiry(d); setFixErr(null); }} />
                </Group>
              ) : (
                <Textarea
                  label="New certificate (PEM — certificate + unencrypted private key)"
                  placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----'}
                  value={spCert} error={fixErr} autosize minRows={4} maxRows={8} size="xs"
                  onChange={(e) => { setSpCert(e.currentTarget.value); setFixErr(null); }}
                />
              )}
              {spMethod === 'cert' ? <Text size="xs" c="dimmed">Its expiry is read from the PEM — tracked, warned 30 days before.</Text> : null}
              {fixErr && spMethod === 'secret' && !fixErr.startsWith('Client secret') && !fixErr.startsWith('Secret expiry') ? <Alert color="red" variant="light">{fixErr}</Alert> : null}
              <Group justify="space-between">
                <Button variant="subtle" onClick={() => { setSpSecret(''); setSpCert(''); setSpExpiry(null); setFixErr(null); setFixStep('diagnose'); }}>← Back to Diagnose</Button>
                <Button loading={fixBusy} onClick={() => void fixSaveCredential()}>Save &amp; verify →</Button>
              </Group>
            </>
          ) : null}

          {fixStep === 4 ? (
            <>
              {fixRail(4)}
              <Text fw={700} size="lg">Resource group — the stored scope</Text>
              <Alert color="blue" variant="light">
                <Text size="xs">
                  The role probe checks the scope ON FILE: <b>{acct.scopeRg ? `resource group “${acct.scopeRg}”` : 'whole subscription'}</b>.
                  If the role was granted on a different group, correct the scope here — the grant itself stays in your portal.
                </Text>
              </Alert>
              <TextInput
                label="Resource group name" placeholder="rg-spot-dev" size="sm" value={spRg} error={fixErr}
                description="✓ checks the NAME only — Verify (next) proves the role is usable there."
                inputWrapperOrder={['label', 'input', 'description', 'error']}
                rightSection={spRg.trim() && !rgNameError(spRg.trim()) ? <Text span c="green.7" fw={700} size="sm" aria-label="name looks valid" style={{ pointerEvents: 'none' }}>✓</Text> : null}
                onChange={(e) => { setSpRg(e.currentTarget.value); setFixErr(null); }} />
              <Group justify="space-between">
                <Button variant="subtle" onClick={() => { setFixErr(null); setFixStep('diagnose'); }}>← Back to Diagnose</Button>
                <Group gap="xs">
                  <Button variant="light" loading={fixBusy} onClick={() => void fixSaveScope(true)}>Clear — subscription-wide &amp; verify →</Button>
                  <Button loading={fixBusy} onClick={() => void fixSaveScope(false)}>Save scope &amp; verify →</Button>
                </Group>
              </Group>
            </>
          ) : null}

          {fixStep === 5 ? (
            <>
              {fixRail(5)}
              <Text fw={700} size="lg">Grant the role — this IS the connection</Text>
              <Alert color="blue" variant="light" title={'There is no separate "attach app to resource group" step.'}>
                <Text size="xs">
                  Your registered app lives in Entra ID (tenant-level). For the scope on file
                  (<b>{acct.scopeRg ? `resource group “${acct.scopeRg}”` : 'whole subscription'}</b>), the role assignment
                  is the Azure-side authorization link — assigned = connected (an assignment inherited from a wider
                  scope works too).
                </Text>
              </Alert>
              <Text size="xs" c="dimmed">Run in your portal/CLI (we never grant ourselves access):</Text>
              <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{`az account set --subscription ${acct.subscriptionId ?? '<SUB_ID>'}
az role assignment create \\
  --assignee <CLIENT_ID> \\
  --role "Virtual Machine Contributor" \\
  --scope /subscriptions/${acct.subscriptionId ?? '<SUB_ID>'}${acct.scopeRg ? `/resourceGroups/${acct.scopeRg}` : ''}`}</Code>
              <Text size="xs" c="dimmed">
                <b>&lt;CLIENT_ID&gt;</b> = your app&apos;s Application (client) ID — we never echo it back
                (App registrations → your app → Overview). RBAC can take a few minutes to propagate; Verify auto-retries.
              </Text>
              <OptionalCostGrant subscriptionId={acct.subscriptionId} />
              <Group justify="space-between">
                <Button variant="subtle" onClick={() => { setFixErr(null); setFixStep('diagnose'); }}>← Back to Diagnose</Button>
                <Button onClick={() => { setFixStep('verify'); void fixRunVerify(acct.id, true); }}>I granted it — Verify →</Button>
              </Group>
            </>
          ) : null}

          {fixStep === 'verify' ? (
            <>
              <Text size="xs" fw={700} c="green.8">FIX MODE · VERIFY ACCESS</Text>
              {fixVerify.s === 'running' ? (
                <Alert color="blue" variant="light" title="Probing now — no click needed…">
                  <Text size="xs">Saved — health reset to "not checked". Running the live sign-in check.</Text>
                </Alert>
              ) : null}
              {fixVerify.s === 'done' ? (
                fixVerify.ok ? (
                  // Claim-evidence consistency: the banner may claim ONLY what the check rows prove.
                  // "Role usable" requires the role probe's own marker — a healthy sign-in alone never implies it.
                  <Alert
                    color="green"
                    variant="light"
                    title={(row ?? acct).lastRoleOkAt
                      ? '✓ Access verified — signs in, role usable at the stored scope'
                      : '✓ Sign-in verified — the role check below has not run yet'}
                  >
                    <Text size="xs">{fixVerify.detail}</Text>
                  </Alert>
                ) : (
                  <Alert color="red" variant="light" title="✗ Verification failed">
                    <Text size="xs">{fixVerify.detail}</Text>
                    <Text size="xs" c="dimmed" mt={4}>Sanitized category — the raw error is never shown. The checks below name which one failed and its fix step.</Text>
                  </Alert>
                )
              ) : null}
              <VerifyChecksPanel row={row ?? acct} onRetry={() => void fixRunVerify(acct.id)} retrying={fixVerify.s === 'running'} />
              <Text size="xs" c="dimmed">Least-privilege is NEVER proven here — that stays your portal&apos;s job.</Text>
              <Group justify="space-between">
                {/* Finish is NOT offered while the probe fails (codex) — failure routes back to Diagnose with this result. */}
                <Button variant="subtle" onClick={() => { setFixVerify({ s: 'idle' }); setFixStep('diagnose'); }}>← Back to Diagnose</Button>
                <Group gap="xs">
                  <Button variant="light" loading={fixVerify.s === 'running'} onClick={() => void fixRunVerify(acct.id, true)}>↻ Re-check</Button>
                  {fixVerify.s === 'done' && fixVerify.ok ? <Button onClick={() => setFixStep('done')}>Finish →</Button> : null}
                </Group>
              </Group>
            </>
          ) : null}

          {fixStep === 'done' ? (
            <Stack align="center" gap="xs">
              <ThemeIcon color="green.7" radius="xl" size={64} variant="light" aria-hidden><Text size="xl">✓</Text></ThemeIcon>
              <Text fw={700} size="lg">Fixed</Text>
              <Text size="xs" c="dimmed" ta="center">
                {acct.name} signs in and its role is usable at the stored scope (cost access stays optional —
                without the grant, cost shows a disclosed reason). The accounts list row is already updated.
              </Text>
              <Group gap={6}>
                <StatusBadge color="gray">{credentialLabel(acct.source)}</StatusBadge>
                <StatusBadge color="green">{acct.healthDetail}</StatusBadge>
              </Group>
              <Button onClick={() => onChanged({ kind: 'fixed', accountName: acct.name })}>Done</Button>
            </Stack>
          ) : null}
        </Stack>
      </Modal>
    );
  }

  if (managing) {
    return (
      <Modal opened={opened} onClose={close} title={title} size="lg" scrollAreaComponent={ScrollArea.Autosize}>
        <Stack>
          <Alert {...ALERT_A11Y} color={managing.health === 'healthy' ? 'blue' : 'orange'} variant="light" title={`${managing.name} · ${managing.cloud}`}>
            The connection: <b>the granted least-privilege role at its scope</b> · {managing.identity}. {managing.health !== 'healthy' ? <b>{managing.healthDetail}</b> : 'Healthy — secret-less, revocable.'}
          </Alert>

          <Paper withBorder p="sm">
            <Text size="sm" fw={600} mb={4}>Re-check permissions</Text>
            <Text size="xs" c="dimmed" mb="xs">Dry, read-only probe — confirms the least-privilege grant is still present (a customer can revoke any time).</Text>
            <Button size="xs" variant="light" loading={manageBusy === 'check'} onClick={() => void doRecheck()}>Run permission check</Button>
          </Paper>

          {manageMsg ? <Alert color="gray" variant="light">{manageMsg}</Alert> : null}

          <TypedNameConfirm
            name={managing.name}
            title="Offboard"
            actionLabel={`Offboard ${managing.name}`}
            consequences={[
              'Vendor-side use stops immediately.',
              'The cloud role/SP persists until you apply the reverse IaC / delete the role.',
              'Your data is never held.',
            ]}
            busy={manageBusy === 'offboard'}
            onConfirm={() => void doOffboard()}
          />

          <Group justify="flex-end">
            <Button variant="subtle" onClick={close}>Close</Button>
          </Group>
        </Stack>
      </Modal>
    );
  }

  // The CLI grant step is "ready" once its inputs resolve — subscription + client id are valid GUIDs and the RG is
  // filled. The IAM Timeline reflects this: an unmet step shows a neutral number, a met one flips to a green ✓ (so the
  // bullets read as progress, not as empty "waiting for data" radios).
  // The grant command is copy-ready once the subscription + client id are valid. The resource group is OPTIONAL — blank
  // grants at SUBSCRIPTION scope (covers every RG; the managedBy tag is the real isolation gate), which also avoids the
  // "ResourceGroupNotFound" friction when the operator doesn't know/mistypes the RG.
  const cliParamsReady = GUID.test(spSub.trim()) && GUID.test(spClient.trim());

  // One-field-per-step model for the SP branch (design/wizard-v2; SP_STEPS is module-level — the FIX mode's rail
  // uses the same titles/numbering). A per-step "can I advance?" gate reusing the same rules validateSp() enforces
  // (so Next is disabled until THIS step's field is valid).
  const spStepValid = (i: number): boolean => {
    switch (i) {
      case 0: { const n = spName.trim(); return n.length >= 1 && n.length <= 80; }
      case 1: return GUID.test(spSub.trim());
      case 2: return GUID.test(spTenant.trim()) && GUID.test(spClient.trim()); // Tenant + Client on one screen
      case 3: return spMethod === 'secret'
        ? Boolean(spSecret && spSecret.length <= 500 && spExpiry && spExpiry.getTime() > Date.now())
        : !certPemError(spCert);
      case 4: return spScopeChoice === 'subscription' || !rgNameError(spRg.trim()); // Resource group (Step 5)
      default: return true; // step 5 (Grant & register) — register is the action
    }
  };
  const spBack = () => { if (spStep === 0) leaveSp(); else setSpStep((s) => s - 1); };
  const spNext = () => { if (!spStepValid(spStep)) { setSpErrors(validateSp()); return; } setSpStep((s) => Math.min(s + 1, SP_STEPS.length - 1)); };
  // Expert paste: parse the blob, fill what it found, then jump to the FIRST step still missing/invalid (so the user
  // completes it) — or the Grant step if everything parsed. Computed from merged values (setState is async here).
  const applyPaste = () => {
    const p = parsePastedCredentials(spPaste);
    // §4.8 (codex R1-2): parsed ids go through the SAME GUID normalization as the visible inputs —
    // an env blob may carry bare 32-hex values that would otherwise fail GUID.test unformatted.
    const name = p.name ?? spName;
    const sub = p.sub ? formatGuidInput(p.sub) : spSub;
    const tenant = p.tenant ? formatGuidInput(p.tenant) : spTenant;
    const client = p.client ? formatGuidInput(p.client) : spClient;
    if (p.name) setSpName(p.name);
    if (p.sub) setSpSub(sub);
    if (p.tenant) setSpTenant(tenant);
    if (p.client) setSpClient(client);
    let secret = spSecret; let method = spMethod;
    if (p.secret) { setSpMethod('secret'); setSpSecret(p.secret); secret = p.secret; method = 'secret'; }
    let rg = spScopeChoice !== 'subscription' ? spRg : '';
    let choice = spScopeChoice;
    if (p.rg) { setSpScopeChoice('existing'); setSpRg(p.rg); rg = p.rg; choice = 'existing'; }
    setSpErrors({}); setSpPasteOpen(false); setSpPaste('');
    const validAt = (i: number): boolean => {
      switch (i) {
        case 0: { const n = name.trim(); return n.length >= 1 && n.length <= 80; }
        case 1: return GUID.test(sub.trim());
        case 2: return GUID.test(tenant.trim()) && GUID.test(client.trim()); // Tenant + Client on one screen
        case 3: return method === 'secret' ? Boolean(secret && secret.length <= 500 && spExpiry && spExpiry.getTime() > Date.now()) : !certPemError(spCert);
        case 4: return choice === 'subscription' || !rgNameError(rg.trim()); // Resource group (Step 5)
        default: return true;
      }
    };
    let target = SP_STEPS.length - 1;
    for (let i = 0; i < SP_STEPS.length - 1; i++) if (!validAt(i)) { target = i; break; }
    setSpStep(target);
  };

  return (
    <Modal opened={opened} onClose={close} title={title} size="lg" scrollAreaComponent={ScrollArea.Autosize}>
      {credModel === 'choose' ? (
        /* ── Step 0: choose the CREDENTIAL MODEL (design §2). The cli host-az-login model was removed; the two
           remaining families are WIF (secret-less, recommended) and Service Principal (secret/cert we vault). ── */
        <Stack>
          <Text size="sm" c="dimmed">
            How should we authenticate to your Azure subscription? Pick the model that fits your security posture —
            you can connect more than one account, each with its own model.
          </Text>
          {/* 3 cards only from `md`: three side-by-side at `sm` squeezes each below a readable width (§4.2). */}
          <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="sm">
            {/* ── EXPRESS (design/OAUTH-EXPRESS-CONNECT-DESIGN.md, owner-approved 2026-07-27). Deliberately NOT
                   labelled "recommended": the design forbids that while the flow cannot yet verify a grant live,
                   because a recommendation the product cannot back up is a promise, not a hint. ── */}
            <Card
              withBorder padding="md" style={{ cursor: 'pointer' }} role="button" tabIndex={0}
              aria-label="Connect with Microsoft sign-in — approve permissions, no secret to paste"
              onClick={() => setCredModel('express')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCredModel('express'); } }}
            >
              <Group justify="space-between" mb={4}>
                <Text fw={600}>Connect Azure</Text>
                <Badge color="grape" variant="light" size="sm">Fewest steps</Badge>
              </Group>
              <Text size="xs" c="dimmed">
                Review and approve Azure permissions with Microsoft sign-in — <b>no application secret to share</b>.
                If the person approving cannot assign roles, another Azure administrator can finish the connection.
              </Text>
              <Text size="xs" c="dimmed" mt={6}>
                Microsoft handles account selection. We will ask for an Azure directory only if it cannot be determined automatically.
              </Text>
            </Card>
            {/*
              THE GRADUATED ONBOARDING ENTRY — selectable only in the PROTOTYPE (mock) build, exactly as the nav hides
              GATE-A-deferred screens in a real build (`visibleNav(role, __MOCK__)`, SaasSidebar.tsx:240).

              It was badged "Recommended" and cannot finish (finding `wif-route-recommended-but-cannot-register`,
              2026-09-25). Production binds ACCOUNT_REGISTRATION to DeferredAccountRegistration, whose `register()`
              throws "not wired (deferred follow-up: the additive AccountDoc v2 migration)" — and that single call
              (mt-onboarding.service.ts:197) is the completion path for EVERY provider, so AWS and GCP could not
              finish either. A customer with perfect Azure permissions who followed OUR OWN recommendation failed
              deterministically, before they even owned an account.

              In a real build the card stays VISIBLE and says why, rather than disappearing: someone who was told to
              use WIF needs to learn what happened to it. Its handlers and button semantics are gone — a control that
              cannot act must not read as one (§4.0: never a dead erroring button).
            */}
            {__MOCK__ ? (
              <Card
                withBorder padding="md" style={{ cursor: 'pointer' }} role="button" tabIndex={0}
                aria-label="Connect with Workload Identity Federation — secret-less (prototype build)"
                onClick={() => setCredModel('wif')}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCredModel('wif'); } }}
              >
                <Group justify="space-between" mb={4}>
                  <Text fw={600}>Workload Identity Federation</Text>
                  <Badge color="gray" variant="light" size="sm">Prototype only — simulated</Badge>
                </Group>
                <Text size="xs" c="dimmed">
                  Secret-less federation, and the shared entry for AWS and GCP. <b>Simulated in this prototype build:</b>{' '}
                  the account it creates cannot be registered on a real build yet.
                </Text>
              </Card>
            ) : (
              <Card withBorder padding="md" aria-label="Workload Identity Federation — not available yet">
                <Group justify="space-between" mb={4}>
                  <Text fw={600} c="dimmed">Workload Identity Federation</Text>
                  <Badge color="gray" variant="light" size="sm">Unavailable — use Service Principal</Badge>
                </Group>
                <Text size="xs" c="dimmed">
                  Federation for automated VM management is <b>not available yet</b> through this wizard. Use{' '}
                  <b>Service Principal</b> for Azure automation. For AWS or Google Cloud inventory, close this wizard
                  and use the connection panel on Cloud accounts.
                </Text>
              </Card>
            )}
            <Card
              withBorder padding="md" style={{ cursor: 'pointer' }} role="button" tabIndex={0}
              aria-label="Connect with a Service Principal — client secret or certificate"
              onClick={() => setCredModel('sp')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCredModel('sp'); } }}
            >
              <Group justify="space-between" mb={4}>
                <Text fw={600}>Service Principal</Text>
                <Badge color="blue" variant="light" size="sm">Fastest</Badge>
              </Group>
              <Text size="xs" c="dimmed">
                You already have an app registration — paste its <b>client secret</b> or <b>certificate</b>. We store it
                <b> encrypted in our vault</b>, scoped to your org and to you.
              </Text>
            </Card>
          </SimpleGrid>
          <Group justify="flex-end">
            <Button variant="subtle" onClick={close}>Cancel</Button>
          </Group>
        </Stack>
      ) : credModel === 'express' ? (
        /* Existing accounts return their Manage view above. This branch collects non-secret identifiers for a
           new account; its row is created server-side only once the grant lands. */
        expressStarted ? (
          <ExpressConnectFlow
            reusedDirectory={expressDir}
            target={initialInteractiveConnection ? { interactiveConnection: initialInteractiveConnection.connection } : { name: expressName.trim(), ...(expressDirectory ? { tenantId: expressDirectory } : {}) }}
            onBack={initialInteractiveConnection ? close : () => setExpressStarted(false)}
            onDone={() => { setExpressStarted(false); setCredModel('choose'); onChanged({ kind: 'connected', accountName: expressName.trim() }); onClose(); }}
          />
        ) : (
          <Stack>
            <Text size="sm" c="dimmed">
              Give this account a name, then continue to Microsoft. After authorization, choose from the Azure subscriptions your account can access.
            </Text>
            <TextInput
              label="Name for this account" aria-label="Name for this account"
              placeholder="e.g. Production" value={expressName} data-autofocus
              onChange={(e) => setExpressName(e.currentTarget.value)}
            />
            {expressDirs.length > 0 && (
              <Select comboboxProps={{ withinPortal: false }} // in a dialog: keep the list inside its accessible tree
                label="Directory"
                aria-label="Directory"
                // Qualified: an entry whose approval we could not verify still needs approving, so the blanket
                // promise was the same false claim one level up from the banner.
                description="Choose a previously connected directory or enter a new one below. Azure may ask you to authorize access again."
                value={expressDir ?? ''}
                onChange={(v: string | null) => setExpressDir(v || null)}
                data={[
                  { value: '', label: 'A directory we have not connected yet' },
                  /* An OBSERVED approval is not a verified one. Labelling both "approved" is the U01 defect at
                     the point of choosing, before the flow even starts. */
                  ...expressDirs.map((d) => ({
                    value: d.tenantId,
                    label: d.verified
                      ? `${d.tenantId} — approved ${new Date(d.grantedAt).toLocaleDateString()}`
                      : `${d.tenantId} — approval seen ${new Date(d.grantedAt).toLocaleDateString()}, not verified`,
                  })),
                ]}
              />
            )}
            <AzureDirectoryFields directory={expressNewDirectory} onDirectoryChange={setExpressNewDirectory} knownDirectory={!!expressDir} />
            <Group justify="space-between">
              <Button variant="subtle" onClick={() => setCredModel('choose')}>← Back</Button>
              <Button
                disabled={!canStartExpress}
                onClick={() => setExpressStarted(true)}
              >
                Continue to Microsoft
              </Button>
            </Group>
          </Stack>
        )
      ) : credModel === 'sp' ? (
        /* ── Service Principal branch (NEW, design §2.1): collect + register (secret OR cert → Vault), then an honest
           "credential registered — access not yet verified" result with a live permission-check. ── */
        <Stack>
          {!spResult ? (
            <>
              <Group justify="space-between" align="center">
                <Text size="sm" fw={600}>Service Principal — Azure</Text>
                <Text size="xs" c="dimmed" fw={600}>Step {spStep + 1} of {SP_STEPS.length} · {SP_STEPS[spStep]}</Text>
              </Group>
              {/* Progress rail — one field per step; click a completed dot to go back (design/wizard-v2). */}
              <Stepper active={spStep} onStepClick={(i) => { if (i < spStep) setSpStep(i); }} size="xs" iconSize={22} color="green" allowNextStepsSelect={false}>
                {SP_STEPS.map((label, i) => <Stepper.Step key={label} aria-label={`Step ${i + 1}: ${label}`} />)}
              </Stepper>

              {spStep === 0 && (
                <>
                  <Text size="xs" c="dimmed">
                    Register an existing app registration (service principal) scoped to your subscription. We store the
                    secret/certificate encrypted in our vault, scoped to your org and to you as the person who added it.
                  </Text>

                  {/* Expert fast path (GATE-B): paste the whole thing at once instead of stepping through fields. */}
                  <div>
                    <Button variant="subtle" size="xs" px={0} onClick={() => setSpPasteOpen((v) => !v)} aria-expanded={spPasteOpen}>
                      {spPasteOpen ? '▾' : '▸'} ⚡ Advanced — paste everything at once (skip the steps)
                    </Button>
                    <Collapse in={spPasteOpen}>
                      <Textarea
                        size="xs" autosize minRows={3} maxRows={8} value={spPaste} label="Paste az output or KEY=VALUE lines"
                        description="Accepts the az CLI JSON output, AZURE_* env vars, or subscriptionId/clientId/tenantId/clientSecret/resourceGroup lines."
                        placeholder={'{ "appId": "…", "password": "…", "tenant": "…" }\nsubscriptionId=…\nresourceGroup=…'}
                        onChange={(e) => setSpPaste(e.currentTarget.value)} />
                      <Group justify="flex-end" mt={6}>
                        <Button size="xs" variant="light" disabled={!spPaste.trim()} onClick={applyPaste}>Parse &amp; fill →</Button>
                      </Group>
                    </Collapse>
                  </div>

              {/* Account name is a label the USER picks for this connection — NOT an Azure value. It was paired with
                  Subscription id, so it read as "another id to look up in Azure". Give it its own row + an explicit
                  "you choose this" description, then group the real Azure-sourced fields under their own caption. */}
              <TextInput
                label="Account name" placeholder="e.g. Contoso production" value={spName} error={spErrors.name} size="xs"
                description="A label YOU choose to identify this connection here — you don't look this up in Azure."
                onChange={(e) => { setSpName(e.currentTarget.value); if (spErrors.name) setSpErrors((s) => ({ ...s, name: '' })); }} />

                </>
              )}

              {spStep === 1 && (
                <>
                  <Text size="xs" c="dimmed">The Azure subscription that holds your VMs. Portal → Subscriptions → open yours → copy the ID.</Text>
                  <TextInput label="Subscription id (GUID)" placeholder="00000000-0000-0000-0000-000000000000" value={spSub} error={spErrors.sub} size="xs" data-autofocus
                    description={<Anchor href="https://portal.azure.com/#view/Microsoft_Azure_Billing/SubscriptionsBlade" target="_blank" rel="noopener noreferrer">Where do I find this? → Subscriptions</Anchor>}
                    inputWrapperOrder={['label', 'input', 'description', 'error']}
                    rightSection={guidMark(spSub)}
                    onChange={guidChange(spSub, (v) => { setSpSub(v); if (spErrors.sub) setSpErrors((s) => ({ ...s, sub: '' })); }, (info) => { if (info) setSpErrors((s) => ({ ...s, sub: guidPasteHint(info) })); })} />
                </>
              )}

              {spStep === 2 && (
                <>
                  <Text size="xs" c="dimmed">
                    Both of these are on your app registration's <b>Overview</b> page — copy them together in one visit.
                  </Text>
                  <TextInput label="Tenant id — “Directory (tenant) ID”" placeholder="00000000-0000-0000-0000-000000000000" value={spTenant} error={spErrors.tenant} size="xs" data-autofocus
                    rightSection={guidMark(spTenant)}
                    onChange={guidChange(spTenant, (v) => { setSpTenant(v); if (spErrors.tenant) setSpErrors((s) => ({ ...s, tenant: '' })); }, (info) => { if (info) setSpErrors((s) => ({ ...s, tenant: guidPasteHint(info) })); })} />
                  <TextInput label="Client id — “Application (client) ID”" placeholder="00000000-0000-0000-0000-000000000000" value={spClient} error={spErrors.client} size="xs"
                    description={<Anchor href="https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noopener noreferrer">Where do I find these? → App registrations → your app → Overview</Anchor>}
                    inputWrapperOrder={['label', 'input', 'description', 'error']}
                    rightSection={guidMark(spClient)}
                    onChange={guidChange(spClient, (v) => { setSpClient(v); if (spErrors.client) setSpErrors((s) => ({ ...s, client: '' })); }, (info) => { if (info) setSpErrors((s) => ({ ...s, client: guidPasteHint(info) })); })} />

                  {/* "How to CREATE the app registration" lives HERE — on the step that asks for the app's ids — not lumped
                      on the Account-name screen (the placement fix). It CREATES the SP (client/tenant/secret); the RBAC
                      role is a separate concern granted on the Grant step, so this command carries no --role/--scope. */}
                  <div>
                    <Button variant="subtle" size="xs" px={0} onClick={() => setSpHelp((v) => !v)} aria-expanded={spHelp}>
                      {spHelp ? '▾' : '▸'} Don&apos;t have an app registration yet? Create one
                    </Button>
                    <Collapse in={spHelp}>
                      <Paper withBorder p="sm" mt={4} bg="var(--mantine-color-blue-0)">
                        <Text size="xs" c="dimmed">
                          Portal:{' '}
                          <Anchor href="https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noopener noreferrer">App registrations</Anchor>{' '}
                          → <b>New registration</b> → name it (e.g. <i>{NEW_NAMES.guideApp}</i>), <b>Single tenant</b>, no redirect URI → <b>Register</b>. Its <b>Overview</b> page then shows the two ids above.
                        </Text>
                        <Text size="xs" fw={600} mt="sm" mb={4}>…or one `az` command (creates the app + a secret):</Text>
                        <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{`az ad sp create-for-rbac --name ${NEW_NAMES.guideApp} --years 1
# output: appId=Client id · password=Client secret · tenant=Tenant id`}</Code>
                        <Text size="xs" c="dimmed" mt={4}>
                          Run it on <b>your own machine</b> (the secret stays with you); paste <b>appId</b>/<b>tenant</b> here and the
                          <b> password</b> on the Credential step. The RBAC <b>role</b> is granted separately on the Grant step.
                        </Text>
                      </Paper>
                    </Collapse>
                  </div>
                </>
              )}

              {spStep === 3 && (
                <>
              <div>
                <Text size="sm" fw={600} mb={4}>Credential method</Text>
                <SegmentedControl
                  value={spMethod}
                  // §5.3 (codex round-2): switching method SCRUBS the now-hidden credential from state — don't keep
                  // a typed secret in the heap after the operator moved to the cert tab (or vice versa).
                  onChange={(v) => { const m = v as 'secret' | 'cert'; setSpMethod(m); setSpErrors({}); if (m === 'cert') { setSpSecret(''); setSpExpiry(null); } else { setSpCert(''); } }}
                  data={[{ value: 'secret', label: 'Secret' }, { value: 'cert', label: 'Certificate' }]}
                  aria-label="Credential method" size="xs"
                />
              </div>
              {spMethod === 'secret' ? (
                <Group grow align="flex-start">
                  <PasswordInput label="Client secret" placeholder="the app registration's client-secret VALUE" value={spSecret} error={spErrors.secret} size="xs"
                    onChange={(e) => { setSpSecret(e.currentTarget.value); if (spErrors.secret) setSpErrors((s) => ({ ...s, secret: '' })); }} />
                  <ExpiryDateInput
                    label="Secret expiry" value={spExpiry} error={spErrors.expiry} size="xs"
                    placeholder="DD/MM/YYYY  (e.g. 01/07/2028)"
                    description="Type the date — the slashes are inserted for you — or pick from the calendar, or paste the Azure secret's expiry."
                    // Description BELOW the input so this field's input aligns with the Client secret input on the same
                    // row (a description above pushes the date input down → the two paired inputs misalign).
                    inputWrapperOrder={['label', 'input', 'description', 'error']}
                    minDate={new Date(Date.now() + 24 * 60 * 60 * 1000)}
                    onChange={(d) => { setSpExpiry(d); if (spErrors.expiry) setSpErrors((s) => ({ ...s, expiry: '' })); }} />
                </Group>
              ) : (
                <Textarea
                  label="Certificate (PEM — certificate + unencrypted private key)"
                  placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----'}
                  value={spCert} error={spErrors.cert} autosize minRows={4} maxRows={8} size="xs"
                  onChange={(e) => { setSpCert(e.currentTarget.value); if (spErrors.cert) setSpErrors((s) => ({ ...s, cert: '' })); }}
                />
              )}
              <Alert color="blue" variant="light" title="We vault your credential" icon={<ThemeIcon color="blue.6" radius="xl" size="sm" aria-hidden>🔒</ThemeIcon>}>
                The {spMethod === 'secret' ? 'secret' : 'certificate'} is stored <b>encrypted in our vault</b>, scoped to
                your org and to you. We never log it. Prefer <b>Workload Identity Federation</b> if you'd rather we hold
                no per-account secret at all.
              </Alert>
                </>
              )}

              {spStep === 4 && (
                <>
                  <Text size="xs" c="dimmed">
                    Where do your managed VMs live? <b>The role you grant in the next step is scoped here.</b>
                  </Text>
                  <div role="radiogroup" aria-label="Resource-group scope">
                    <Paper withBorder p="sm" mb="xs" role="radio" aria-checked={spScopeChoice === 'existing'} tabIndex={0}
                      style={{ cursor: 'pointer', borderColor: spScopeChoice === 'existing' ? 'var(--mantine-color-green-6)' : undefined }}
                      onClick={() => setSpScopeChoice('existing')}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSpScopeChoice('existing'); } }}>
                      <Text size="sm" fw={600}>{spScopeChoice === 'existing' ? '◉' : '○'} Use an existing resource group</Text>
                      {spScopeChoice === 'existing' ? (
                        <>
                          <TextInput
                            size="xs" mt={6} label="Resource group name" placeholder="rg-spot-dev" value={spRg} error={spErrors.rg} data-autofocus
                            description="✓ checks the NAME only — existence is proven at Verify (the app has no Azure access before the grant)."
                            inputWrapperOrder={['label', 'input', 'description', 'error']}
                            rightSection={spRg.trim() && !rgNameError(spRg.trim()) ? <Text span c="green.7" fw={700} size="sm" aria-label="name looks valid" style={{ pointerEvents: 'none' }}>✓</Text> : null}
                            onChange={(e) => { setSpRg(e.currentTarget.value); if (spErrors.rg) setSpErrors((s) => ({ ...s, rg: '' })); }} />
                          <Anchor size="xs" href="https://portal.azure.com/#view/HubsExtension/BrowseResourceGroups" target="_blank" rel="noopener noreferrer">Browse your resource groups →</Anchor>
                        </>
                      ) : null}
                    </Paper>
                    <Paper withBorder p="sm" mb="xs" role="radio" aria-checked={spScopeChoice === 'new'} tabIndex={0}
                      style={{ cursor: 'pointer', borderColor: spScopeChoice === 'new' ? 'var(--mantine-color-green-6)' : undefined }}
                      onClick={() => setSpScopeChoice('new')}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSpScopeChoice('new'); } }}>
                      <Text size="sm" fw={600}>{spScopeChoice === 'new' ? '◉' : '○'} Create a new one — recommended</Text>
                      <Text size="xs" c="dimmed">Hard isolation: an <b>empty</b> group means the role you grant reaches nothing you already run.</Text>
                      {spScopeChoice === 'new' ? (
                        <>
                          <Group grow align="flex-start" mt={6}>
                            <TextInput size="xs" label="New group name" placeholder="rg-spot" value={spRg} error={spErrors.rg}
                              onChange={(e) => { setSpRg(e.currentTarget.value); if (spErrors.rg) setSpErrors((s) => ({ ...s, rg: '' })); }} />
                            <TextInput size="xs" label="Region" placeholder="westeurope" value={spRgRegion}
                              onChange={(e) => setSpRgRegion(e.currentTarget.value)} />
                          </Group>
                          <Code block mt={6} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{`az group create -n ${spRg.trim() || '<NAME>'} -l ${spRgRegion.trim() || '<REGION>'}`}</Code>
                          <Text size="xs" c="dimmed" mt={4}>
                            <Anchor href="https://portal.azure.com/#create/Microsoft.ResourceGroup" target="_blank" rel="noopener noreferrer">Create in the portal instead →</Anchor>{' '}
                            Needs create rights on the subscription — else ask your admin, or pick an existing group.
                          </Text>
                        </>
                      ) : null}
                    </Paper>
                    <Paper withBorder p="sm" role="radio" aria-checked={spScopeChoice === 'subscription'} tabIndex={0}
                      style={{ cursor: 'pointer', borderColor: spScopeChoice === 'subscription' ? 'var(--mantine-color-green-6)' : undefined }}
                      onClick={() => setSpScopeChoice('subscription')}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSpScopeChoice('subscription'); } }}>
                      <Text size="sm" fw={600}>{spScopeChoice === 'subscription' ? '◉' : '○'} No group — grant subscription-wide</Text>
                      <Text size="xs" c="dimmed">
                        One grant covers every RG. We still only ever touch VMs tagged <b>{spManagedTag}</b> (an
                        app-side filter). <Text span c="orange.8" fw={600}>Widest Azure-level scope of the three — prefer a dedicated group.</Text>
                      </Text>
                    </Paper>
                  </div>
                </>
              )}

              {spStep === 5 && (
              <Alert {...ALERT_A11Y} color="orange" variant="light" title="Grant the service principal a role (the IAM step)">
                <Text size="xs">
                  The credential authenticates on its own, but it can't see or manage your VMs until you assign it a
                  role — scoped to the <b>resource group you chose in Step 5</b> (or your whole subscription, if that
                  was your choice) — <b>not</b> Owner/Contributor. <b>Virtual Machine Contributor</b> is the easy
                  built-in role; for the tightest access use the custom role under <i>Advanced</i> below. You do this
                  in your portal; we never grant ourselves access.
                </Text>
                {/* The app↔RG mental model (wizard-v2 Round-3 badge ③): the single most-asked question after granting. */}
                <Alert color="blue" variant="light" mt="xs" title={'There is no separate "attach app to resource group" step.'}>
                  <Text size="xs">
                    Your registered app lives in Entra ID (tenant-level) — in no subscription, no resource group. For the
                    scope you chose, <b>this role assignment is the Azure-side authorization link</b> (an assignment
                    inherited from subscription or management-group scope works too). This step grants the FIRST role
                    (VM Contributor); after registering you'll complete the remaining roles ONE PER STEP — Cost
                    Management Reader (default), Network Contributor and Monitoring Reader — each with its own command
                    and an honest verify/record. The app never appears inside the group's resource list.
                  </Text>
                </Alert>
                {/* Isolation gate (codex High round-2): be ACCURATE — Azure DOES grant RG-wide VM permissions; managedBy
                    is an APP-side filter, not an Azure boundary. Don't imply Azure limits it; state the real posture. */}
                <Text size="xs" mt={6} c="dimmed">
                  🔒 Note the scope: at the Azure level this role grants VM permissions across the <b>whole resource group</b>.
                  We then only ever act on VMs tagged <b>{spManagedTag}</b> (plus your optional name prefix) — an
                  app-side filter, not an Azure limit. For hard isolation, put your managed boxes in their <b>own resource group</b>.
                </Text>

                {/* One method at a time — pick the path, then follow just its steps (avoids showing the az command AND
                    the full Portal click-through simultaneously, which read as one dense wall). */}
                <Text size="xs" fw={600} mt="sm" mb={4}>Pick how you'll grant the role:</Text>
                <SegmentedControl
                  fullWidth size="xs" value={iamMethod}
                  onChange={(v) => setIamMethod(v as 'cli' | 'portal')}
                  data={[
                    { value: 'cli', label: '⚡ One command' },
                    { value: 'portal', label: '🖱️ Azure Portal (clicks)' },
                  ]}
                />

                {iamMethod === 'cli' ? (
                  <Timeline active={cliParamsReady ? 0 : -1} color="green" bulletSize={22} lineWidth={2} mt={10}>
                    <Timeline.Item
                      bullet={<Text span size="xs" fw={700} c={cliParamsReady ? 'white' : 'dimmed'}>{cliParamsReady ? '✓' : '1'}</Text>}
                      title={
                        <Group gap={6}>
                          <Text size="xs" fw={600}>Your parameters</Text>
                          {cliParamsReady
                            ? <Badge size="xs" color="green" variant="light">ready</Badge>
                            : <Badge size="xs" color="gray" variant="light">fill in the ids above</Badge>}
                        </Group>
                      }>
                      <Text size="xs" c="dimmed" mb={4}>
                        Assembled from your steps — <b>Subscription · Step 2</b> {guidMark(spSub)} · <b>Client id · Step 3</b> {guidMark(spClient)} ·{' '}
                        <b>Scope · Step 5</b>{' '}
                        {spScopeChoice === 'subscription'
                          ? <Text span size="xs" fw={600}>whole subscription</Text>
                          : <Text span size="xs" fw={600}>{spRg.trim() || '—'}</Text>}{' '}
                        <Anchor component="button" type="button" size="xs" onClick={() => setSpStep(4)}>change →</Anchor>
                      </Text>
                    </Timeline.Item>
                    <Timeline.Item
                      bullet={<Text span size="xs" fw={700} c="dimmed">2</Text>}
                      title={<Text size="xs" fw={600}>Copy &amp; run the command</Text>}>
                      <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{`az account set --subscription ${spSub.trim() || '<SUB_ID>'}
az role assignment create \\
  --assignee ${spClient.trim() || '<CLIENT_ID>'} \\
  --role "Virtual Machine Contributor" \\
  --scope /subscriptions/${spSub.trim() || '<SUB_ID>'}${spScopeChoice !== 'subscription' && spRg.trim() ? `/resourceGroups/${spRg.trim()}` : ''}`}</Code>
                      <Text size="xs" c="dimmed" mt={4}>
                        Logged into more than one Azure account? The first line pins the <b>right subscription</b> (see them
                        with <Code>az account list -o table</Code>). <b>--assignee</b> takes your app (client) id — az
                        resolves it to the service principal (do NOT add <Code>--assignee-principal-type</Code>; that flag
                        requires the SP <i>object</i> id, not the client id).
                      </Text>
                      <Text size="xs" c="dimmed" mt={4}>
                        <b>Several resource groups or subscriptions?</b> The role assignment is <b>per scope</b> — run the
                        command <b>once per scope</b>. We list &amp; manage at the scope you chose in <b>Step 5</b> (stored
                        with the account — change it there, or later in Manage). For another subscription, re-run with
                        <Code>az account set --subscription &lt;other&gt;</Code> + its scope (the same app works across every
                        subscription in its tenant).
                      </Text>
                      <Text size="xs" c="dimmed" mt={4}>
                        Run it on your machine, or straight in the browser —{' '}
                        <Anchor href="https://shell.azure.com" target="_blank" rel="noopener noreferrer">open Azure Cloud Shell →</Anchor>. RBAC can take a few minutes to propagate.
                      </Text>
                      <OptionalCostGrant subscriptionId={spSub.trim() || undefined} assignee={spClient.trim() || undefined} />
                    </Timeline.Item>
                  </Timeline>
                ) : (
                  <Timeline active={-1} bulletSize={22} lineWidth={2} mt={10}>
                    <Timeline.Item bullet={<Text span size="xs" fw={700} c="dimmed">1</Text>} title={<Text size="xs" fw={600}>Open Access control (IAM)</Text>}>
                      <Text size="xs" c="dimmed">
                        {spScopeChoice === 'subscription'
                          ? <>Open your <b>subscription</b> → left menu → <b>Access control (IAM)</b>. <Anchor href="https://portal.azure.com/#view/Microsoft_Azure_Billing/SubscriptionsBlade" target="_blank" rel="noopener noreferrer">Subscriptions →</Anchor></>
                          : <>Open <b>your group “{spRg.trim() || '…'}”</b> (from Step 5) → left menu → <b>Access control (IAM)</b>. <Anchor href="https://portal.azure.com/#view/HubsExtension/BrowseResourceGroups" target="_blank" rel="noopener noreferrer">Resource groups →</Anchor></>}
                      </Text>
                    </Timeline.Item>
                    <Timeline.Item bullet={<Text span size="xs" fw={700} c="dimmed">2</Text>} title={<Text size="xs" fw={600}>+ Add → Add role assignment</Text>}>
                      <Text size="xs" c="dimmed">Use <b>Add role assignment</b> — NOT the <i>Roles</i> tab (that only <i>views</i> definitions, it doesn't assign).</Text>
                    </Timeline.Item>
                    <Timeline.Item bullet={<Text span size="xs" fw={700} c="dimmed">3</Text>} title={<Text size="xs" fw={700} c="orange.8">Role: Virtual Machine Contributor</Text>}>
                      <Text size="xs" c="dimmed">⚠️ Pick <b>Virtual Machine Contributor</b> — <b>not</b> “<i>Classic</i> Virtual Machine Contributor” (that's for old classic/ASM VMs).</Text>
                    </Timeline.Item>
                    <Timeline.Item bullet={<Text span size="xs" fw={700} c="dimmed">4</Text>} title={<Text size="xs" fw={600}>Members → your app</Text>}>
                      <Text size="xs" c="dimmed">Assign access to <b>User, group, or service principal</b> → <b>+ Select members</b> → search your app <b>by its display name</b> (e.g. <i>{spName.trim() || NEW_NAMES.guideApp}</i>) → Select.</Text>
                    </Timeline.Item>
                    <Timeline.Item bullet={<Text span size="xs" fw={700} c="dimmed">5</Text>} title={<Text size="xs" fw={600}>Review + assign</Text>}>
                      <Text size="xs" c="dimmed">Click <b>Review + assign</b>. RBAC can take a few minutes to propagate.</Text>
                    </Timeline.Item>
                    <Timeline.Item bullet={<Text span size="xs" fw={700} c="dimmed">＋</Text>} title={<Text size="xs" fw={600}>Optional — billed cost</Text>}>
                      <PortalCostStepBody />
                    </Timeline.Item>
                  </Timeline>
                )}

                {/* Verification is the same regardless of method — always shown, once. */}
                <Divider my="sm" labelPosition="left" label={<Text size="xs" fw={700} c="green.8">Then verify it landed</Text>} />
                <Text size="xs" c="dimmed" mb={4}>
                  Confirm on <b>Access control (IAM)</b> → <b>View assignments</b>: your app appears <b>once</b>, grouped
                  under <b>Virtual Machine Contributor</b>, scoped to <b>{spScopeChoice === 'subscription' ? 'This subscription' : 'This resource'}</b> — like this:
                </Text>
                {/* A faithful mini-render of the Portal "Role assignments" list so the user knows exactly what a correct
                    result looks like. The object-id column is masked/struck-through on purpose: it is the app's identity
                    (personal/identifying), you never need it here, and we don't want it copied around. */}
                <Paper withBorder radius="sm" p={6} style={{ overflowX: 'auto' }}>
                  <Table withRowBorders={false} verticalSpacing={3} horizontalSpacing={10} style={{ minWidth: 340 }}>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th><Text size="xs" c="dimmed" fw={600}>Name</Text></Table.Th>
                        <Table.Th><Text size="xs" c="dimmed" fw={600}>Role</Text></Table.Th>
                        <Table.Th><Text size="xs" c="dimmed" fw={600}>Scope</Text></Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      <Table.Tr>
                        <Table.Td>
                          <Text size="xs" fw={600}>{spName.trim() || NEW_NAMES.guideApp}</Text>
                          <Text size="xs" c="dimmed" td="line-through" style={{ fontSize: 10 }} aria-label="object id, hidden">
                            ••••••••-••••-••••-••••-••••••••••••
                          </Text>
                        </Table.Td>
                        <Table.Td><Text size="xs" fw={600} c="orange.8">Virtual Machine Contributor</Text></Table.Td>
                        <Table.Td><Text size="xs" c="dimmed">🔑 {spScopeChoice === 'subscription' ? 'This subscription' : 'This resource'}</Text></Table.Td>
                      </Table.Tr>
                    </Table.Tbody>
                  </Table>
                </Paper>
                <Text size="xs" c="dimmed" mt={4} style={{ fontSize: 10 }}>
                  Match on the <b>display name</b>; the struck-through object id is the app's identity — you don't need to
                  read or copy it. If the row is <b>missing</b>, the assignment didn't save — redo the steps above. Then
                  come back and <b>Verify it signs in</b>.
                </Text>

                <Anchor component="button" type="button" size="xs" mt="sm" onClick={() => setIamAdvanced((v) => !v)} aria-expanded={iamAdvanced}>
                  {iamAdvanced ? '▾' : '▸'} Advanced — even tighter access with a custom role
                </Anchor>
                <Collapse in={iamAdvanced}>
                  <Text size="xs" c="dimmed" mt={4}>A custom role with exactly these actions covers the VM-lifecycle + cost READ slice (least privilege). The other default roles (Network Contributor · Monitoring Reader) are still granted separately in the per-role steps after registration:</Text>
                  {/* A4 (codex wave-review B3): DERIVED from the canonical model — a hand-typed list here once
                      carried a non-existent `query/action` string the model never contained. */}
                  <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{CUSTOM_ROLE_ACTIONS.join('\n')}</Code>
                </Collapse>
              </Alert>
              )}

              {spErrors.form ? <Alert color="red" title="Couldn’t register">{spErrors.form}</Alert> : null}
              <Group justify="space-between">
                <Button variant="subtle" onClick={spBack}>← Back</Button>
                {spStep < SP_STEPS.length - 1
                  ? <Button onClick={spNext} color="brand">Next →</Button>
                  : <Button onClick={() => void submitSp()} loading={spSubmitting} color="brand">Register &amp; continue →</Button>}
              </Group>
            </>
          ) : (
            <>
              <Alert color="green" variant="light" title="Credential registered — access not yet verified" icon={<ThemeIcon color="green.6" radius="xl" size="sm" aria-hidden>✓</ThemeIcon>}>
                <b>{spResult.name}</b> ({credentialLabel(spResult.source)}) is stored — vaulted, org+user-scoped. Grant
                the role in your portal (previous step), then <b>Verify access</b> below — three checks, not one:
                sign-in alone is NOT proof it can manage your VMs.
              </Alert>
              {/* V1 per-role grant flow (GATE-B pick, owner 2026-07-05): one permission type per step, inline
                  honest verification. The panel below reflects each role's evidence live as steps complete. */}
              <GrantStepsV1
                account={spResult}
                onRecheck={async () => {
                  try { const row = await verifyAccount(spResult.id, true); if (alive.current) setSpResult(row); return row; }
                  catch { return null; }
                }}
                onDone={() => void recheckSp()}
              />
              <VerifyChecksPanel row={spResult} onRetry={() => void recheckSp()} retrying={spRechecking} retryLabel="“Verify access”" onAckCost={ackCostSp} />
              <Text size="xs" c="dimmed">
                Least-privilege is never proven here — that stays your portal&apos;s job. To rotate or correct the
                credential later, open the account&apos;s <b>Manage → Edit &amp; fix</b> — everything is editable in place.
              </Text>
              <Group justify="space-between">
                <Button variant="light" loading={spRechecking} onClick={() => void recheckSp(true)}>Verify access</Button>
                {/* D9: the REQUIRED role (VMC) must be live-verified before this stage can close as done —
                    a skip/failed state exits via the account list (which keeps the honest chip + retry window). */}
                <Button
                  color="brand"
                  disabled={!roleVerifiedNow(spResult)}
                  title={roleVerifiedNow(spResult) ? undefined : 'Verify the required VM Contributor grant first (role 1) — a live pass under a working sign-in'}
                  onClick={() => onChanged({ kind: 'registered', accountName: `azure account ${spResult.name}` })}>Done</Button>
              </Group>
            </>
          )}
        </Stack>
      ) : (
      <Stepper active={active} onStepClick={setActive} size="sm" allowNextStepsSelect={false}>
        {/* ── Step 1: graduated access tier ── */}
        <Stepper.Step label="Account" description="cloud + account identity">
          <Stack mt="md">
            {/* The managing case is fully handled by the early `if (managing) return` above (the Manage view);
                here `managing` is always null (connect flow), so no manage banner is rendered. */}
            <div>
              <Text size="sm" fw={600} mb={4}>Cloud</Text>
              <SegmentedControl
                value={provider}
                onChange={(v) => { setProvider(v as OnboardingProvider); setForm(FORMS_FOR[v as OnboardingProvider][0].value); setIdError(null); }}
                data={PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
                aria-label="Cloud provider"
              />
            </div>
            <div>
              <Text size="sm" fw={600} mb={4}>Which account?</Text>
              <Group grow align="flex-start">
                <TextInput
                  label={provider === 'azure' ? 'Subscription id' : provider === 'aws' ? 'AWS account id' : 'GCP project id'}
                  placeholder={provider === 'azure' ? '00000000-0000-0000-0000-000000000000' : provider === 'aws' ? '123456789012' : 'my-project-123'}
                  value={accountId}
                  rightSection={provider === 'azure' ? guidMark(accountId) : undefined}
                  onChange={provider === 'azure'
                    ? guidChange(accountId, (v) => { setAccountId(v); if (idError?.field === 'account') setIdError(null); }, (info) => { if (info) setIdError({ field: 'account', message: guidPasteHint(info) }); })
                    : maskedChange(provider === 'aws' ? AWS_ACCOUNT_MASK : GCP_PROJECT_MASK, accountId, (v) => { setAccountId(v); if (idError?.field === 'account') setIdError(null); }, {
                        // §4.8 lossy-paste naming (codex R4-2). AWS is fixed-length → both directions
                        // flagged; GCP is 6–30 variable-length → only OVERFLOW is suspicious.
                        onLossyPaste: (info) => {
                          if (!info) return;
                          if (provider === 'aws') {
                            setIdError({ field: 'account', message: info.pastedContent > info.required
                              ? `Pasted text has ${info.pastedContent} digits — an AWS account id has exactly ${info.required}. Check you copied the right value.`
                              : `Pasted text didn't contain a full AWS account id — kept ${info.kept} of ${info.required} digits. Check you copied the right value.` });
                          } else if (info.pastedContent > info.required) {
                            setIdError({ field: 'account', message: `Pasted text is longer than a GCP project id — kept the first ${info.required} characters. Check you copied the right value.` });
                          }
                        },
                      })}
                  error={idError?.field === 'account' ? idError.message : undefined}
                  size="xs"
                />
                {provider === 'azure' ? (
                  <TextInput
                    label="Tenant id (GUID)"
                    placeholder="00000000-0000-0000-0000-000000000000"
                    value={azureTenant}
                    rightSection={guidMark(azureTenant)}
                    onChange={guidChange(azureTenant, (v) => { setAzureTenant(v); if (idError?.field === 'tenant') setIdError(null); }, (info) => { if (info) setIdError({ field: 'tenant', message: guidPasteHint(info) }); })}
                    error={idError?.field === 'tenant' ? idError.message : undefined}
                    size="xs"
                  />
                ) : null}
              </Group>
            </div>
            <Group justify="space-between">
              {/* Back to the Step-0 credential-model choice — so a user who picked WIF can switch to Service Principal
                  (and vice-versa) WITHOUT closing + reopening the wizard (the SP branch already has this). */}
              <Button variant="subtle" onClick={() => setCredModel('choose')}>← Back</Button>
              <Button onClick={() => void toReview()} loading={planLoading}>Review least-privilege role →</Button>
            </Group>
          </Stack>
        </Stepper.Step>

        {/* ── Step 2: least-privilege role JSON + download ── */}
        <Stepper.Step label="Review role" description="for your security team">
          <Stack mt="md">
            <Group justify="space-between">
              <Text size="sm" fw={600}>Least-privilege role <Text span size="xs" c="dimmed">spot-devboxes-operator</Text></Text>
              <Button size="xs" variant="light" onClick={downloadRoleJson} disabled={!plan}>Download JSON</Button>
            </Group>
            {plan ? (
              <Paper withBorder p={0}>
                <ScrollArea.Autosize mah={260}>
                  <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{JSON.stringify(plan.rolePolicyJson, null, 2)}</Code>
                </ScrollArea.Autosize>
              </Paper>
            ) : <Loader aria-label="Loading role" size="sm" />}
            <Text size="xs" c="dimmed">
              Scoped to managed boxes only · denies data disks, snapshots, IAM admin, and everything else ·
              revoke by removing the role assignment — instant, anytime. We can&apos;t grant ourselves more.
            </Text>
            <Group justify="space-between">
              <Button variant="subtle" onClick={() => setActive(0)}>← Back</Button>
              <Button onClick={() => setActive(2)} disabled={!plan}>Apply →</Button>
            </Group>
          </Stack>
        </Stepper.Step>

        {/* ── Step 3: apply method + dry-run + permission checker + assurances ── */}
        <Stepper.Step label="Apply" description="your admin runs it">
          <Stack mt="md">
            <div>
              <Text size="sm" fw={600} mb={4}>Apply method <Text span size="xs" c="dimmed">(your admin runs it — we never get admin)</Text></Text>
              <SegmentedControl
                value={form}
                onChange={setForm}
                data={FORMS_FOR[provider].map((f) => ({ value: f.value, label: f.label }))}
                aria-label="Apply method"
              />
            </div>

            {plan ? (
              <Paper withBorder p="sm">
                <Text size="xs" fw={700} tt="uppercase" c="dimmed" mb={4}>Dry-run plan — what this creates</Text>
                <List size="xs" spacing={2}>
                  {plan.willCreate.map((r) => (
                    <List.Item key={r.kind + r.name}><b>{r.name}</b> <Text span c="dimmed">· {r.detail}</Text></List.Item>
                  ))}
                </List>
                {plan.guardrailNotes.length > 0 ? (
                  <Text size="xs" c="dimmed" mt="xs">Guardrails: {plan.guardrailNotes.join(' ')}</Text>
                ) : null}
              </Paper>
            ) : null}

            {/* Secret-less assurance (mock banner b-ok) */}
            <Alert color="green" variant="light" title="No long-lived secrets for us" icon={<ThemeIcon color="green.6" radius="xl" size="sm" aria-hidden>✓</ThemeIcon>}>
              {SECRETLESS_NOTE[provider]} TLS &amp; DNS credentials live in your activator, in your account.
            </Alert>

            {/* Cost honesty (DOMAIN §3 — never imply $0/free) */}
            <Alert {...ALERT_A11Y} color="orange" variant="light" title="Costs — a managed box is not free">
              The activator/connector + DNS/TLS infra run in your account and may incur small costs. A created
              <b> stopped box still bills disk + public IP</b> — only power compute is billed when running or waking.
              We never imply $0.
            </Alert>

            <Divider label="Permission check + apply" labelPosition="center" />

            {/* The mutation boundary. Azure: the grant happens via the Entra admin-consent callback (a live
                customer-tenant SP provision = ⛔ GATE-D), so the wizard hands off the consent LINK — it never
                completes Azure itself (the real backend refuses an Azure complete body). AWS/GCP: the customer's
                admin applies the IaC (the role/SA) out-of-band; the wizard then REGISTERS that result (no live call). */}
            {isAzure ? (
              <Alert color="blue" variant="light" title="Azure: your admin consents (owner-gated)">
                Applying grants real RBAC via Microsoft Entra <b>admin consent</b> — a live change in your tenant your
                admin runs. This wizard does <b>not</b> make that call. Open the consent link with your admin; the
                account registers automatically when consent returns.
                {bind && bind.bind.provider === 'azure' ? (
                  <Group mt="xs">
                    <Button
                      size="xs"
                      component="a"
                      href={bind.bind.entraConsentUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      color="brand"
                    >
                      Open admin-consent link ↗
                    </Button>
                  </Group>
                ) : null}
              </Alert>
            ) : (
              <Alert color="blue" variant="light" title="The real apply runs in YOUR cloud (owner-gated)">
                Applying the {FORMS_FOR[provider].find((f) => f.value === form)?.label} module grants real RBAC in your
                account — an irreversible, live change your admin runs out-of-band. This wizard does <b>not</b> make that
                live call. Once your admin has applied it, register the result + run the permission check below.
              </Alert>
            )}

            {/* Register the NON-SECRET IaC outputs the customer reports (F1). These are the EXACT values the module
                produced (no secret/key) — grammar-checked client-side with the same rules the real backend enforces,
                so a malformed value is caught here rather than silently sent for the real `complete` to reject. */}
            {!isAzure ? (
              <Paper withBorder p="sm">
                <Text size="sm" fw={600} mb={4}>Register the applied install</Text>
                <Text size="xs" c="dimmed" mb="xs">
                  Paste the non-secret identifiers your IaC output — never a key or secret. We grammar-check them before registering.
                </Text>
                {provider === 'aws' ? (
                  <TextInput
                    label="Role ARN (StackSet / Terraform output)"
                    placeholder={`arn:aws:iam::123456789012:role/${NEW_NAMES.guideAwsRole}`}
                    value={awsRoleArn}
                    onChange={(e) => { setAwsRoleArn(e.currentTarget.value); setApplyError(null); }}
                    error={applyError?.field === 'arn' ? applyError.message : undefined}
                  />
                ) : (
                  <Stack gap="xs">
                    <TextInput
                      label="Workload-Identity provider (Terraform / Console output)"
                      placeholder={`//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/${NEW_NAMES.guidePrefix}pool/providers/p1`}
                      value={gcpWifProvider}
                      onChange={(e) => { setGcpWifProvider(e.currentTarget.value); setApplyError(null); }}
                      error={applyError?.field === 'wif' ? applyError.message : undefined}
                    />
                    <TextInput
                      label="Runtime service-account email"
                      placeholder={`${NEW_NAMES.guidePrefix}runtime@my-project.iam.gserviceaccount.com`}
                      value={gcpSaEmail}
                      onChange={(e) => { setGcpSaEmail(e.currentTarget.value); setApplyError(null); }}
                      error={applyError?.field === 'sa' ? applyError.message : undefined}
                    />
                  </Stack>
                )}
              </Paper>
            ) : null}

            {check.s === 'done' ? (
              <Paper withBorder p="sm">
                <Group gap="xs" mb={4}>
                  <Text size="sm" fw={600}>Permission check</Text>
                  {check.result.permissionCheck.status === 'ok'
                    ? <StatusBadge color="green">sufficient</StatusBadge>
                    : <StatusBadge color="orange">{check.result.permissionCheck.status}</StatusBadge>}
                  {check.result.accountState === 'needs-attention' ? <Badge color="orange" variant="light" size="sm">needs attention</Badge> : null}
                </Group>
                {/* red.9 (#c92a2a, 5.46:1 on white) — orange cannot reach AA as small text
                    (theme.contrast.ts policy); a missing-permission is an error, so red is both
                    AA-compliant and semantically apt. The adjacent orange badge keeps the warning
                    affordance (WCAG 1.4.1: colour is not the sole signal). */}
                {check.result.permissionCheck.missing.length > 0 ? (
                  <Text size="xs" c="red.9" fw={600}>Missing: {check.result.permissionCheck.missing.join(', ')}</Text>
                ) : (
                  <Text size="xs" c="dimmed">Granted tier: {check.result.grantedTier} · secret-less · revocable.</Text>
                )}
                {check.result.accountState === 'needs-attention' ? (
                  <Group mt="xs" gap="xs">
                    <Text size="xs" c="dimmed">Partial install — re-apply the IaC and re-check, or accept the requested tier once the permissions are present.</Text>
                    <Button size="xs" variant="light" color="orange" onClick={() => void acceptPartial()}>
                      Accept {check.result.grantedTier} tier
                    </Button>
                  </Group>
                ) : null}
              </Paper>
            ) : null}

            {check.s === 'error' ? <Alert color="red" title="Couldn’t register">{check.m}</Alert> : null}

            <Group justify="space-between">
              <Button variant="subtle" onClick={() => setActive(1)}>← Back</Button>
              {isAzure ? (
                <Text size="xs" c="dimmed">Azure completes via the consent callback above — no register step here.</Text>
              ) : (
                <Button
                  onClick={() => void registerApplied()}
                  loading={check.s === 'running'}
                  disabled={!bind || check.s === 'done'}
                  color="brand"
                >
                  Register applied install &amp; check permissions →
                </Button>
              )}
            </Group>
            <Text size="xs" c="dimmed" ta="center">
              Uninstall any time: apply the reverse module / delete the role — management stops instantly, your data is untouched.
            </Text>
          </Stack>
        </Stepper.Step>
      </Stepper>
      )}
    </Modal>
  );
}
