import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Group, Loader, Select, Text } from '@mantine/core';
import { api, type MtAccount } from '../api';
import { ALERT_A11Y } from './alert-a11y';

/** The Select value used for "whole subscription" (scopeRg cleared) — an explicit choice, never an implicit default. */
const SUBSCRIPTION_WIDE = '__subscription__';

/**
 * Manage-screen resource-group SCOPE EDITOR (GAP-CONN A3 — was a display-only picker whose selection went nowhere,
 * the §6 dead-control anti-pattern). AUTO-POPULATES the RGs (with box counts) this account's managed boxes live in —
 * fetched POST-grant from the vaulted service principal's own inventory. (Pre-grant it can't: the SP has no Azure role
 * yet — that's the grant's whole job — and the app NEVER uses the host `az`, for multi-customer isolation.) The operator
 * PICKS one from the list rather than typing a name that might not exist (the `ResourceGroupNotFound` trap they hit),
 * then SAVES: `PATCH /mt/accounts/:id { scopeRg }`. A scope change resets the ROLE probe markers server-side (the role
 * was proven at the OLD scope) while COST evidence is preserved (billed cost is subscription-scoped) — so the verify
 * panel honestly shows role=unchecked after a save.
 */
export function ManagedResourceGroups({ accountId, currentScopeRg, onSaved }: {
  accountId: string;
  /** The account's stored scope (null/undefined = subscription-wide) — drives "changed" detection. */
  currentScopeRg?: string | null;
  /** Called after a successful save with the server's UPDATED row (codex nb-1: the parent must replace its row —
   *  patching scopeRg alone would leave stale role evidence green while the copy says it was reset). */
  onSaved?: (scopeRg: string | null, updated?: MtAccount) => void;
}) {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null); // null = untouched (shows the current scope)
  const [busy, setBusy] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [savedTo, setSavedTo] = useState<string | null | undefined>(undefined); // undefined = not saved this session
  // After a save the SERVER scope is savedTo even if the parent hasn't re-rendered the prop yet — deriving
  // "current" from the latest saved value keeps changed/success state truthful without a parent round-trip.
  const current = savedTo !== undefined ? savedTo : (currentScopeRg ?? null);
  const q = useQuery({ queryKey: ['account-rgs', accountId], queryFn: () => api.mt.accounts.resourceGroups(accountId) });

  const effective = selected ?? (current ?? SUBSCRIPTION_WIDE);
  const chosenScope = effective === SUBSCRIPTION_WIDE ? null : effective;
  const changed = chosenScope !== current;

  const save = () => {
    setBusy(true);
    setSaveErr(null);
    api.mt.accounts.update(accountId, { scopeRg: chosenScope }).then(
      (updated) => {
        setBusy(false);
        setSavedTo(chosenScope);
        void qc.invalidateQueries({ queryKey: ['account-rgs', accountId] });
        onSaved?.(chosenScope, updated);
      },
      (e: unknown) => { setBusy(false); setSaveErr(e instanceof Error ? e.message : 'save failed'); },
    );
  };

  return (
    <div>
      <Text size="sm" fw={600} mb={4}>Managed resource-group scope</Text>
      <Text size="xs" c="dimmed" mb="xs">
        Current scope: <b>{current ? `resource group “${current}”` : 'whole subscription'}</b>. Pick a listed RG (no
        typing a name that might not exist) or subscription-wide, then save.
      </Text>
      {q.isLoading ? (
        <Group gap="xs"><Loader size="xs" aria-label="Loading resource groups" /><Text size="xs" c="dimmed">Loading your resource groups…</Text></Group>
      ) : q.isError ? (
        <Alert color="orange" variant="light">Couldn&apos;t load resource groups — try again.</Alert>
      ) : q.data?.reason ? (
        <Alert {...ALERT_A11Y} color="orange" variant="light" title="Can't list resource groups yet">
          <Text size="xs">{q.data.reason} — grant the service principal a role first (the IAM step); then it can enumerate your RGs.</Text>
        </Alert>
      ) : (
        <>
          {(q.data?.resourceGroups.length ?? 0) === 0 && (
            <Text size="xs" c="dimmed" mb="xs">No managed boxes found yet — once boxes are tagged <b>managedBy=spot-gatekeeper</b>, their resource groups appear here.</Text>
          )}
          <Group align="flex-end" gap="xs">
            <Select
              size="xs"
              style={{ flex: 1 }}
              data={[
                { value: SUBSCRIPTION_WIDE, label: 'Whole subscription (no RG scope)' },
                ...(q.data?.resourceGroups ?? []).map((r) => ({ value: r.resourceGroup, label: `${r.resourceGroup}  (${r.boxCount} box${r.boxCount === 1 ? '' : 'es'})` })),
                // keep the stored scope selectable even if it holds no boxes right now (it exists — it came from the account)
                ...(current && !(q.data?.resourceGroups ?? []).some((r) => r.resourceGroup === current)
                  ? [{ value: current, label: `${current}  (current scope)` }] : []),
              ]}
              value={effective}
              onChange={setSelected}
              aria-label="Managed resource group scope"
              allowDeselect={false}
              checkIconPosition="right"
            />
            <Button size="xs" variant="light" disabled={!changed} loading={busy} onClick={save}>Save scope</Button>
          </Group>
          {saveErr && <Alert color="red" variant="light" mt="xs">{saveErr}</Alert>}
          {savedTo !== undefined && !changed && !saveErr && (
            <Alert {...ALERT_A11Y} color="teal" variant="light" mt="xs" title="Scope saved">
              <Text size="xs">
                Role verification was reset (it was proven at the old scope) — run <b>Verify</b> to re-prove the role
                at {savedTo ? `“${savedTo}”` : 'subscription scope'}. Billed-cost evidence is unaffected.
              </Text>
            </Alert>
          )}
        </>
      )}
    </div>
  );
}
