import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Code, CopyButton, Group, Loader, Paper, SegmentedControl, SimpleGrid, Stack, Text, Textarea, TextInput } from '@mantine/core';
import {
  sshKeyLabelError, sshPublicKeyError, SSH_POSSESSION_NAMESPACE,
  type SavedSshKeyV1, type SshKeyScopeV1, type SshKeyListV1, type SshVerifyChallengeV1,
} from '@idlezero/contracts';
import { api } from '../api';

/**
 * Settings › SSH Keys — the management surface for M13 saved keys (W1 of the 2026-07-19 design).
 * Two cards: "My keys" (personal — every role) and "Organization keys" (shared — org-admin curates;
 * members see them read-only with a "needs an org-admin" hint, never a dead button). RBAC truth comes
 * from the server (`canManageOrg`) — UI hiding is not authz, the API re-checks every write.
 * Delete DISCLOSES the domain consequence before firing: removing a key from this registry does NOT
 * remove it from existing boxes (keys are baked in via cloud-init at create) — re-adding is trivial,
 * so this is a REVERSIBLE delete: an inline consequence-confirm (the canon's TypedNameConfirm shape
 * without the name-retype, which table 4 reserves for irreversible deletes).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; v: SshKeyListV1 };

export function SshKeysPanel() {
  const [l, setL] = useState<L>({ s: 'loading' });
  const [pending, setPending] = useState<SavedSshKeyV1 | null>(null); // row awaiting delete confirmation
  const [verifying, setVerifying] = useState<SavedSshKeyV1 | null>(null); // row with the verify flow open
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Request-sequence guard: only the LATEST list response may render (a slow earlier response must never
  // overwrite the refresh that followed a save/delete), and nothing renders after unmount.
  const seq = useRef(0);
  const refresh = () => {
    const n = ++seq.current;
    return api.sshKeys.list().then(
      (v) => { if (n === seq.current) setL({ s: 'ok', v }); },
      (e: unknown) => { if (n === seq.current) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load keys' }); },
    );
  };
  useEffect(() => {
    void refresh();
    // seq is a monotonic request counter, not a DOM ref — bumping the LATEST value on unmount is the point
    // (invalidate in-flight responses), so the "copy ref to a local" advice does not apply here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { seq.current++; };
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading SSH keys" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load SSH keys">{l.m}</Alert>;
  const v = l.v;

  const confirmRemove = async () => {
    if (!pending || removing) return;
    setRemoving(true); setRemoveError(null);
    try {
      await api.sshKeys.remove(pending.id, pending.scope);
      setPending(null);
      await refresh();
    } catch (e: unknown) {
      // honest failure: the modal stays open with the reason — no silent close over a key that still exists
      setRemoveError(e instanceof Error ? e.message : 'could not remove the key');
    } finally {
      setRemoving(false);
    }
  };

  const startRemove = (k: SavedSshKeyV1) => { setRemoveError(null); setVerifying(null); setPending(k); };
  const startVerify = (k: SavedSshKeyV1) => { setRemoveError(null); setPending(null); setVerifying(k); };
  const clearVerification = async (k: SavedSshKeyV1) => {
    try {
      await api.sshKeys.clearVerification(k.id, k.scope);
    } catch { /* a vanished key or race — the refresh below shows the truth */ }
    await refresh();
  };
  const verifyFlow = (k: SavedSshKeyV1) =>
    verifying?.id === k.id ? (
      <VerifyFlow
        k={k}
        onDone={async () => { setVerifying(null); await refresh(); }}
        onCancel={() => setVerifying(null)}
      />
    ) : null;
  const confirm = (k: SavedSshKeyV1) =>
    pending?.id === k.id ? (
      <Paper withBorder p="sm" mt={4} style={{ borderColor: 'var(--mantine-color-red-3)' }}>
        <Text size="sm" fw={600} c="red" mb={4}>Remove “{pending.label}”?</Text>
        <Text size="xs" c="dimmed">
          The key is removed from this registry, so it can no longer be picked on Create Box. It is{' '}
          <Text component="span" fw={600}>not removed from existing boxes</Text> it was added to — they keep accepting
          it. You can re-add the key at any time.
        </Text>
        {removeError && <Alert color="red" mt="xs" title="Couldn’t remove the key">{removeError}</Alert>}
        <Group gap="xs" mt="xs">
          <Button color="red" variant="light" size="xs" onClick={() => void confirmRemove()} loading={removing}>Remove key</Button>
          <Button variant="default" size="xs" onClick={() => setPending(null)} disabled={removing}>Cancel</Button>
        </Group>
      </Paper>
    ) : null;

  return (
    <SimpleGrid cols={{ base: 1, sm: 2 }}>
      <Card withBorder component="section" aria-label="My keys">
        <Text fw={600}>My keys</Text>
        <Text size="xs" c="dimmed">Personal keys only you can see — pick them on Create Box in any of your orgs.</Text>
        {v.personal.length === 0
          ? <Text size="sm" c="dimmed" mt="sm">No personal keys yet — add one to reuse it on Create Box.</Text>
          : v.personal.map((k) => (
              <div key={k.id}>
                <KeyRow k={k} onRemove={() => startRemove(k)} onVerify={() => startVerify(k)} onClearVerification={() => void clearVerification(k)} />
                {verifyFlow(k)}
                {confirm(k)}
              </div>
            ))}
        <AddKeyForm scope="user" onSaved={refresh} />
      </Card>

      <Card withBorder component="section" aria-label="Organization keys">
        <Text fw={600}>Organization keys</Text>
        <Text size="xs" c="dimmed">Shared keys any member may pick on Create Box.</Text>
        {v.org.length === 0
          ? <Text size="sm" c="dimmed" mt="sm">No shared org keys yet.</Text>
          : v.org.map((k) => (
              <div key={k.id}>
                <KeyRow
                  k={k}
                  onRemove={v.canManageOrg ? () => startRemove(k) : undefined}
                  onVerify={v.canManageOrg ? () => startVerify(k) : undefined}
                  onClearVerification={v.canManageOrg ? () => void clearVerification(k) : undefined}
                />
                {verifyFlow(k)}
                {confirm(k)}
              </div>
            ))}
        {v.canManageOrg
          ? <AddKeyForm scope="org" onSaved={refresh} />
          : <Text size="xs" c="dimmed" mt="sm">Adding or removing shared keys needs an org-admin.</Text>}
      </Card>
    </SimpleGrid>
  );
}

function KeyRow({ k, onRemove, onVerify, onClearVerification }: {
  k: SavedSshKeyV1;
  onRemove?: () => void;
  onVerify?: () => void;
  onClearVerification?: () => void;
}) {
  const v = k.verification;
  return (
    <Group justify="space-between" wrap="nowrap" mt="sm" align="flex-start">
      <Stack gap={0} style={{ minWidth: 0 }}>
        <Text size="sm" fw={600}>{k.label}</Text>
        <Text size="xs" c="dimmed" ff="monospace" truncate title={k.fingerprint}>{k.fingerprint}</Text>
        <Text size="xs" c="dimmed">Added {new Date(k.createdAt).toLocaleDateString()}</Text>
        {v && (
          <Group gap={6} mt={2}>
            {/* The badge claims ONLY its evidence: possession proven at t — never "can connect to a box". */}
            <Badge
              size="sm" variant="light" color="teal"
              title={`Verification submitted by ${v.verifiedBy.displayNameSnapshot} at ${new Date(v.verifiedAt).toLocaleString()}`}
            >
              Possession verified {new Date(v.verifiedAt).toLocaleDateString()}
            </Badge>
            {onClearVerification && (
              <Button size="compact-xs" variant="subtle" color="gray" onClick={onClearVerification}
                aria-label={`Clear verification of ${k.label}`}>
                Clear
              </Button>
            )}
          </Group>
        )}
      </Stack>
      <Group gap={4} wrap="nowrap">
        {!v && onVerify && (
          <Button size="compact-xs" variant="subtle" onClick={onVerify} aria-label={`Verify ${k.label}`}>
            Verify…
          </Button>
        )}
        {onRemove && (
          <Button size="compact-xs" variant="subtle" color="red" onClick={onRemove} aria-label={`Remove ${k.label}`}>
            Remove
          </Button>
        )}
      </Group>
    </Group>
  );
}

/** Map the API's verify error codes to user-actionable sentences (design rev 6 taxonomy). */
function friendlyVerifyError(e: unknown): string {
  const m = e instanceof Error ? e.message : '';
  if (m.includes('expired-or-used')) return 'The challenge expired or was already used — start again.';
  if (m.includes('signature-mismatch')) {
    // The diagnosable variant carries BOTH public-key fingerprints ("…different key (SHA256:…) — this saved
    // key is SHA256:…") — show it verbatim; that evidence is exactly what a "but my keys match!" user needs.
    return m.includes('different key') ? m.replace(/^signature-mismatch:\s*/, '') : 'That signature was not made by this key.';
  }
  if (m.includes('malformed-signature')) return 'That does not look like a complete SSH signature block.';
  if (m.includes('unsupported-key-type')) return 'This key type cannot be verified.';
  return m || 'Verification failed — please retry.';
}

/** Default private-key paths per OS — the SAME dedicated file the how-to guide creates. */
const VERIFY_DEFAULT_PATH: Record<string, string> = {
  macOS: '~/.ssh/id_ed25519_idlezero',
  Linux: '~/.ssh/id_ed25519_idlezero',
  Windows: '$env:USERPROFILE\\.ssh\\id_ed25519_idlezero',
};

/**
 * Compose the signing command(s) CLIENT-SIDE from the shell-safe payload token + the user's OWN key path
 * (the server cannot know where the private key lives — a hardcoded `-f ~/.ssh/id_ed25519` sent a real
 * owner into "No such file or directory"). Windows uses `Set-Content -NoNewline` + file-mode signing
 * because PowerShell has no printf and `echo` would append a newline and CORRUPT the signed bytes.
 *
 * Shell-safety of the PATH argument (codex 2026-07-19, both EMPIRICALLY verified):
 *  - Unix: a fully single-quoted `'~/...'` does NOT tilde-expand and ssh-keygen fails — so a leading `~/`
 *    is emitted OUTSIDE the quotes (`~/'rest'`, tilde expands, rest stays literal); other paths are fully
 *    single-quoted. Single quotes in the path are rejected before composing.
 *  - PowerShell: `$()`/backticks EVALUATE inside double quotes — user paths are therefore emitted as
 *    PS-LITERAL single-quoted strings (nothing evaluates); ONLY our own constant `$env:USERPROFILE\`
 *    prefix is emitted in double quotes (safe by construction, needed for expansion).
 */
function verifyCommands(os: string, keyPath: string, payloadToken: string): string[] {
  if (os === 'Windows') {
    // Double quotes ONLY for the EXACT app-owned default (codex round-2: a user-edited "$env:USERPROFILE\…"
    // suffix in double quotes would evaluate $()/backticks). Every edited path is a PS-literal single-quoted
    // string — nothing evaluates; the validator refuses $/backtick in edited Windows paths so a user is never
    // silently pointed at a literal '$env:…' file name that does not exist.
    const f = keyPath === VERIFY_DEFAULT_PATH.Windows ? `"${keyPath}"` : `'${keyPath}'`;
    return [
      `Set-Content -NoNewline -Path "$env:TEMP\\idlezero-challenge.txt" -Value '${payloadToken}'`,
      `ssh-keygen -Y sign -f ${f} -n ${SSH_POSSESSION_NAMESPACE} "$env:TEMP\\idlezero-challenge.txt"`,
      `Get-Content "$env:TEMP\\idlezero-challenge.txt.sig"`,
    ];
  }
  const f = keyPath.startsWith('~/')
    ? `~/'${keyPath.slice(2)}'` // tilde OUTSIDE the quotes so the shell expands it; the rest stays literal
    : `'${keyPath}'`;
  return [`printf %s '${payloadToken}' | ssh-keygen -Y sign -f ${f} -n ${SSH_POSSESSION_NAMESPACE} -`];
}

/**
 * The inline possession-verify flow: fetch a challenge, compose the exact per-OS copyable command(s) from
 * the user's own private-key path, accept the pasted `-----BEGIN SSH SIGNATURE-----` block. A failed
 * signature does NOT consume the challenge — the user can fix the paste and retry until the 5-minute expiry.
 */
function VerifyFlow({ k, onDone, onCancel }: { k: SavedSshKeyV1; onDone: () => Promise<void> | void; onCancel: () => void }) {
  const [ch, setCh] = useState<SshVerifyChallengeV1 | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sig, setSig] = useState('');
  const [busy, setBusy] = useState(false);
  const [os, setOs] = useState('macOS');
  const [keyPath, setKeyPath] = useState(VERIFY_DEFAULT_PATH.macOS);
  const [pathTouched, setPathTouched] = useState(false);

  useEffect(() => {
    let alive = true;
    api.sshKeys.verifyChallenge(k.id, k.scope).then(
      (c) => { if (alive) setCh(c); },
      (e: unknown) => { if (alive) setErr(friendlyVerifyError(e)); },
    );
    return () => { alive = false; };
  }, [k.id, k.scope]);

  // Quote characters would break out of the quoted -f argument — name it, never compose a broken command.
  // Edited Windows paths are PS-literals, so PowerShell would NOT expand $/backtick — refuse them with a
  // pointer to a literal path instead of composing a command that targets a wrong literal file name.
  const pathErr = /['"]/.test(keyPath)
    ? 'the key path cannot contain quote characters'
    : os === 'Windows' && keyPath !== VERIFY_DEFAULT_PATH.Windows && /[`$]/.test(keyPath)
      ? 'use a literal path (e.g. C:\\Users\\you\\.ssh\\id_ed25519_idlezero) — PowerShell variables are not expanded here'
      : null;
  const switchOs = (next: string) => {
    setOs(next);
    if (!pathTouched) setKeyPath(VERIFY_DEFAULT_PATH[next]); // an untouched default follows the OS
  };

  const submit = async () => {
    if (!ch || busy || !sig.trim()) return;
    setBusy(true); setErr(null);
    try {
      await api.sshKeys.verify(k.id, k.scope, { challengeId: ch.challengeId, signature: sig.trim() });
      await onDone();
    } catch (e: unknown) {
      setErr(friendlyVerifyError(e)); // challenge kept on a bad signature — retry until expiry
    } finally {
      setBusy(false);
    }
  };

  const cmds = ch && !pathErr ? verifyCommands(os, keyPath, ch.payloadToken) : [];
  return (
    <Paper withBorder p="sm" mt={4}>
      <Text size="sm" fw={600} mb={4}>Verify possession of “{k.label}”</Text>
      {!ch && !err && <Group justify="center" p="sm"><Loader size="xs" aria-label="Requesting challenge" /></Group>}
      {ch && (
        <Stack gap="xs">
          <SegmentedControl size="xs" data={['macOS', 'Linux', 'Windows']} value={os} onChange={switchOs} aria-label="Operating system" />
          <TextInput
            label="Private key path" size="xs" value={keyPath} error={pathErr}
            onChange={(e) => { setPathTouched(true); setKeyPath(e.currentTarget.value); }}
            description="Must point at the PRIVATE key that matches this saved key. Created it with the guide above? The default is already right. A key made with an older guide is named id_ed25519_spotctl."
            styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
          />
          <Text size="xs" c="dimmed">
            1 · Run {cmds.length > 1 ? 'these, in order,' : 'this'} on the machine that holds the private key.
            The challenge expires at {new Date(ch.expiresAt).toLocaleTimeString()}.
          </Text>
          {cmds.map((cmd) => (
            <Group key={cmd} gap="xs" wrap="nowrap" align="flex-start">
              <Code block style={{ flex: 1, overflowX: 'auto', whiteSpace: 'pre' }}>{cmd}</Code>
              <CopyButton value={cmd}>
                {({ copied, copy }) => (
                  <Button size="compact-xs" variant="light" onClick={copy} aria-label={`Copy command: ${cmd.slice(0, 30)}`}>
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                )}
              </CopyButton>
            </Group>
          ))}
          <Textarea
            label="2 · Paste the whole signature block it prints"
            placeholder={'-----BEGIN SSH SIGNATURE-----\n…\n-----END SSH SIGNATURE-----'}
            value={sig} onChange={(e) => setSig(e.currentTarget.value)} size="xs" autosize minRows={3}
            styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
          />
          <Group gap="xs">
            <Button size="xs" onClick={() => void submit()} loading={busy} disabled={!sig.trim()}>Submit signature</Button>
            <Button size="xs" variant="default" onClick={onCancel} disabled={busy}>Cancel</Button>
          </Group>
        </Stack>
      )}
      {err && <Text size="xs" c="red" role="alert" mt={4}>{err}</Text>}
      {!ch && err && <Button size="xs" variant="default" mt={4} onClick={onCancel}>Close</Button>}
    </Paper>
  );
}

/** Inline add form (collapsed behind an "Add key" button — low density). Shared §4.8 grammar validators. */
function AddKeyForm({ scope, onSaved }: { scope: SshKeyScopeV1; onSaved: () => Promise<void> | void }) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [pub, setPub] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const labelErr = label ? sshKeyLabelError(label) : null;
  const keyErr = pub.trim() ? sshPublicKeyError(pub) : null;
  const canSave = label.trim().length > 0 && !labelErr && pub.trim().length > 0 && !keyErr;

  if (!open) return <Button size="xs" variant="light" mt="sm" onClick={() => setOpen(true)}>Add key</Button>;

  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true); setError(null);
    try {
      await api.sshKeys.save({ scope, label: label.trim(), publicKey: pub.trim() });
      setOpen(false); setLabel(''); setPub('');
      await onSaved();
    } catch (e: unknown) {
      // the form is kept for retry — an honest failure, no false success
      setError(e instanceof Error ? e.message : 'could not save the key');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack gap="xs" mt="sm">
      <TextInput label="Label" placeholder="e.g. laptop" value={label} error={labelErr}
        onChange={(e) => setLabel(e.currentTarget.value)} size="xs" />
      <Textarea label="Public key" placeholder="ssh-ed25519 AAAA…" value={pub} error={keyErr}
        onChange={(e) => setPub(e.currentTarget.value)} size="xs" autosize minRows={2}
        styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }} />
      <SshKeyHowTo />
      <Group gap="xs">
        <Button size="xs" onClick={() => void save()} loading={saving} disabled={!canSave}>Save key</Button>
        <Button size="xs" variant="default" onClick={() => { setOpen(false); setError(null); }} disabled={saving}>Cancel</Button>
      </Group>
      {error && <Text size="xs" c="red" role="alert">{error}</Text>}
    </Stack>
  );
}

/** One copyable command row (same Code+CopyButton pattern as the verify flow). */
function CmdRow({ cmd }: { cmd: string }) {
  return (
    <Group gap="xs" wrap="nowrap" align="flex-start">
      <Code block style={{ flex: 1, overflowX: 'auto', whiteSpace: 'pre' }}>{cmd}</Code>
      <CopyButton value={cmd}>
        {({ copied, copy }) => (
          <Button size="compact-xs" variant="light" onClick={copy} aria-label={`Copy command: ${cmd.slice(0, 30)}`}>
            {copied ? 'Copied' : 'Copy'}
          </Button>
        )}
      </CopyButton>
    </Group>
  );
}

/**
 * Per-OS steps. The generate command uses a DEDICATED file name (`id_ed25519_idlezero`) so it cannot touch a
 * default key, AND an existence guard over BOTH output paths (the private file and its .pub — ssh-keygen
 * O_TRUNCs the .pub even when only it exists) grouped so the guard runs only after a successful mkdir
 * (codex R1-B1 + R2-B1 + R3-B1/B2 — `a && { b || c; }`, never `a && b || c`). Step 2 prints exactly that file.
 */
const HOWTO: Record<string, { intro: string; gen: string; show: string; note: string }> = {
  macOS: {
    intro: 'Open Terminal and run (a passphrase is optional):',
    gen: 'mkdir -p ~/.ssh && { [ -e ~/.ssh/id_ed25519_idlezero ] || [ -e ~/.ssh/id_ed25519_idlezero.pub ] || ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_idlezero -C "you@example.com"; }',
    show: 'cat ~/.ssh/id_ed25519_idlezero.pub',
    note: 'Safe to re-run: it skips generation if either key file already exists — nothing is ever overwritten. Already have a key? Paste your existing ~/.ssh/id_ed25519.pub instead — no need to create another. Copy the whole single line starting with ssh-ed25519.',
  },
  Linux: {
    intro: 'Open your terminal and run (a passphrase is optional):',
    gen: 'mkdir -p ~/.ssh && { [ -e ~/.ssh/id_ed25519_idlezero ] || [ -e ~/.ssh/id_ed25519_idlezero.pub ] || ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_idlezero -C "you@example.com"; }',
    show: 'cat ~/.ssh/id_ed25519_idlezero.pub',
    note: 'Safe to re-run: it skips generation if either key file already exists — nothing is ever overwritten. Already have a key? Paste your existing ~/.ssh/id_ed25519.pub instead — no need to create another. Copy the whole single line starting with ssh-ed25519.',
  },
  Windows: {
    intro: 'Open PowerShell and run (if ssh-keygen is not found, first install the OpenSSH Client: Settings → System → Optional features → add "OpenSSH Client"):',
    gen: 'mkdir "$env:USERPROFILE\\.ssh" -Force | Out-Null; if (!(Test-Path "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero") -and !(Test-Path "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero.pub")) { ssh-keygen -t ed25519 -f "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero" -C "you@example.com" }',
    show: 'type "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero.pub"',
    note: 'Safe to re-run: it skips generation if either key file already exists — nothing is ever overwritten (a passphrase is optional). Copy the whole single line. PuTTY users: in PuTTYgen pick Ed25519 and copy the one-line "public key for pasting into OpenSSH" text box — not the saved .ppk file.',
  },
};

/**
 * "How do I create an SSH key?" — collapsed guidance beside the paste field (§4.7: help lives on the step
 * whose job it serves). ACCESSIBLE disclosure (codex R1-B2, W3C disclosure pattern): ONE persistent toggle
 * carrying aria-expanded + aria-controls — it never unmounts, so focus is never lost on open/close. The
 * safety rule is shared: only the PUBLIC (.pub) key is ever pasted here.
 */
function SshKeyHowTo() {
  const [open, setOpen] = useState(false);
  const [os, setOs] = useState('macOS');
  const panelId = useId();
  const s = HOWTO[os];
  return (
    <div>
      <Button
        size="compact-xs" variant="subtle" onClick={() => setOpen((o) => !o)}
        aria-expanded={open} aria-controls={panelId}
      >
        How do I create an SSH key?
      </Button>
      {open && (
        <Paper withBorder p="sm" id={panelId} mt={4}>
          <SegmentedControl size="xs" data={Object.keys(HOWTO)} value={os} onChange={setOs} aria-label="Operating system" mb="xs" />
          <Stack gap="xs">
            <Text size="xs" c="dimmed">1 · {s.intro}</Text>
            <CmdRow cmd={s.gen} />
            <Text size="xs" c="dimmed">2 · Show the public key and copy it:</Text>
            <CmdRow cmd={s.show} />
            <Text size="xs" c="dimmed">{s.note}</Text>
            <Text size="xs" fw={600}>
              Paste only the PUBLIC key (the .pub line starting with ssh-ed25519). The private key stays on your
              machine — never paste it here.
            </Text>
          </Stack>
        </Paper>
      )}
    </div>
  );
}
