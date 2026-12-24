import { useState } from 'react';
import { Badge, Group, Menu, Text, UnstyledButton } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconChevronDown, IconLogout, IconUserCircle } from '../icons';
import { useAuth } from '../auth';

/**
 * The signed-in user's identity + the SIGN-OUT affordance, in the app-shell header.
 *
 * Before this existed there was NO way to log out from the UI — `useAuth().logout` was wired but no control
 * called it. Sign-out routes through the same `logout()` (gateway → Keycloak SSO logout + query-cache purge,
 * or the legacy API logout). The menu is keyboard-operable and every control carries an accessible name (§4.5).
 */
export function UserMenu() {
  const { user, logout } = useAuth();
  const [busy, setBusy] = useState(false);
  if (!user) return null;

  const signOut = async () => {
    setBusy(true);
    try {
      await logout();
      // success: gateway logout navigates away; the legacy/no-endSessionUrl path clears state in the auth ctx.
    } catch {
      // The server-side logout did NOT complete (bad CSRF / 5xx / offline) — the session is still valid, so we
      // must NOT look signed-out. Tell the user it failed instead of leaving a false "signed out" state.
      notifications.show({
        color: 'red',
        title: 'Sign out failed',
        message: 'Your session is still active. Check your connection and try again.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Menu shadow="md" width={220} position="bottom-end" withinPortal>
      <Menu.Target>
        <UnstyledButton
          aria-label={`Account menu for ${user.username}`}
          style={{ borderRadius: 6, padding: '4px 8px' }}
        >
          <Group gap={6} wrap="nowrap">
            <IconUserCircle size={20} aria-hidden />
            {/* Narrower on a phone so a long name cannot push the blue header past 400px (wave-1 eyes-on, 2026-12-05);
                the full name stays in the aria-label and the open menu. */}
            <Text size="sm" fw={600} maw={{ base: 80, sm: 140 }} truncate>
              {user.username}
            </Text>
            <IconChevronDown size={14} aria-hidden />
          </Group>
        </UnstyledButton>
      </Menu.Target>

      <Menu.Dropdown>
        <Menu.Label>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Text size="sm" fw={600} truncate>
              {user.username}
            </Text>
            {/*
              `user.role` is the PLATFORM role ('admin' | 'operator'), not the role in the workspace. Printed as-is it
              labelled every ordinary customer "operator" — true of the platform, and misleading to them (same-model
              falsification T12, 2026-09-22). Only the one role that means something to its holder is shown.
            */}
            {user.role === 'admin' ? (
              <Badge size="xs" variant="light">
                platform admin
              </Badge>
            ) : null}
          </Group>
        </Menu.Label>
        <Menu.Divider />
        <Menu.Item
          color="red"
          disabled={busy}
          leftSection={<IconLogout size={16} aria-hidden />}
          onClick={signOut}
        >
          {busy ? 'Signing out…' : 'Sign out'}
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
