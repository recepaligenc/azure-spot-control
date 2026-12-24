import { useState, type FormEvent } from 'react';
import { Alert, Button, Card, Center, Loader, PasswordInput, PinInput, Stack, Text, ThemeIcon, TextInput, Title } from '@mantine/core';
import { IconServer2, IconLock, IconMail, IconShieldLock } from '../icons';
import { useAuth, TwoFactorRequiredError } from '../auth';
import { maskedChange, USERNAME_MASK } from '../ui-model/masked-input';
import { Register } from './Register';
import { signInErrorMessage } from './login-errors';

type Mode = 'login' | 'register' | 'twofactor';

export function Login() {
  const { login, verifyTwoFactor, ssoAvailable, ssoLogin, ssoState: probed, retrySso } = useAuth();
  const ssoState = probed ?? (ssoAvailable ? 'available' : 'none');
  const [mode, setMode] = useState<Mode>('login');
  const [username, setUsername] = useState('');
  const [usernameHint, setUsernameHint] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onLogin = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await login(username.trim() || 'admin', password);
    } catch (err) {
      if (err instanceof TwoFactorRequiredError) {
        setInfo('We emailed you a 6-digit code.');
        setMode('twofactor');
      } else {
        setError(signInErrorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const onVerify = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await verifyTwoFactor?.(code);
    } catch (err) {
      setError((err as { status?: unknown } | null)?.status === 401 ? 'Incorrect or expired code' : signInErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100vh">
      <Card withBorder radius="lg" padding="xl" w={380} maw="92vw">
        <Stack align="center" gap="xs" mb="md">
          <ThemeIcon size={46} radius="md" variant="gradient" gradient={{ from: 'brand.6', to: 'brand.8' }}>
            <IconServer2 size={24} aria-hidden />
          </ThemeIcon>
          <Title order={3}>Azure Spot Control</Title>
          <Text c="dimmed" size="sm">
            {mode === 'register' ? 'Create your account' : mode === 'twofactor' ? 'Two-factor verification' : 'Sign in to manage your machines'}
          </Text>
        </Stack>

        {ssoState === 'checking' ? (
          /* A gateway build never flashes the local form while the probe runs: that form cannot sign anyone in here. */
          <Stack gap="xs" align="center" role="status" aria-live="polite">
            <Loader size="sm" aria-hidden />
            <Text size="sm" c="dimmed">Connecting to the sign-in service…</Text>
          </Stack>
        ) : ssoState === 'unreachable' ? (
          /* UI-F-004: users live in Keycloak, so the local form would only produce "Invalid credentials". Say what is
             wrong instead, and the two things a person can do about it. */
          <Stack gap="sm">
            <Alert color="orange" variant="light" role="alert" title="Sign-in service not reachable">
              The sign-in service could not be reached from this address ({window.location.host}). If you opened the app
              through a bookmark or a direct address, open it at its usual web address instead; otherwise the service may be
              restarting — try again in a moment.
            </Alert>
            <Button fullWidth variant="light" onClick={() => retrySso?.()}>Try again</Button>
          </Stack>
        ) : ssoState === 'available' ? (
          /* SSO-ONLY (owner rule 2026-07-07): user management lives ENTIRELY in Keycloak — no local form, no
             local register. The button hands off to the gateway's OIDC login (the themed, app-branded page). */
          <Stack gap="sm">
            <Button fullWidth leftSection={<IconShieldLock size={16} aria-hidden />} onClick={ssoLogin}>
              Sign in
            </Button>
            <Text size="xs" ta="center" c="dimmed">
              You will sign in on our secure sign-in page — accounts are created there too.
            </Text>
          </Stack>
        ) : mode === 'register' ? (
          <Register
            onCancel={() => { setMode('login'); setError(null); }}
            onRegistered={(u) => { setUsername(u); setMode('login'); setInfo('Account created — sign in to continue.'); }}
          />
        ) : mode === 'twofactor' ? (
          <form onSubmit={onVerify}>
            <Stack gap="sm" align="center">
              <IconMail size={28} aria-hidden />
              {info && <Alert color="blue" variant="light" py="xs" w="100%">{info}</Alert>}
              <PinInput length={6} type="number" oneTimeCode value={code} onChange={setCode} aria-label="One-time code" />
              {error && <Alert color="red" variant="light" role="alert" py="xs" w="100%">{error}</Alert>}
              <Button type="submit" loading={busy} disabled={code.length < 6} fullWidth>Verify</Button>
              <Button variant="subtle" size="xs" onClick={() => { setMode('login'); setCode(''); setError(null); }}>Back</Button>
            </Stack>
          </form>
        ) : (
          <form onSubmit={onLogin}>
            <Stack gap="sm">
              {/* §4.8 CHARSET tier: impossible username characters are filtered as typed (mirror of the
                  register grammar), the allowed set is NAMED, and a lossy paste is reported — not silent. */}
              <TextInput label="Username" autoComplete="username" value={username} description="Letters, digits, . _ @ + -"
                error={usernameHint ?? undefined} inputWrapperOrder={['label', 'input', 'description', 'error']}
                onChange={maskedChange(USERNAME_MASK, username, setUsername, {
                  onLossyPaste: (info) => setUsernameHint(info
                    ? info.pastedContent > info.required
                      ? `Pasted text is longer than a username (max ${info.required} characters) — the extra was cut.`
                      : `Pasted text contained ${info.dropped} character(s) a username can't include — they were removed.`
                    : null),
                })} autoFocus />
              <PasswordInput label="Password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} required />
              {info && <Alert color="blue" variant="light" py="xs">{info}</Alert>}
              {error && <Alert color="red" variant="light" role="alert" py="xs">{error}</Alert>}
              <Button type="submit" loading={busy} fullWidth>Sign in</Button>
              <Text size="xs" ta="center" c="dimmed">
                New here?{' '}
                <Button variant="transparent" size="compact-xs" px={2} onClick={() => { setMode('register'); setError(null); setInfo(null); }}>Create an account</Button>
              </Text>
            </Stack>
          </form>
        )}

        <Text c="dimmed" size="xs" ta="center" mt="lg">
          <IconLock size={12} style={{ verticalAlign: 'middle' }} aria-hidden /> Session cookie only
        </Text>
      </Card>
    </Center>
  );
}
