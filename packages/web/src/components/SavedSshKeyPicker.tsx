import { useEffect, useRef, useState } from 'react';
import { Anchor, Button, Group, Select, Stack, Text, TextInput } from '@mantine/core';
import { sshKeyLabelError, sshPublicKeyError, type SavedSshKeyV1, type SshKeyListV1 } from '@idlezero/contracts';
import { api, ApiError } from '../api';

/**
 * M13 — reuse a saved SSH key on Create Box (owner GATE-B 2026-07-10). Above the key textarea:
 *  • a "Use a saved key" Select grouped My keys / Org keys — picking one fills the textarea;
 *  • when the current textarea holds a VALID key not already saved, a one-line "Save this key" affordance
 *    (label + Personal/Org destination) persists it so next time it's in the list.
 * SSH PUBLIC keys are non-secret. Fails soft: if the list can't load (e.g. no gateway), the picker just hides
 * itself and the plain textarea still works.
 */
export function SavedSshKeyPicker({ currentKey, onPick, onManageKeys, onMatchedSaved }: {
  currentKey: string;
  onPick: (key: string) => void;
  /** When wired (by the shell), renders a "Manage keys" affordance → Settings › SSH Keys. */
  onManageKeys?: () => void;
  /** Reports the SAVED key the current value matches (by type+blob), or null — lets the parent render a
   *  compact label+fingerprint summary instead of the raw key text (owner ask 2026-07-19). */
  onMatchedSaved?: (k: SavedSshKeyV1 | null) => void;
}) {
  const [data, setData] = useState<SshKeyListV1 | null>(null);
  const [label, setLabel] = useState('');
  const [dest, setDest] = useState<'user' | 'org'>('user');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Defensive: if the api client has no sshKeys group (e.g. a test that mocks `api` partially, or an older
  // deployment), fail soft — hide the picker; the plain textarea still works.
  const refresh = () => Promise.resolve(api.sshKeys?.list?.()).then((d) => setData(d ?? null)).catch(() => setData(null));
  useEffect(() => { void refresh(); }, []);

  const all = data ? [...data.personal, ...data.org] : [];
  const trimmedForMatch = currentKey.trim();
  const norm = (s: string) => s.trim().split(/\s+/).slice(0, 2).join(' ');
  // A match requires the WHOLE current value to be a valid key (codex round-2): a paste that merely CONTAINS
  // a saved type+blob plus invalid trailing content must stay in the textarea with its validation error
  // visible — never hidden behind a false "using saved key" summary.
  const wholeValueValid = trimmedForMatch.length > 0 && sshPublicKeyError(trimmedForMatch) === null;
  const matchedSaved = wholeValueValid ? (all.find((k) => norm(k.publicKey) === norm(trimmedForMatch)) ?? null) : null;
  // Report the matched saved key (or null) to the parent (compact label+fingerprint summary — owner ask
  // 2026-07-19). Fire on real TRANSITIONS (the matched id), not every keystroke; refs keep the effect's
  // dependency list exact without re-firing when only the callback identity or the object reference changes.
  const matchedRef = useRef(matchedSaved);
  matchedRef.current = matchedSaved;
  const onMatchedSavedRef = useRef(onMatchedSaved);
  onMatchedSavedRef.current = onMatchedSaved;
  const matchedIdForEffect = matchedSaved?.id ?? null;
  useEffect(() => { onMatchedSavedRef.current?.(matchedRef.current); }, [matchedIdForEffect]);

  if (!data) return null; // list unavailable → hide the picker, plain textarea still works
  const options = [
    { group: 'My keys', items: data.personal.map((k) => ({ value: k.id, label: `${k.label} · ${k.fingerprint.slice(0, 22)}…` })) },
    { group: 'Org keys', items: data.org.map((k) => ({ value: k.id, label: `${k.label} · ${k.fingerprint.slice(0, 22)}…` })) },
  ].filter((g) => g.items.length > 0);

  const trimmed = currentKey.trim();
  const keyValid = trimmed.length > 0 && sshPublicKeyError(trimmed) === null;
  const alreadySaved = matchedSaved !== null;
  const canSave = keyValid && !alreadySaved;
  const labelErr = label ? sshKeyLabelError(label) : null;

  const pick = (id: string | null) => {
    const k: SavedSshKeyV1 | undefined = all.find((x) => x.id === id);
    if (k) onPick(k.publicKey);
  };

  const save = async () => {
    setSaving(true); setSaveError(null);
    try {
      await api.sshKeys.save({ scope: dest, label: label.trim(), publicKey: trimmed });
      setLabel('');
      await refresh();
    } catch (e) {
      setSaveError(e instanceof ApiError ? e.message : 'Could not save the key');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack gap={6}>
      {options.length > 0 && (
        <Select
          label="Use a saved key" placeholder="Pick a key you saved earlier" data={options} clearable searchable
          onChange={pick} aria-label="Use a saved SSH key" size="sm"
        />
      )}
      {canSave && (
        <Group gap="xs" align={labelErr ? 'center' : 'flex-end'} wrap="nowrap">
          <TextInput
            label="Save this key as" placeholder="e.g. laptop" value={label} error={labelErr}
            onChange={(e) => setLabel(e.currentTarget.value)} size="xs" style={{ flex: 1 }} aria-label="Label for the saved key"
          />
          <Select
            label="Where" data={[
              { value: 'user', label: 'My keys' },
              { value: 'org', label: 'Org (shared)', disabled: !data.canManageOrg },
            ]}
            value={dest} onChange={(v) => setDest((v as 'user' | 'org') ?? 'user')} size="xs" w={130} allowDeselect={false}
            aria-label="Save destination"
          />
          <Button size="xs" onClick={save} loading={saving} disabled={!label.trim() || !!labelErr}>Save</Button>
        </Group>
      )}
      {alreadySaved && keyValid && <Text size="xs" c="dimmed">This key is already saved.</Text>}
      {saveError && <Text size="xs" c="red" role="alert">{saveError}</Text>}
      {!data.canManageOrg && canSave && (
        <Anchor component="span" size="xs" c="dimmed" style={{ cursor: 'default' }}>Org (shared) keys need an org-admin.</Anchor>
      )}
      {onManageKeys && (
        <Anchor component="button" type="button" size="xs" onClick={onManageKeys} style={{ alignSelf: 'flex-start' }}>
          Manage keys…
        </Anchor>
      )}
    </Stack>
  );
}
