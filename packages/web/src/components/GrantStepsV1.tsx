import { useMemo, useState } from 'react';
import { Alert, Anchor, Badge, Button, Code, Group, Paper, Stack, Text } from '@mantine/core';
import { api, type MtAccount } from '../api';
import { CONNECT_GRANT_ROLES } from '@idlezero/contracts';
import { evidenceTime } from '../lib/evidence-time';

/** A4 (B3): built-in role NAMES come from the assigned-role canon — never hand-typed per step. */
const canonRole = (key: GrantRoleKey): string => CONNECT_GRANT_ROLES.find((r) => r.roleKey === key)!.azureRole;

/**
 * The V1 per-role grant flow (GATE-B approved 2026-07-05, owner pick V1 — design
 * PERMISSIONS-AT-CONNECT D5R-D9): ONE permission type per step, sequential
 * VM Contributor (required, unskippable) → Cost Management Reader (default-on) →
 * Network Contributor → Monitoring Reader. Each step shows ONLY that role's az
 * command + scope truth + consequence-on-skip. Verification is INLINE and HONEST:
 * provable roles (VMC via the inventory probe, CMR via the cost probe, MonReader via the
 * A5 activity-log probe) run the live re-check before advancing; the one non-provable role
 * (NetC write access) is RECORDED as operator-declared — never a fabricated ✓.
 * Reused by CONNECT Step 6 and Manage's "Complete grants" (missing-only via `roles`).
 */
export type GrantRoleKey = 'vmc' | 'cmr' | 'netc' | 'monreader';

export interface GrantStepsV1Props {
  account: MtAccount;
  /** Which roles to walk (Complete-grants passes the MISSING subset; connect passes all four). */
  roles?: GrantRoleKey[];
  /** Live re-check (the host's verify — returns the refreshed row). */
  onRecheck: () => Promise<MtAccount | null>;
  onDone: () => void;
}

const ALL: GrantRoleKey[] = ['vmc', 'cmr', 'netc', 'monreader'];

interface RoleSpec {
  key: GrantRoleKey;
  title: string;
  railLabel: string;
  azureRole: string;
  scopeLine: (a: MtAccount) => string;
  scopeArg: (a: MtAccount) => string;
  consequence: string; // shown on the skip control — every skippable role names its cost
  skippable: boolean;
  proof: 'probe-role' | 'probe-cost' | 'probe-monitoring' | 'declare';
  extraNote?: string;
}

// Exported for the cross-artifact parity test (global §4.0): steps ↔ CONNECT_GRANT_ROLES canon 1:1.
export const ROLE_SPECS: RoleSpec[] = [
  {
    key: 'vmc', title: 'VM Contributor — VM / disk lifecycle', railLabel: 'VM Contributor',
    azureRole: canonRole('vmc'),
    scopeLine: (a) => (a.scopeRg ? `resource group “${a.scopeRg}” (your Step-5 choice)` : 'the whole subscription (your Step-5 choice)'),
    scopeArg: (a) => (a.scopeRg ? `/subscriptions/${a.subscriptionId ?? '<SUB_ID>'}/resourceGroups/${a.scopeRg}` : `/subscriptions/${a.subscriptionId ?? '<SUB_ID>'}`),
    consequence: '', skippable: false, proof: 'probe-role',
  },
  {
    key: 'cmr', title: 'Cost Management Reader — spend tracking (default)', railLabel: 'Cost Mgmt Reader',
    azureRole: canonRole('cmr'),
    scopeLine: () => 'the SUBSCRIPTION — an RG grant is not enough',
    scopeArg: (a) => `/subscriptions/${a.subscriptionId ?? '<SUB_ID>'}`,
    consequence: 'Skip — billed spend will NOT be tracked (overpayment risk); the account shows “attention: cost untracked” until granted',
    skippable: true, proof: 'probe-cost',
  },
  {
    key: 'netc', title: 'Network Contributor — NSG restrict · public-IP attach/detach', railLabel: 'Network Contributor',
    azureRole: canonRole('netc'),
    scopeLine: (a) => (a.scopeRg ? `resource group “${a.scopeRg}” (follows your VM Contributor choice)` : 'the subscription (follows your subscription-wide VM Contributor choice — enter an RG later to narrow it)'),
    scopeArg: (a) => (a.scopeRg ? `/subscriptions/${a.subscriptionId ?? '<SUB_ID>'}/resourceGroups/${a.scopeRg}` : `/subscriptions/${a.subscriptionId ?? '<SUB_ID>'}`),
    consequence: 'Skip — NSG/IP management will fail with a permission error when used',
    skippable: true, proof: 'declare',
    extraNote: 'Write access isn’t live-provable without changing your network — we record it as granted (declared) and never fabricate a live ✓ for it.',
  },
  {
    key: 'monreader', title: 'Monitoring Reader — activity-log read (verify check 4)', railLabel: 'Monitoring Reader',
    azureRole: canonRole('monreader'),
    scopeLine: () => 'the SUBSCRIPTION',
    scopeArg: (a) => `/subscriptions/${a.subscriptionId ?? '<SUB_ID>'}`,
    consequence: 'Skip — activity-log health checks and event correlation stay unavailable',
    // A5 (codex wave-review B2): the zero-VM-safe Activity-Log probe now live-verifies this grant — no longer
    // a declaration. The declared record remains only as the pre-probe fallback surface.
    skippable: true, proof: 'probe-monitoring',
  },
];

const DECLARE_KEY: Record<'netc', 'network-contributor'> = {
  netc: 'network-contributor',
};

type StepState = { s: 'idle' } | { s: 'probing' } | { s: 'ok'; at?: string | null } | { s: 'declared' } | { s: 'failed'; detail: string };
type RoleOutcome = 'verified' | 'declared' | 'skipped';

export function GrantStepsV1({ account, roles = ALL, onRecheck, onDone }: GrantStepsV1Props) {
  const specs = useMemo(() => ROLE_SPECS.filter((r) => roles.includes(r.key)), [roles]);
  const [idx, setIdx] = useState(0);
  const [state, setState] = useState<StepState>({ s: 'idle' });
  const [outcomes, setOutcomes] = useState<Map<GrantRoleKey, RoleOutcome>>(new Map());
  const spec = specs[idx];
  if (!spec) return null;

  const command = `az role assignment create \\\n  --assignee ${account.clientId ?? '<CLIENT_ID>'} \\\n  --role "${spec.azureRole}" \\\n  --scope ${spec.scopeArg(account)}`;

  // Rail honesty (codex F2): verified ✓ ONLY for a live-probed pass; declared renders ◐, skipped stays
  // unmarked — a declaration or a skip must never look like a verification.
  const advance = (outcome: RoleOutcome) => {
    setOutcomes((m) => new Map(m).set(spec.key, outcome));
    setState({ s: 'idle' });
    if (idx + 1 >= specs.length) onDone();
    else setIdx(idx + 1);
  };

  const verifyAndAdvance = async () => {
    if (spec.proof === 'declare') {
      setState({ s: 'probing' });
      try {
        await api.mt.declareGrant(account.id, DECLARE_KEY[spec.key as 'netc']);
        setState({ s: 'declared' });
      } catch (e) {
        setState({ s: 'failed', detail: e instanceof Error ? e.message : 'Could not record the declaration.' });
        return;
      }
      advance('declared');
      return;
    }
    setState({ s: 'probing' });
    const row = await onRecheck();
    if (!row) { setState({ s: 'failed', detail: 'Verify failed — try again.' }); return; }
    // Honest freshness (codex F1): a failed SIGN-IN preserves old dependent OK stamps by omission — the
    // step may only pass when the CURRENT run signed in AND its own probe holds (never stale green).
    const signInOk = row.lastTokenOkAt != null && row.healthStatus !== 'token-error' && row.healthStatus !== 'secret-expired';
    const probeOkAt = spec.proof === 'probe-role' ? row.lastRoleOkAt
      : spec.proof === 'probe-monitoring' ? row.lastMonitoringOkAt
      : row.lastCostOkAt;
    const probeError = spec.proof === 'probe-role' ? row.lastRoleError
      : spec.proof === 'probe-monitoring' ? row.lastMonitoringError
      : row.lastCostError;
    const ok = signInOk && probeError == null && probeOkAt != null;
    if (ok) { setState({ s: 'ok', at: probeOkAt }); advance('verified'); }
    else {
      setState({
        s: 'failed',
        detail: signInOk
          ? 'The live probe still fails. Just granted? Azure RBAC can lag a few minutes — wait a moment and Verify again (the account list also auto-retries after a failed verify).'
          : 'Sign-in is failing right now — the role cannot be checked (old evidence is never reused). Fix the credential first (Manage → Edit & fix).',
      });
    }
  };

  return (
    <Stack gap="xs">
      <Text size="xs" fw={700} c="brand.7" tt="uppercase">Grant access · role {idx + 1} of {specs.length}</Text>
      <Group gap={6} wrap="wrap" aria-label="Grant progress">
        {specs.map((r, i) => (
          <Badge
            key={r.key} size="sm"
            variant={i === idx ? 'filled' : outcomes.has(r.key) ? 'light' : 'outline'}
            color={i === idx ? 'brand' : outcomes.get(r.key) === 'verified' ? 'green' : 'gray'}>
            {outcomes.get(r.key) === 'verified' ? `✓ ${r.railLabel}`
              : outcomes.get(r.key) === 'declared' ? `◐ ${r.railLabel}`
              : outcomes.get(r.key) === 'skipped' ? `— ${r.railLabel}`
              : r.railLabel}
          </Badge>
        ))}
      </Group>
      <Paper withBorder p="sm">
        <Text size="sm" fw={700}>{spec.title}</Text>
        <Text size="xs" c="dimmed" mb={6}>Scope: {spec.scopeLine(account)}.</Text>
        <Code block style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{`# this step grants ONLY this role\n${command}`}</Code>
        {spec.extraNote ? <Text size="xs" c="dimmed" mt={6}>{spec.extraNote}</Text> : null}
        {state.s === 'ok' ? <Alert color="green" variant="light" mt={8} p="xs"><Text size="xs">✓ Verified — live probe succeeded{state.at ? ` (${evidenceTime(state.at)})` : ''}.</Text></Alert> : null}
        {state.s === 'declared' ? <Alert color="gray" variant="light" mt={8} p="xs"><Text size="xs">◐ Recorded as granted (declared) — not live-provable.</Text></Alert> : null}
        {state.s === 'failed' ? <Alert color="yellow" variant="light" mt={8} p="xs"><Text size="xs">{state.detail}</Text></Alert> : null}
        <Group justify="space-between" mt="sm">
          {spec.skippable ? (
            <Anchor component="button" type="button" size="xs" c="dimmed" onClick={() => advance('skipped')}>{spec.consequence}</Anchor>
          ) : <Text size="xs" c="dimmed">Required — the product cannot manage VMs without it.</Text>}
          <Button size="xs" loading={state.s === 'probing'} onClick={() => void verifyAndAdvance()}>
            {spec.proof === 'declare' ? 'I ran it — record & next' : 'I ran it — verify & next'}
          </Button>
        </Group>
      </Paper>
    </Stack>
  );
}
