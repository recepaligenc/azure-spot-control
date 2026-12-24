import { useState, type FormEvent } from 'react';
import { Alert, Anchor, Button, List, PasswordInput, Stack, Text, TextInput } from '@mantine/core';
import { IconCheck, IconX } from '../icons';
import { api, ApiError } from '../api';
import { maskedChange, USERNAME_MASK } from '../ui-model/masked-input';

const rules = [
  { ok: (p: string) => p.length >= 12, label: 'At least 12 characters' },
  { ok: (p: string) => /[A-Za-z]/.test(p), label: 'Contains a letter' },
  { ok: (p: string) => /[0-9]/.test(p), label: 'Contains a digit' },
];

/** Self-serve sign-up. On success the user is told to sign in (registration does not auto-login). */
export function Register({ onRegistered, onCancel }: { onRegistered: (username: string) => void; onCancel: () => void }) {
  const [username, setUsername] = useState('');
  const [usernameHint, setUsernameHint] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pwOk = rules.every((r) => r.ok(password));
  const canSubmit = username.trim().length >= 3 && pwOk;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.register(username.trim(), password);
      onRegistered(username.trim());
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setError('That username is already taken.');
      else if (err instanceof ApiError && err.status === 429) setError('Too many sign-ups from your network — try again later.');
      else setError(err instanceof ApiError ? err.message : 'Sign-up failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={onSubmit}>
      <Stack gap="sm">
        <Text c="dimmed" size="sm">Create your account — you’ll get a free workspace to start.</Text>
        {/* §4.8 CHARSET tier: filter as typed + NAME the allowed set (mirror of the API @Matches
            grammar) + report a lossy paste — never silently submit a mutated username. */}
        <TextInput label="Username" autoComplete="username" value={username} description="3–64 characters: letters, digits, . _ @ + -"
          error={usernameHint ?? undefined} inputWrapperOrder={['label', 'input', 'description', 'error']}
          onChange={maskedChange(USERNAME_MASK, username, setUsername, {
            onLossyPaste: (info) => setUsernameHint(info
              ? info.pastedContent > info.required
                ? `Pasted text is longer than a username (max ${info.required} characters) — the extra was cut.`
                : `Pasted text contained ${info.dropped} character(s) a username can't include — they were removed.`
              : null),
          })} autoFocus required />
        <PasswordInput label="Password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} required />
        <List size="xs" spacing={2}>
          {rules.map((r) => {
            const ok = r.ok(password);
            return (
              <List.Item key={r.label} icon={ok ? <IconCheck size={12} color="green" /> : <IconX size={12} color="gray" />}>
                <Text size="xs" c={ok ? 'green' : 'dimmed'}>{r.label}</Text>
              </List.Item>
            );
          })}
        </List>
        {error && <Alert color="red" variant="light" role="alert" py="xs">{error}</Alert>}
        <Button type="submit" loading={busy} disabled={!canSubmit} fullWidth>Create account</Button>
        <Text size="xs" ta="center">
          Already have an account? <Anchor component="button" type="button" size="xs" onClick={onCancel}>Sign in</Anchor>
        </Text>
      </Stack>
    </form>
  );
}
