import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Group, Loader, NumberInput, Select, SimpleGrid, Switch, Tabs, Text, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { api, type MtSettings } from '../api';
import type { SaasRole } from './SaasSidebar';
import { SshKeysPanel } from './SshKeysPanel';
import { AssistantSettingsPanel } from './assistant/AssistantSettingsPanel';
import type { SettingsTab } from '../lib/routes';

/**
 * Settings & policies — the org defaults NEW boxes inherit + the §5.5 on-demand spend guardrails. VIEW is the calm
 * default (one job per frame); org-admins get an EDIT mode (Save/Cancel) that writes `PUT /mt/settings`. RBAC (§5.2):
 * editing is admin-only AND re-checked server-side — a non-admin never sees the Edit affordance (UI hiding is not
 * authz; the route enforces it too). Every save runs the §4.0 side-effect chain: validate → optimistic → notify
 * (toast) → rollback on failure. Cost-honest framing kept: idle auto-sleep saves compute only (disk + IP still bill).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; v: MtSettings };
const CAN_EDIT: SaasRole[] = ['admin']; // settings edit = org-admin (matches @OrgRoles('org-admin') on PUT /mt/settings)

const Row = ({ k, v }: { k: string; v: string }) => (
  <Group justify="space-between" mt={4}><Text size="sm" c="dimmed">{k}</Text><Text size="sm">{v}</Text></Group>
);

// The IANA timezone list for the schedule-tz Select (§4.8 STRUCTURED input — free typing impossible by construction).
// `Intl.supportedValuesOf` is widely supported; fall back to a small common set so the control always works.
function tzOptions(current: string): string[] {
  let zones: string[] = [];
  try {
    const sv = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    if (sv) zones = sv('timeZone');
  } catch { /* fall through to the built-in set */ }
  if (zones.length === 0) zones = ['UTC', 'Europe/London', 'Europe/Istanbul', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'];
  return zones.includes(current) ? zones : [current, ...zones]; // keep an unknown stored tz selectable
}

export function SaasSettings({ role, initialTab = 'policies' }: { role: SaasRole; initialTab?: SettingsTab }) {
  // The Assistant tab (UI-P1-003 wave 8) is org-admin only, like its PUT; a non-admin deep link lands on the policies.
  const [tab, setTab] = useState<string | null>(initialTab === 'assistant' && !CAN_EDIT.includes(role) ? 'policies' : initialTab);
  const [l, setL] = useState<L>({ s: 'loading' });
  const [draft, setDraft] = useState<MtSettings | null>(null); // non-null ⇒ edit mode
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // synchronous double-submit guard (a 2nd click before the render disables the button)
  const canEdit = CAN_EDIT.includes(role);

  useEffect(() => {
    let alive = true;
    api.mt.settings().then(
      (v) => { if (alive) setL({ s: 'ok', v }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load settings' }); },
    );
    return () => { alive = false; };
  }, []);

  // RBAC fail-closed: if the role drops below admin mid-edit (e.g. an org switch), abandon the draft so the mutation
  // controls disappear — the client never leaves an edit surface open to a non-admin (the server PUT re-checks too).
  useEffect(() => { if (!canEdit) setDraft(null); }, [canEdit]);

  const patch = (p: Partial<MtSettings>) => setDraft((d) => (d ? { ...d, ...p } : d));

  async function save() {
    if (!canEdit || !draft || savingRef.current) return; // fail-closed + synchronous in-flight guard
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await api.mt.settingsSet(draft);
      setL({ s: 'ok', v: saved }); // reflect the server truth (the merge result); view was never mutated → no rollback needed
      setDraft(null);
      notifications.show({ color: 'green', title: 'Settings saved', message: 'Org defaults & guardrails updated.' });
    } catch (e: unknown) {
      // the draft is kept (view was never touched) so the user can retry without re-entering — an honest failure, no false green.
      notifications.show({ color: 'red', title: 'Couldn’t save settings', message: e instanceof Error ? e.message : 'Please retry.' });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // The policies tab keeps its own load/error/ok state-model — the SSH tab must stay reachable even
  // while (or after) the settings fetch fails, so the states live INSIDE the panel, not around the tabs.
  const policiesPanel = () => {
    if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading settings" /></Group>;
    if (l.s === 'error') return <Alert color="red" title="Couldn’t load settings">{l.m}</Alert>;
    const editing = draft !== null && canEdit;
    const view = l.v;
    return (
    <>
      <Group justify="space-between" mb="sm">
        <Text fw={600}>Settings &amp; policies</Text>
        {editing ? (
          <Group gap="xs">
            <Button variant="default" size="xs" onClick={() => setDraft(null)} disabled={saving}>Cancel</Button>
            <Button size="xs" onClick={() => void save()} loading={saving}>Save changes</Button>
          </Group>
        ) : canEdit ? (
          <Button size="xs" variant="light" onClick={() => setDraft({ ...view })}>Edit</Button>
        ) : (
          <Text size="xs" c="dimmed">Read-only — needs org-admin to edit</Text>
        )}
      </Group>

      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Card withBorder>
          <Text fw={600} mb="sm">Default policies</Text>
          {editing && draft ? (
            <>
              <Switch label="Idle auto-sleep — dev boxes" checked={draft.idleDev} onChange={(e) => patch({ idleDev: e.currentTarget.checked })} mt={4} />
              <Switch label="Idle auto-sleep — serving / k8s" checked={draft.idleServing} onChange={(e) => patch({ idleServing: e.currentTarget.checked })} mt="xs" />
              <TextInput label="Default schedule" value={draft.defaultSchedule} onChange={(e) => patch({ defaultSchedule: e.currentTarget.value })} maxLength={120} mt="xs" />
              <Select
                label="Default access"
                data={[{ value: 'public', label: 'public (NSG-locked to the activator)' }, { value: 'private', label: 'private (Bastion/IAP)' }]}
                value={draft.defaultAccess}
                onChange={(val) => val && patch({ defaultAccess: val as MtSettings['defaultAccess'] })}
                allowDeselect={false}
                mt="xs"
              />
              <Select label="Schedule timezone (default)" data={tzOptions(draft.scheduleTzDefault)} value={draft.scheduleTzDefault} onChange={(val) => val && patch({ scheduleTzDefault: val })} searchable allowDeselect={false} mt="xs" />
            </>
          ) : (
            <>
              <Row k="Idle auto-sleep" v={`dev: ${view.idleDev ? 'on' : 'off'} · serving/k8s: ${view.idleServing ? 'on' : 'off'}`} />
              <Row k="Default schedule" v={view.defaultSchedule} />
              <Row k="Default access" v={view.defaultAccess === 'public' ? 'public (NSG-locked to the activator)' : 'private (Bastion/IAP)'} />
              <Row k="Schedule timezone" v={view.scheduleTzDefault} />
            </>
          )}
          <Text size="xs" c="dimmed" mt="xs">Idle saves compute only — disk + IP still bill.</Text>
        </Card>

        <Card withBorder>
          <Text fw={600} mb="sm">Guardrails</Text>
          {editing && draft ? (
            <>
              <NumberInput label="Resource cap (boxes / org)" value={draft.resourceCap} onChange={(val) => patch({ resourceCap: typeof val === 'number' ? val : 0 })} min={0} max={100000} step={1} allowDecimal={false} mt={4} />
              <NumberInput label="Metadata retention (days)" value={draft.retentionDays} onChange={(val) => patch({ retentionDays: typeof val === 'number' ? val : 1 })} min={1} max={3650} step={1} allowDecimal={false} mt="xs" />
              {/* SPEND GUARDRAILS (B5). These already ENFORCE server-side with safe defaults — a confirm prompt at
                  $150 and no monthly cap — but the values were reachable only by editing code, so an operator could
                  neither raise a threshold that fires too often nor set a cap at all. Money controls the owner
                  cannot see are the ones they assume are absent. */}
              <NumberInput
                label="Ask me to confirm on-demand spend above (USD)"
                description="Leave empty for no confirmation prompt. A deallocated box still bills for its disk and public IP."
                value={draft.onDemandConfirmThresholdUsd ?? ''}
                onChange={(val) => patch({ onDemandConfirmThresholdUsd: typeof val === 'number' ? val : null })}
                min={0} max={1000000} step={10} allowDecimal={false} mt="xs"
              />
              <NumberInput
                label="Monthly on-demand cap (USD)"
                description="Leave empty for no cap. A cap REFUSES spend past it — it does not warn."
                value={draft.onDemandMonthlyCapUsd ?? ''}
                onChange={(val) => patch({ onDemandMonthlyCapUsd: typeof val === 'number' ? val : null })}
                min={0} max={1000000} step={50} allowDecimal={false} mt="xs"
              />
              <NullableUsd label="On-demand confirm over ($/mo)" value={draft.onDemandConfirmThresholdUsd} onChange={(v) => patch({ onDemandConfirmThresholdUsd: v })} />
              <NullableUsd label="On-demand monthly cap ($/mo)" value={draft.onDemandMonthlyCapUsd} onChange={(v) => patch({ onDemandMonthlyCapUsd: v })} />
              <Text size="xs" c="dimmed" mt="xs">A guardrail set to “off” is not enforced. Theme editing is a coming step (dark = planned).</Text>
            </>
          ) : (
            <>
              <Row k="Resource cap" v={`max ${view.resourceCap} boxes / org`} />
              <Row k="Metadata retention" v={`${view.retentionDays}d`} />
              {/* `null` is a DISTINCT state from 0 and must read as such: "no cap" is not "a cap of zero", which
                  would mean refusing everything. Same for the confirm prompt. */}
              <Row k="Confirm spend above" v={view.onDemandConfirmThresholdUsd == null ? 'no prompt' : `$${view.onDemandConfirmThresholdUsd}`} />
              <Row k="Monthly on-demand cap" v={view.onDemandMonthlyCapUsd == null ? 'no cap' : `$${view.onDemandMonthlyCapUsd}`} />
              <Row k="On-demand confirm over" v={view.onDemandConfirmThresholdUsd == null ? 'off' : `$${view.onDemandConfirmThresholdUsd}/mo`} />
              <Row k="On-demand monthly cap" v={view.onDemandMonthlyCapUsd == null ? 'off' : `$${view.onDemandMonthlyCapUsd}/mo`} />
              <Row k="Theme" v={`${view.theme} (dark = planned)`} />
              <Text size="xs" c="dimmed" mt="xs">Guardrails are enforced when creating an on-demand box.</Text>
            </>
          )}
        </Card>
      </SimpleGrid>
    </>
    );
  };

  return (
    <Tabs value={tab} onChange={setTab} keepMounted={false}>
      <Tabs.List mb="sm">
        <Tabs.Tab value="policies">Defaults &amp; policies</Tabs.Tab>
        <Tabs.Tab value="ssh">SSH Keys</Tabs.Tab>
        {canEdit ? <Tabs.Tab value="assistant">Assistant</Tabs.Tab> : null}
      </Tabs.List>
      <Tabs.Panel value="policies">{policiesPanel()}</Tabs.Panel>
      <Tabs.Panel value="ssh"><SshKeysPanel /></Tabs.Panel>
      {canEdit ? <Tabs.Panel value="assistant"><AssistantSettingsPanel role={role} /></Tabs.Panel> : null}
    </Tabs>
  );
}

/**
 * A nullable-USD guardrail: a Switch toggles the guard on/off (off ⇒ null, not enforced), and a NumberInput sets the
 * dollar threshold when on (§4.8 NUMERIC — a stepper with a 0 floor, never a free text field for a number). Enabling
 * restores the last numeric value (default 0), so the toggle is reversible without losing the entry.
 */
function NullableUsd({ label, value, onChange }: { label: string; value: number | null | undefined; onChange: (v: number | null) => void }) {
  const on = value != null;
  // Remember the last enabled amount so toggling off→on RESTORES it (not $0) — an unsaved edit is never silently lost.
  const lastAmount = useRef<number>(value ?? 0);
  if (value != null) lastAmount.current = value;
  return (
    <Group align="flex-end" gap="sm" mt="xs" wrap="nowrap">
      <Switch label={label} checked={on} onChange={(e) => onChange(e.currentTarget.checked ? lastAmount.current : null)} />
      {on && (
        <NumberInput
          aria-label={`${label} — amount`}
          value={value ?? 0}
          onChange={(val) => onChange(typeof val === 'number' ? val : 0)}
          min={0}
          max={1_000_000}
          step={10}
          decimalScale={2}
          prefix="$"
          w={140}
        />
      )}
    </Group>
  );
}
