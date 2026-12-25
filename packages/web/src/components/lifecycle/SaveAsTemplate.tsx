import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Group, Stack, Text, TextInput, Textarea } from '@mantine/core';
import { SSH_KEY_LABEL_MAX, sshKeyLabelError, sshPublicKeyError, sshPublicKeyFingerprint, type SavedSshKeyV1 } from '@idlezero/contracts';
import { api, type MtVm } from '../../api';
import { TEMPLATE_NAME_ALLOWED, TEMPLATE_NAME_MAX, suggestTemplateName, templateNameError } from '../../lib/boxTemplates';

/**
 * "Save this box's settings as a template" in the delete dialog (REQ-BOX-TEMPLATE, design §3.3). The state lives in a hook
 * owned by DeleteBoxCard — the confirm view remounts after a failed send, and the person's name and choices must survive it.
 *
 * Only the choice and the name come from here. WHAT is saved is read by the SERVER (the box row, its disks, its tags); the
 * list below says so and names what is not saved. Nothing is read from Azure by this component.
 */
export interface TemplateSavePlan {
  name: string;
  sshKey: { kind: 'saved'; keyId: string } | { kind: 'none' };
}

type KeysState = { s: 'idle' } | { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; list: SavedSshKeyV1[] };

export function useTemplateSave(vm: MtVm) {
  const [on, setOn] = useState(false);
  const [name, setNameState] = useState(() => suggestTemplateName(vm.name, []));
  const nameTouched = useRef(false);
  const [taken, setTaken] = useState<string[]>([]);
  const [keys, setKeys] = useState<KeysState>({ s: 'idle' });
  const [leaveKeyOut, setLeaveKeyOut] = useState(false);
  // A key the person pasted again because none of the saved ones belongs to this box (design §3.3a): saved through the
  // existing scoped key service, only after its fingerprint was shown to be one of the box's.
  const [pasted, setPasted] = useState<SavedSshKeyV1 | null>(null);
  const [tick, setTick] = useState(0);

  // Read lazily — only once the person asks for a template — so a plain delete reads nothing extra.
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    Promise.resolve(api.mt.boxTemplates.list()).then(
      (list) => {
        if (!live) return;
        const names = list.map((t) => t.name);
        setTaken(names);
        if (!nameTouched.current) setNameState(suggestTemplateName(vm.name, names)); // the prefill is a FREE name unless the person typed one
      },
      () => { /* the server still refuses a taken name (409) and the dialog says so */ },
    );
    return () => { live = false; };
  }, [on, vm.name]);
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    setKeys({ s: 'loading' });
    Promise.resolve(api.sshKeys.list()).then(
      (l) => { if (live) setKeys({ s: 'ok', list: [...l.personal, ...l.org] }); },
      (e: unknown) => { if (live) setKeys({ s: 'error', m: e instanceof Error ? e.message : 'the read failed' }); },
    );
    return () => { live = false; };
  }, [on, tick]);

  const nameError = on ? templateNameError(name, taken) : null;
  // A saved key is a REFERENCE: the template keeps the id of a key the caller can see whose fingerprint is one of the box's.
  const assigned = (vm.sshKeys?.assigned ?? []).map((a) => a.fingerprint);
  const match = pasted ?? (keys.s === 'ok' ? keys.list.find((k) => assigned.includes(k.fingerprint)) : undefined);
  /** Returns the problem to show, or null when the pasted key was saved and is now the template's key reference. */
  const pasteKey = async (raw: string, label: string): Promise<string | null> => {
    const key = raw.trim(); // outer whitespace only — the pasted text is otherwise kept exactly (VALIDATE-ONLY tier, §4.8)
    const grammar = sshPublicKeyError(key);
    if (grammar) return grammar;
    const fp = sshPublicKeyFingerprint(key);
    // checked BEFORE anything is saved: a key that is not this box's must leave no saved key behind
    if (!fp || !assigned.includes(fp)) return 'This is not that box’s key. Paste the public key that was added to this box, or leave the key out of the template.';
    const labelProblem = sshKeyLabelError(label);
    if (labelProblem) return labelProblem;
    try {
      setPasted(await api.sshKeys.save({ scope: 'user', label: label.trim(), publicKey: key }));
      return null;
    } catch (e) {
      return `Could not save the key: ${e instanceof Error ? e.message : 'the save failed'}`;
    }
  };
  const sshKey: TemplateSavePlan['sshKey'] = match && !leaveKeyOut ? { kind: 'saved', keyId: match.id } : { kind: 'none' };
  const keyPending = on && keys.s === 'loading';
  const keyUnreadable = on && keys.s === 'error' && !leaveKeyOut;
  const blocked = !on ? null : nameError ?? (keyPending ? 'Checking which of your saved SSH keys belongs to this box…' : keyUnreadable ? 'Your saved SSH keys could not be read — retry, or leave the key out of the template.' : null);
  return {
    on, setOn, name, setName: (n: string) => { nameTouched.current = true; setNameState(n); },
    nameError, keys, retryKeys: () => setTick((n) => n + 1), leaveKeyOut, setLeaveKeyOut, match, sshKey, blocked, pasteKey,
    canPasteKey: assigned.length > 0,
    plan: on && !blocked ? ({ name, sshKey } satisfies TemplateSavePlan) : null,
  };
}
export type TemplateSave = ReturnType<typeof useTemplateSave>;

export function SaveAsTemplate({ vm, save }: { vm: MtVm; save: TemplateSave }) {
  return (
    <Stack gap="xs">
      <Checkbox
        checked={save.on} onChange={(e) => save.setOn(e.currentTarget.checked)}
        label="Save this box’s settings as a template"
        description="You can start a fresh machine with the same settings later. Saved before the delete; saving changes nothing in Azure."
      />
      {save.on ? (
        <Stack gap={6} pl={28}>
          <TextInput
            size="xs" label="Template name" value={save.name} maxLength={TEMPLATE_NAME_MAX} error={save.nameError}
            description={`Allowed: ${TEMPLATE_NAME_ALLOWED}.`}
            onChange={(e) => save.setName(e.currentTarget.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
          />
          <Text size="xs" c="dimmed">
            Saved (to be confirmed by the server, which reads the box itself): cloud account, region, size, purchase model, system disk,
            public IP, the data disk of {vm.name} (its size, and the old disk when you keep it), the active hours and the SSH key reference.
            A setting the app cannot read is saved as “not known”, never as a guess. Not saved: installed software, files on the disks,
            and the allowed-from address — a start asks for it again.
          </Text>
          {save.keys.s === 'error' ? (
            <Group gap="xs">
              <Text size="xs" c="red.8">Could not read your saved SSH keys: {save.keys.m}</Text>
              <Button size="compact-xs" variant="default" onClick={save.retryKeys}>Retry</Button>
              <Button size="compact-xs" variant="subtle" onClick={() => save.setLeaveKeyOut(true)} disabled={save.leaveKeyOut}>Leave the key out</Button>
            </Group>
          ) : null}
          {save.keys.s === 'ok' && !save.match ? (
            <Stack gap={6}>
              <Text size="xs" c="dimmed">None of your saved SSH keys matches this box’s keys, so no key is saved with the template — a start will ask you to add one.</Text>
              {save.canPasteKey ? <PasteBoxKey vmName={vm.name} onPaste={save.pasteKey} /> : null}
            </Stack>
          ) : null}
          {save.keys.s === 'ok' && save.match ? (
            <Group gap="xs">
              <Text size="xs" c="dimmed">SSH key saved as a reference: “{save.match.label}”.</Text>
              <Button size="compact-xs" variant="subtle" onClick={() => save.setLeaveKeyOut(!save.leaveKeyOut)}>{save.leaveKeyOut ? 'Include the key' : 'Leave the key out'}</Button>
            </Group>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}

/**
 * "Paste the box's public key again to save it with the template, or leave it out" (design §3.3a). The key is checked
 * against the box's own fingerprints first; only a match is saved (as one of the person's own keys) and referenced.
 */
function PasteBoxKey({ vmName, onPaste }: { vmName: string; onPaste: (raw: string, label: string) => Promise<string | null> }) {
  const [text, setText] = useState('');
  const [label, setLabel] = useState(() => `${vmName} key`.slice(0, SSH_KEY_LABEL_MAX));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const go = async () => {
    setBusy(true); setErr(null);
    const problem = await onPaste(text, label);
    if (!mounted.current) return; // a saved key replaces this block
    setBusy(false);
    setErr(problem);
  };
  return (
    <Stack gap={4}>
      <Text size="xs" fw={600}>Paste the box’s public key again to save it with the template, or leave it out.</Text>
      <Textarea
        size="xs" label="Box public key" autosize minRows={2} maxRows={5} value={text} error={err}
        description="Leave it empty to save the template without a key. The key is saved to your own keys only if it is one of this box’s keys."
        onChange={(e) => { setText(e.currentTarget.value); setErr(null); }}
        placeholder="ssh-ed25519 AAAA… you@laptop"
      />
      <TextInput size="xs" label="Save it as" value={label} maxLength={SSH_KEY_LABEL_MAX} onChange={(e) => setLabel(e.currentTarget.value)} />
      <Group><Button size="compact-xs" variant="default" loading={busy} disabled={text.trim() === ''} onClick={() => void go()}>Check and save this key</Button></Group>
    </Stack>
  );
}
