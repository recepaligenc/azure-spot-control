import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Checkbox, Group, Loader, Modal, NumberInput, SimpleGrid, Stack, Switch, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  ASSISTANT_LIMITS, ASSISTANT_LIVE_SOURCES, ASSISTANT_SOURCE_LABEL, ASSISTANT_SOURCES,
  type AssistantSettingsV1, type AssistantSourceV1, type AssistantStatusV1,
} from '@idlezero/contracts';
import { api } from '../../api';
import { debugLog } from '../../lib/debug';
import type { SaasRole } from '../SaasSidebar';
import { useAssistant } from './AssistantProvider';

/**
 * Settings → Assistant (UI-P1-003 wave 8, approved Mock 2 `set()` "Asistan" tab), org-admin only (the server's PUT is
 * org-admin too). Turning the assistant ON first shows the plain statement of what is sent to the AI provider and needs an
 * explicit confirm; "What it may read" is the fixed source catalogue; the monthly question limit and the retention are
 * numbers with their bounds. Nothing changes until Save.
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; settings: AssistantSettingsV1; status: AssistantStatusV1 };
/** The form's copy: a number field may be empty while the person types; Save refuses it until it holds a number. */
type Draft = Omit<AssistantSettingsV1, 'monthlyQuestionLimit' | 'retentionDays'> & { monthlyQuestionLimit: number | ''; retentionDays: number | '' };
const numberOrEmpty = (v: number | string): number | '' => (typeof v === 'number' ? v : v.trim() === '' ? '' : Number(v));

export function AssistantSettingsPanel({ role }: { role: SaasRole }) {
  const assistant = useAssistant();
  const [l, setL] = useState<L>({ s: 'loading' });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmOn, setConfirmOn] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const canEdit = role === 'admin';

  useEffect(() => {
    if (!canEdit) return undefined;
    let alive = true;
    Promise.all([api.mt.assistant.settings(), api.mt.assistant.status()]).then(
      ([settings, status]) => { if (alive) { setL({ s: 'ok', settings, status }); setDraft(settings); } },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load the assistant settings' }); },
    );
    return () => { alive = false; };
  }, [canEdit]);

  if (!canEdit) return <Text size="sm" c="dimmed">The assistant settings need the org-admin role.</Text>;
  if (l.s === 'loading' || (l.s === 'ok' && !draft)) return <Group justify="center" p="xl"><Loader aria-label="Loading the assistant settings" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load the assistant settings">{l.m}</Alert>;
  const d = draft!;
  const dirty = JSON.stringify(d) !== JSON.stringify(l.settings);
  const patch = (p: Partial<Draft>) => setDraft({ ...d, ...p });
  const limitError = d.monthlyQuestionLimit === '' ? `A whole number from 0 to ${ASSISTANT_LIMITS.monthlyQuestionLimitMax}` : null;
  const retentionError = d.retentionDays === '' ? `A whole number from ${ASSISTANT_LIMITS.retentionDaysMin} to ${ASSISTANT_LIMITS.retentionDaysMax}` : null;
  const usage = l.status.usage;

  async function save() {
    if (savingRef.current || d.monthlyQuestionLimit === '' || d.retentionDays === '') return;
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await api.mt.assistant.saveSettings({ ...d, monthlyQuestionLimit: d.monthlyQuestionLimit, retentionDays: d.retentionDays });
      debugLog('assistant.settings.saved', { enabled: saved.enabled, sources: saved.sources.length, limit: saved.monthlyQuestionLimit, retentionDays: saved.retentionDays });
      setL((cur) => (cur.s === 'ok' ? { ...cur, settings: saved } : cur));
      setDraft(saved);
      assistant?.refreshStatus(); // the entry points appear (or go) everywhere at once
      notifications.show({ color: 'green', title: 'Assistant settings saved', message: saved.enabled ? 'The assistant is on for your organisation.' : 'The assistant is off for your organisation.' });
    } catch (e) {
      notifications.show({ color: 'red', title: 'Couldn’t save the assistant settings', message: e instanceof Error ? e.message : 'Please retry.' });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Stack>
      <Group justify="space-between" wrap="wrap">
        <Text fw={600}>Assistant</Text>
        <Group gap="xs">
          {dirty ? <Text size="xs" c="dimmed">Unsaved changes</Text> : null}
          <Button size="xs" variant="default" disabled={!dirty || saving} onClick={() => setDraft(l.settings)}>Cancel</Button>
          <Button size="xs" onClick={() => void save()} disabled={!dirty || !!limitError || !!retentionError} loading={saving}>Save</Button>
        </Group>
      </Group>

      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Card withBorder>
          <Switch
            label="Assistant on for every member"
            description="It answers from the app's own records. It never acts: it only proposes buttons that open the usual confirm dialog."
            checked={d.enabled}
            onChange={(e) => {
              if (e.currentTarget.checked) setConfirmOn(true); // ON needs the egress statement read and confirmed first
              else patch({ enabled: false });
            }}
          />
          <NumberInput
            mt="md"
            label="Questions per month (whole organisation)"
            description={`Calendar month, UTC. 0 = no new questions. Used this month: ${usage.used} of ${usage.limit}.`}
            value={d.monthlyQuestionLimit}
            onChange={(v) => patch({ monthlyQuestionLimit: numberOrEmpty(v) })}
            error={limitError}
            min={0}
            max={ASSISTANT_LIMITS.monthlyQuestionLimitMax}
            step={10}
            allowDecimal={false}
            clampBehavior="strict"
            hideControls
          />
          <NumberInput
            mt="sm"
            label="Keep chats for (days)"
            description={`Chats are deleted this many days after their last message (${ASSISTANT_LIMITS.retentionDaysMin}–${ASSISTANT_LIMITS.retentionDaysMax}).`}
            value={d.retentionDays}
            onChange={(v) => patch({ retentionDays: numberOrEmpty(v) })}
            error={retentionError}
            min={ASSISTANT_LIMITS.retentionDaysMin}
            max={ASSISTANT_LIMITS.retentionDaysMax}
            allowDecimal={false}
            clampBehavior="strict"
            hideControls
          />
        </Card>
        <Card withBorder>
          <Checkbox.Group
            label="What it may read"
            description="Each person's questions read only what that person's role may see; a record their role cannot see is listed as not read."
            value={d.sources}
            onChange={(v) => patch({ sources: ASSISTANT_SOURCES.filter((s) => v.includes(s)) as AssistantSourceV1[] })}
          >
            <Stack gap={6} mt="xs">
              {ASSISTANT_SOURCES.map((s) => (
                <Checkbox key={s} value={s} label={ASSISTANT_SOURCE_LABEL[s]}
                  description={ASSISTANT_LIVE_SOURCES.includes(s) ? 'Read live from Azure with your organisation’s own account, only when a question needs it; the answer says so.' : undefined} />
              ))}
            </Stack>
          </Checkbox.Group>
        </Card>
      </SimpleGrid>
      <Text size="xs" c="dimmed">{l.status.egressStatement}</Text>

      <Modal opened={confirmOn} onClose={() => setConfirmOn(false)} title="Turn the assistant on?">
        <Stack>
          <Text size="sm">{l.status.egressStatement}</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirmOn(false)}>Cancel</Button>
            <Button onClick={() => { debugLog('assistant.settings.enable-confirmed', {}); patch({ enabled: true }); setConfirmOn(false); }}>I have read this — turn it on</Button>
          </Group>
          <Text size="xs" c="dimmed">It is turned on when you press Save.</Text>
        </Stack>
      </Modal>
    </Stack>
  );
}
