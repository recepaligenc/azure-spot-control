import { lazy, Suspense, useEffect } from 'react';
import { hasCreateDraft } from './lib/createDraft';
import { Anchor, Center, Loader, Stack, Text, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useQuery } from '@tanstack/react-query';
import { PLAN_CATALOG_V1, type PlanTierV1 } from '@idlezero/contracts';
import { AuthProvider, useAuth } from './auth';
import { api } from './api';

// Dev-only mock switcher from the @idlezero/web-mock package. The lazy import lives
// INSIDE the __MOCK__ (build-time literal) branch, so in a production build the
// dead branch — and the @idlezero/web-mock chunk — is dead-code-eliminated entirely.
const MockBar = __MOCK__ ? lazy(() => import('@idlezero/web-mock').then((m) => ({ default: m.MockBar }))) : null;
import { Login } from './pages/Login';
import { SaasShell } from './components/SaasShell';
import { debugLog } from './lib/debug';

// The Express hand-off page opens only from the link a customer's administrator follows, never inside the app, so it is
// loaded on that visit and kept out of the startup bundle (UI-F-002, the QLT-P2-002 startup budget).
const ExpressHandoffPage = lazy(() => {
  debugLog('app.express-handoff.load');
  return import('./components/ExpressHandoffPage').then((m) => ({ default: m.ExpressHandoffPage }));
});

function Shell() {
  const { user, ready } = useAuth();

  /**
   * Returning from Stripe Checkout (`success_url` carries `?upgraded=<tier>`).
   *
   * THE URL IS NOT EVIDENCE (F10, plan/code review 2026-09-08). This used to announce "You're now on the <tier>
   * plan" the moment the parameter appeared, with ZERO entitlement reads — so a webhook still in flight showed a
   * green success over a plan that had not changed, and anyone could type the parameter and be congratulated on a
   * tier they do not have. The claim is now made only after the SERVER says so, and the tier displayed is the one
   * the server returned, never the one echoed back from the address bar.
   *
   * Entitlement is granted by the webhook (§9.4), so "not yet" is an ordinary, expected outcome and is reported
   * honestly rather than as a failure.
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const upgraded = params.get('upgraded');
    if (upgraded) {
      const id = 'subscription-confirm';
      notifications.show({
        id,
        loading: true,
        color: 'blue',
        title: 'Confirming your subscription',
        message: 'Checking your plan with the server…',
        autoClose: false,
      });
      void api.billing
        .me()
        .then((me) => {
          const label = PLAN_CATALOG_V1[me.planTier as PlanTierV1]?.label ?? me.planTier;
          // The TIER alone is not the entitlement. `planTier` is the subscription's label whatever its status,
          // and an `incomplete` subscription entitles at FREE (subscription-state.ts:41-43) — so checking the
          // tier by itself would announce "you're now on Enterprise" over an entitlement that is still Free.
          // That is the same false claim F10 removed, surviving in a narrower form. Only `active` and `trialing`
          // entitle at the plan tier; `past_due` does too but is read-only, and telling someone their plan is
          // "updated" while their payment is overdue is not the message they need.
          const entitling = me.status === 'active' || me.status === 'trialing';
          if (me.planTier === upgraded && entitling) {
            notifications.update({
              id, loading: false, color: 'green', autoClose: 5000,
              title: 'Subscription updated',
              message: `You’re now on the ${label} plan.`,
            });
          } else {
            // Payment can be complete while the entitlement webhook is still in flight. Saying "updated" here
            // would be the same false claim in a slower disguise.
            // NOT "payment received" — the client cannot know that. The only evidence it has is a URL parameter,
            // which may have been typed, forged or bookmarked, so asserting a payment here would be the very
            // thing this fix removed one line up (F10-2). Say what is true: the plan has not changed yet.
            notifications.update({
              id, loading: false, color: 'yellow', autoClose: false,
              title: 'Your plan hasn’t changed yet',
              message: `You’re on the ${label} plan right now${me.status && me.status !== 'active' ? ` (status: ${me.status})` : ''}. If you have just paid, this updates once your provider confirms it — reload in a moment.`,
            });
          }
        })
        .catch(() => {
          notifications.update({
            id, loading: false, color: 'yellow', autoClose: false,
            title: 'We could not confirm your plan',
            message: 'Your payment may still have gone through. Open Billing to see your current plan.',
          });
        });
      if (hasCreateDraft()) {
        // the 402→upgrade detour often started on Create (codex: the REAL Stripe round trip remounts the app,
        // so the in-component Billing banner never fires) — offer the way back to the preserved draft here
        notifications.show({
          color: 'blue',
          title: 'Your box draft is waiting',
          autoClose: false,
          message: (
            <Anchor
              size="sm"
              onClick={() => {
                window.history.pushState({}, '', '/create');
                window.dispatchEvent(new PopStateEvent('popstate')); // SaasShell routes on popstate
              }}
            >
              Continue creating your box
            </Anchor>
          ),
        });
      }
      // delete ONLY our param — ?view= (and anything else) must survive, or the next refresh goes home (codex)
      const url = new URL(window.location.href);
      url.searchParams.delete('upgraded');
      window.history.replaceState({}, '', url);
    }
  }, []);

  // The SaaS UI's authority is the ACTIVE-ORG role (multitenant) — NOT the legacy session role. Tenant authz is
  // enforced server-side by OrgRolesGuard on the org-context role, so the nav/visibility MUST derive from the same
  // source (codex). Fetch /orgs/context and drive the shell from ctx.role; an authed user with no membership gets a
  // sane "no organization" state (no crash, no leak), not the admin UI.
  // Key by the current user identity so a different same-tab user (after logout→login) can NEVER render from the
  // previous user's cached org role (codex: stale-admin leak). Combined with the logout cache-clear in auth.tsx.
  const orgCtx = useQuery({ queryKey: ['orgContext', user?.username], queryFn: () => api.orgContext(), enabled: !!user, retry: false });

  if (!ready) return <Center mih="100vh"><Loader /></Center>;
  if (!user) return <Login />;
  if (orgCtx.isLoading) return <Center mih="100vh"><Loader /></Center>;
  if (orgCtx.isError || !orgCtx.data) {
    return (
      <Center mih="100vh">
        <Stack align="center" gap="xs" maw={420} ta="center" p="md">
          <Title order={3}>No organization</Title>
          <Text c="dimmed" size="sm">
            Your account isn’t a member of any organization yet. Ask an organization admin to invite you.
          </Text>
        </Stack>
      </Center>
    );
  }

  // The multi-tenant SaaS shell IS the app (SaaS-default — PLAN-SAAS LAUNCH PLAN v2 / L1). The role-dynamic sidebar
  // adapts to the ACTIVE-ORG role (normalizeRole fail-safes unknown → auditor). No `?saas=1` flag; legacy retired (L4).
  // platformAdmin follows the GLOBAL platform role from the session (/auth/me users.role) — a customer
  // org's org-admin never qualifies. The server re-checks on every platform route (§5.2); this only gates nav.
  return <SaasShell key={orgCtx.data.orgId} role={orgCtx.data.role} platformAdmin={user?.role === 'admin'} />;
}

export function App() {
  if (window.location.pathname === '/express-handoff') {
    return <Suspense fallback={<Center mih="100vh"><Loader /></Center>}><ExpressHandoffPage /></Suspense>;
  }
  return (
    <AuthProvider>
      {MockBar ? (
        <Suspense fallback={null}>
          <MockBar />
        </Suspense>
      ) : null}
      <Shell />
    </AuthProvider>
  );
}
