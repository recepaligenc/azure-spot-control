import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { AuthContext } from '../auth';
import { UserMenu } from './UserMenu';

type Auth = React.ComponentProps<typeof AuthContext.Provider>['value'];

function renderMenu(over: Partial<Auth> = {}) {
  const logout = vi.fn().mockResolvedValue(undefined);
  const value = {
    user: { username: 'alice', role: 'admin' },
    ready: true,
    login: async () => {},
    logout,
    ssoAvailable: false,
    ssoLogin: () => {},
    ...over,
  } as Auth;
  render(
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <AuthContext.Provider value={value}>
        <UserMenu />
      </AuthContext.Provider>
    </MantineProvider>,
  );
  return { logout };
}

describe('UserMenu', () => {
  it('shows the signed-in username with an accessible trigger name', () => {
    renderMenu();
    // username visible in the header trigger
    expect(screen.getAllByText('alice').length).toBeGreaterThan(0);
    // the trigger is a button reachable by its accessible name (§4.5)
    expect(screen.getByRole('button', { name: 'Account menu for alice' })).toBeInTheDocument();
  });

  it('renders nothing when no user is signed in (logged-out state)', () => {
    renderMenu({ user: null });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens the menu and SIGN OUT calls logout()', async () => {
    const user = userEvent.setup();
    const { logout } = renderMenu();
    await user.click(screen.getByRole('button', { name: 'Account menu for alice' }));
    const signOut = await screen.findByText('Sign out');
    await user.click(signOut);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('a FAILED sign-out shows an error and never fakes a signed-out state (codex Med)', async () => {
    const user = userEvent.setup();
    const showSpy = vi.spyOn(notifications, 'show').mockImplementation(() => '');
    const logout = vi.fn().mockRejectedValue(new Error('logout failed: 403'));
    renderMenu({ logout });
    await user.click(screen.getByRole('button', { name: 'Account menu for alice' }));
    await user.click(await screen.findByText('Sign out'));
    await waitFor(() =>
      expect(showSpy).toHaveBeenCalledWith(expect.objectContaining({ color: 'red', title: 'Sign out failed' })),
    );
    showSpy.mockRestore();
  });

  it('marks the PLATFORM admin — and does not label an ordinary user by the platform role they hold (T12)', async () => {
    const user = userEvent.setup();
    renderMenu({ user: { username: 'bob', role: 'operator' } });
    await user.click(screen.getByRole('button', { name: 'Account menu for bob' }));
    await screen.findByText('Sign out');
    expect(screen.queryByText(/operator/i)).not.toBeInTheDocument();
    expect(screen.queryByText('platform admin')).not.toBeInTheDocument(); // the badge is the admin's alone
    cleanup();
    renderMenu({ user: { username: 'alice', role: 'admin' } });
    await user.click(screen.getByRole('button', { name: 'Account menu for alice' }));
    expect(await screen.findByText('platform admin')).toBeInTheDocument();
  });
});
