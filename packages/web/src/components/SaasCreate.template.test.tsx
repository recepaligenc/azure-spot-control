import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { handle, resetMockState, setRole, setScenario, type Scenario } from '@idlezero/web-mock';
import type { BoxTemplateV1 } from '@idlezero/contracts';
import { AuthContext } from '../auth';
import { installMockFetch } from '../test-utils';
import { SaasCreate } from './SaasCreate';
import { openFullFormWhenShown } from './create/test-helpers';

// The Create form started from a template, and the journaled create — on the REAL mock handlers (the code the running
// prototype uses), so the request bodies, the refusals and the attempt answers are the design's (§3.2, §5), not a stub's.

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop';
const JOURNAL = 'idlezero.create.journal.v1';

function wrap(ui: ReactElement) {
  const auth = { user: { username: 'admin', role: 'admin' }, ready: true, login: async () => {}, logout: async () => {}, ssoAvailable: false, ssoLogin: () => {} };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <Notifications />
      <AuthContext.Provider value={auth}><QueryClientProvider client={qc}>{ui}</QueryClientProvider></AuthContext.Provider>
    </MantineProvider>
  );
}
/** Reset the mock world ONCE, then mount (a re-mount — "a reload" — must NOT reset: the journal's box lives in the mock). */
function mount(ui: ReactElement, scenario: Scenario = 'healthy') {
  resetMockState();
  setRole('admin');
  setScenario(scenario);
  handle('POST', '/billing/upgrade', { tier: 'professional' }); // the seeded org is at its plan's cap
  handle('GET', '/billing/me', undefined);
  installMockFetch();
  return render(wrap(ui));
}
const posts = () => (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit?]> } }).mock.calls
  .filter(([url, init]) => String(url).endsWith('/mt/vms') && (init?.method ?? 'GET') === 'POST')
  .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
const boxes = () => handle('GET', '/mt/vms', undefined).body as Array<{ id: string; name: string; fromTemplate?: unknown; createRequestId?: string }>;
const tpl = (id: string) => (handle('GET', `/mt/box-templates/${id}`, undefined).body) as BoxTemplateV1;
const createButton = () => screen.getByRole('button', { name: /^create box$/i });
async function startedFrom(name: string) { await screen.findByText(`Started from template ${name}`); }

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

describe('Start again — the form is filled in from the template (design §3.3 (c))', () => {
  it('fills name (first free number), settings, saved key, active hours and project; says where it came from and what a template does NOT carry', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'templates-two');
    await startedFrom('old-ci-box');
    expect(screen.getByText(/Latest Ubuntu 22\.04 image at create time — a fresh machine/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText(/box name/i)).toHaveValue('old-ci-box-2'));
    expect(await screen.findByText(/using saved key “laptop”/i)).toBeInTheDocument(); // the key REFERENCE, resolved through the caller's own list
    expect(screen.getByText(/Active hours are copied from the template: Mon–Fri 08:00–20:00 \(Europe\/London\)\./)).toBeInTheDocument();
    expect(screen.getByText(/Project “orion” is copied from the template\./)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Live (real VM)' })).toBeChecked(); // a REAL source is created for real, never as a mock
  });

  it('template > stored draft: an older draft never overrides the template\'s values', async () => {
    sessionStorage.setItem('idlezero.create.draft.v1', JSON.stringify({
      v: 1, accountId: 'ac2', name: 'draft-name', region: 'westeurope', size: 'Standard_D4as_v5', osDiskGb: 200, dataDiskGb: 0, access: 'public',
      sshSourceCidr: '9.9.9.9/32', sshPublicKey: KEY, maxPrice: -1, priority: 'spot', workload: 'serving', idle: false, savedAt: '2026-10-27T00:00:00Z',
    }));
    mount(<SaasCreate role="admin" templateId="tpl_build-box" />);
    await startedFrom('build-box');
    await waitFor(() => expect(screen.getByLabelText(/box name/i)).toHaveValue('build-box-2'));
    expect(screen.queryByText('Draft restored')).toBeNull();
    expect(screen.getByLabelText(/ssh allowed from/i)).not.toHaveValue('9.9.9.9/32'); // the draft's address is not carried over
  });
});

describe('the one-time question "Re-attach your old data disk?" (decision Q3)', () => {
  it('present, same instance, free → a labelled radio group, re-attach pre-chosen and priced as "no additional disk"', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'templates-two');
    const reattach = await screen.findByRole('radio', { name: /Re-attach old-ci-data-0 \(128 GiB\)/ });
    expect(reattach).toBeChecked();
    expect(screen.getByRole('radio', { name: /Create a new empty 128 GiB disk instead/ })).not.toBeChecked();
    expect(screen.getAllByText(/no additional cost — it already bills/).length).toBeGreaterThan(0);
    expect(screen.getByText('Re-attaching old-ci-data-0 (128 GiB) — your answer to the question at the top. No new disk is created.')).toBeInTheDocument();
  });

  it('re-attach → the create sends the kept disk, the template and a request id; the reference is consumed and the disk leaves the list', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'templates-two');
    await screen.findByRole('radio', { name: /Re-attach old-ci-data-0/ });
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    expect(await screen.findByText(/Create another/)).toBeInTheDocument();
    const sent = posts().at(-1)!;
    expect(sent).toMatchObject({
      dataDiskGb: 0, provisionMode: 'live', project: 'orion', fromTemplate: { templateId: 'tpl_old-ci', versionId: 'tv_old-ci-1' },
      schedule: { enabled: true, openUk: '08:00', closeUk: '20:00', tz: 'Europe/London' },
    });
    expect(String(sent.existingDataDiskId)).toMatch(/\/disks\/old-ci-data-0$/);
    expect(String(sent.requestId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(tpl('tpl_old-ci').reference).toMatchObject({ state: 'consumed' });
    expect(boxes().find((b) => b.name === 'old-ci-box-2')).toMatchObject({ fromTemplate: { templateId: 'tpl_old-ci' }, createRequestId: sent.requestId });
    expect(localStorage.getItem(JOURNAL)).toBeNull(); // the box exists — the journal's job is done
  });

  it('declining → a NEW empty disk of the same size is created and the reference stays available', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'templates-two');
    await userEvent.click(await screen.findByRole('radio', { name: /Create a new empty 128 GiB disk instead/ }));
    expect(screen.queryByText(/Re-attaching old-ci-data-0/)).toBeNull();
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    await screen.findByText(/Create another/);
    const sent = posts().at(-1)!;
    expect(sent).toMatchObject({ dataDiskGb: 128 });
    expect(sent).not.toHaveProperty('existingDataDiskId');
    expect(tpl('tpl_old-ci').reference).toEqual({ kind: 'kept', state: 'available' });
  });

  it('the disk is no longer listed (healthy) → no question; a new disk, with the reason; and a real template is never silently made a mock', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />);
    await startedFrom('old-ci-box');
    expect(await screen.findByText(/Your old data disk cannot be re-attached: Its old data disk is no longer in the list of kept disks\. A new empty disk of 128 GiB is created instead/)).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Re-attach/ })).toBeNull();
    expect(screen.getByText(/real creation is not switched on for this server/)).toBeInTheDocument();
    expect(createButton()).toBeDisabled(); // "live unavailable → explained, submit disabled, never mock"
  });

  it('a used-up reference (template-reference-consumed) → no question, said so', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'template-reference-consumed');
    expect(await screen.findByText(/Its old data disk was already re-attached to another box\./)).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Re-attach/ })).toBeNull();
  });

  it('another disk sits at the old address (template-disk-replaced) → no question; the reason names the replacement', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'template-disk-replaced');
    expect(await screen.findByText(/A different disk sits at the old disk’s address now/)).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Re-attach/ })).toBeNull();
  });
});

describe('modes from the source (design §3.3 (c))', () => {
  it('a MOCK source starts as a mock box: submit sends the template and a journal id, and the box carries its identity', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_build-box" />);
    await startedFrom('build-box');
    expect(screen.getByRole('radio', { name: 'Mock (safe)' })).toBeChecked();
    expect(await screen.findByText(/using saved key “ci-deploy”/i)).toBeInTheDocument(); // an ORG key
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    await screen.findByText(/Create another/);
    expect(posts().at(-1)).toMatchObject({ name: 'build-box-2', provisionMode: 'mock', fromTemplate: { templateId: 'tpl_build-box' } });
    expect(posts().at(-1)).not.toHaveProperty('schedule'); // the template has no active hours
    expect(boxes().find((b) => b.name === 'build-box-2')).toMatchObject({ fromTemplate: { templateId: 'tpl_build-box', versionId: 'tv_build-box-1' } });
  });

  it('a real ON-DEMAND source asks how to start (mock box or real spot box) and unknown settings are listed to be chosen', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_legacy-dev" />);
    await startedFrom('legacy-dev');
    expect(await screen.findByText(/Choose how to start this on-demand template/)).toBeInTheDocument();
    expect(screen.getByText(/Public IP: Not known — the box network could not be read when this was saved\. Choose it below\./)).toBeInTheDocument();
    expect(screen.getByText(/SSH key: .*not visible to you|SSH key was not known/i)).toBeInTheDocument();
    // an UNKNOWN schedule is a question, not a note (see "Set active hours?" below)
    expect(screen.getByRole('group', { name: 'Active hours question' })).toHaveTextContent(/schedule mirror was stale when this was saved/);
    expect(createButton()).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: /Start a mock \(demo\) box with these settings/ }));
    await waitFor(() => expect(screen.queryByText(/Choose how to start this on-demand template/)).toBeNull());
    expect(screen.getByRole('radio', { name: 'Mock (safe)' })).toBeChecked();
  });

  it('a template that cannot be read is said, with Retry, and nothing is submitted', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_nope" />);
    expect(await screen.findByText('Could not load the template')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
  });
});

/** `mount`, but the template `id` reads back with its active hours NOT KNOWN (the mock's seeds have it only on the on-demand one). */
function mountWithUnknownHours(id: string, scenario: Scenario = 'healthy') {
  resetMockState();
  setRole('admin');
  setScenario(scenario);
  handle('POST', '/billing/upgrade', { tier: 'professional' });
  handle('GET', '/billing/me', undefined);
  installMockFetch();
  const base = global.fetch;
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const res = await base(url, init);
    if (String(url).endsWith(`/mt/box-templates/${id}`) && (init?.method ?? 'GET').toUpperCase() === 'GET') {
      const body = JSON.parse(await res.text()) as BoxTemplateV1;
      body.settings.schedule = { kind: 'unknown', reason: 'the schedule mirror was stale when this was saved' };
      return { ok: true, status: 200, statusText: 's200', text: async () => JSON.stringify(body), json: async () => body } as Response;
    }
    return res;
  }) as never;
  return render(wrap(<SaasCreate role="admin" templateId={id} />));
}
const hoursGroup = () => within(screen.getByRole('group', { name: 'Active hours question' }));
const askedHours = () => screen.findByRole('group', { name: 'Active hours question' });

describe('an UNKNOWN schedule ASKS "Set active hours?" instead of silently creating without one (design §1 point 3)', () => {
  it('the question is shown with the reason, nothing is pre-answered, and the box cannot be created until it is answered', async () => {
    mountWithUnknownHours('tpl_build-box');
    await startedFrom('build-box');
    expect(await screen.findByRole('group', { name: 'Active hours question' })).toBeInTheDocument();
    expect(hoursGroup().getByText('Set active hours?')).toBeInTheDocument();
    expect(hoursGroup().getByText(/could not read this box’s active hours when it was saved \(the schedule mirror was stale when this was saved\)/)).toBeInTheDocument();
    expect(hoursGroup().getByRole('radio', { name: /Yes — set active hours/ })).not.toBeChecked();
    expect(hoursGroup().getByRole('radio', { name: /No — the box starts manually/ })).not.toBeChecked();
    expect(hoursGroup().getByRole('alert')).toHaveTextContent('Choose yes or no before you create the box.');
    await waitFor(() => expect(screen.getByLabelText(/box name/i)).toHaveValue('build-box-2'));
    await screen.findByText(/using saved key “ci-deploy”/i);
    expect(createButton()).toBeDisabled();
    expect(posts()).toHaveLength(0);
  });

  it('No → the box is created without a schedule, exactly as before', async () => {
    mountWithUnknownHours('tpl_build-box');
    await askedHours();
    await userEvent.click(hoursGroup().getByRole('radio', { name: /No — the box starts manually/ }));
    await screen.findByText(/using saved key “ci-deploy”/i);
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    await screen.findByText(/Create another/);
    expect(posts().at(-1)).toMatchObject({ name: 'build-box-2', fromTemplate: { templateId: 'tpl_build-box' } });
    expect(posts().at(-1)).not.toHaveProperty('schedule');
  });

  it('Yes → the box page\'s own schedule control appears (window, zone, days) and what is entered is sent as the create\'s schedule', async () => {
    mountWithUnknownHours('tpl_build-box');
    await askedHours();
    await userEvent.click(hoursGroup().getByRole('radio', { name: /Yes — set active hours/ }));
    expect(hoursGroup().getByLabelText('Schedule open time')).toHaveValue('08:00');
    expect(hoursGroup().getByLabelText('Schedule close time')).toHaveValue('20:00');
    expect(hoursGroup().getByRole('radio', { name: 'Weekdays' })).toBeChecked();
    expect(hoursGroup().queryByText('Choose yes or no before you create the box.')).toBeNull();
    const open = hoursGroup().getByLabelText('Schedule open time');
    await userEvent.clear(open);
    await userEvent.type(open, '9');
    await screen.findByText(/using saved key “ci-deploy”/i);
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    await screen.findByText(/Create another/);
    expect(posts().at(-1)).toMatchObject({ schedule: { enabled: true, openUk: '09:00', closeUk: '20:00', days: [1, 2, 3, 4, 5] } }); // "9" is canonicalized, as on the box page
  });

  it('Yes with a window that is not a time → the control names the problem and NOTHING is sent', async () => {
    mountWithUnknownHours('tpl_build-box');
    await askedHours();
    await userEvent.click(hoursGroup().getByRole('radio', { name: /Yes — set active hours/ }));
    const close = hoursGroup().getByLabelText('Schedule close time');
    await userEvent.clear(close);
    await userEvent.type(close, '2599');
    await screen.findByText(/using saved key “ci-deploy”/i);
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    expect(await hoursGroup().findByText('Close must be HH:MM')).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    expect(localStorage.getItem(JOURNAL)).toBeNull(); // nothing was attempted, so no journal either
  });

  it('a template whose hours ARE known is not asked (copied or none, said as before)', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_build-box" />);
    await startedFrom('build-box');
    expect(screen.queryByRole('group', { name: 'Active hours question' })).toBeNull();
    expect(screen.getByText(/The template has no active hours — the box starts manually, as usual\./)).toBeInTheDocument();
  });
});

describe('a HELD kept disk (design §3.3 (d), §3.2 DISK_HELD)', () => {
  it('listed as held (template-disk-held) → no re-attach question; the reason says who holds it and since when; a new disk is created', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'template-disk-held');
    expect(await screen.findByText(/Your old data disk cannot be re-attached: That disk is held by an attach to a box since .*, so it cannot be re-attached now\. A new empty disk of 128 GiB is created instead/)).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Re-attach/ })).toBeNull();
  });

  it('the hold appears AFTER the form read the list: the 409 is explained IN PLACE, nothing was created, the journal ends, a new empty disk is selected and the next submit succeeds', async () => {
    mount(<SaasCreate role="admin" templateId="tpl_old-ci" />, 'templates-two');
    expect(await screen.findByRole('radio', { name: /Re-attach old-ci-data-0/ })).toBeChecked();
    await waitFor(() => expect(createButton()).toBeEnabled());
    setScenario('template-disk-held'); // another operation grabs the disk while the person is still on the form
    await userEvent.click(createButton());
    const note = await screen.findByText(/Nothing was created: your old data disk is held by an attach to a box right now, so it could not be re-attached/);
    expect(note.closest('[aria-label="Started from a template"]')).not.toBeNull(); // next to the question it belongs to, not only in the error banner
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toHaveProperty('existingDataDiskId');
    expect(localStorage.getItem(JOURNAL)).toBeNull(); // a rejection before any reservation ends the journal
    expect(boxes().some((b) => b.name === 'old-ci-box-2')).toBe(false);
    expect(tpl('tpl_old-ci').reference).toEqual({ kind: 'kept', state: 'available' });
    // the choice moved to the new empty disk, and the same form submits again as a NEW request
    await waitFor(() => expect(screen.queryByRole('radio', { name: /Re-attach/ })).toBeNull()); // the re-read now lists the hold
    await waitFor(() => expect(createButton()).toBeEnabled());
    await userEvent.click(createButton());
    await screen.findByText(/Create another/);
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toMatchObject({ dataDiskGb: 128 });
    expect(posts()[1]).not.toHaveProperty('existingDataDiskId');
    expect(posts()[1].requestId).not.toBe(posts()[0].requestId);
  });
});

describe('the attempt journal — a retry finds its first attempt; only a no-attempt rejection or failed-safely ends it', () => {
  async function fillPlainForm(name: string) {
    await openFullFormWhenShown(); // UI-P1-003 W6: a plain create opens on the guided wizard; these tests drive the full form
    await userEvent.type(await screen.findByLabelText(/box name/i), name);
    await userEvent.click(screen.getByLabelText(/ssh public key/i));
    await userEvent.paste(KEY);
    await waitFor(() => expect(createButton()).toBeEnabled());
  }

  it('a LOST ANSWER: the box exists, the answer never arrives → "being confirmed", the status is read, exactly one box and one send', async () => {
    mount(<SaasCreate role="admin" journalPollMs={30} />, 'create-journal-lost-answer');
    await fillPlainForm('lost-one');
    await userEvent.click(createButton());
    expect(await screen.findByText('Your earlier create of lost-one is being confirmed')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(JOURNAL)!)).toMatchObject({ name: 'lost-one', requestId: posts()[0].requestId });
    expect(await screen.findByText('lost-one was created')).toBeInTheDocument(); // pending once, then succeeded
    expect(posts()).toHaveLength(1); // never a second send
    expect(boxes().filter((b) => b.name === 'lost-one')).toHaveLength(1);
    expect(localStorage.getItem(JOURNAL)).toBeNull();
  });

  it('a RELOAD mid-confirmation: the open journal is resumed FIRST — no form, no second send — and settles on the same box', async () => {
    const first = mount(<SaasCreate role="admin" journalPollMs={30} />, 'create-journal-lost-answer');
    await fillPlainForm('lost-two');
    await userEvent.click(createButton());
    await screen.findByText('Your earlier create of lost-two is being confirmed');
    first.unmount(); // the tab is gone; the journal stays in storage
    expect(localStorage.getItem(JOURNAL)).not.toBeNull();
    render(wrap(<SaasCreate role="admin" journalPollMs={30} />)); // a fresh page load: the mock world is NOT reset
    // the resumed journal reads the status and settles on the box the FIRST send made — it never shows the form for a new send
    expect(await screen.findByText('lost-two was created')).toBeInTheDocument();
    expect(screen.queryByLabelText(/box name/i)).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(boxes().filter((b) => b.name === 'lost-two')).toHaveLength(1);
  });

  it('a GIVEN-UP attempt (reaped-unresolved) offers "Mark as checked in Azure…"; pressing it ends the journal, says so, and returns the editable form (T8)', async () => {
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    localStorage.setItem(JOURNAL, JSON.stringify({
      v: 1, requestId: id, scope: { orgId: 'o-mock', userId: 'admin' }, name: 'build-lost', templateId: null,
      payload: { name: 'build-lost', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: id }, startedAt: '2026-10-27T10:00:00.000Z',
    }));
    mount(<SaasCreate role="admin" journalPollMs={30} />, 'create-attempt-reaped-unresolved');
    expect(await screen.findByText('This create was given up before it was confirmed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a new create' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mark the create of build-lost as checked in Azure' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as checked' }));
    expect(await screen.findByText(/You marked this attempt as checked in Azure\./)).toBeInTheDocument();
    expect(localStorage.getItem(JOURNAL)).toBeNull(); // the journal ended
    await openFullFormWhenShown(); // UI-P1-003 W6: the create screen is back on its guided wizard; the full form is one click away
    expect(await screen.findByLabelText(/box name/i)).toBeInTheDocument(); // the form is back
    expect(handle('GET', `/mt/vms/attempts/${id}`, undefined).body).toMatchObject({ resolvedBy: 'operator-checked', leftovers: [] });
    expect(posts()).toHaveLength(0); // checking never sends a create
  });

  it('failed-safely ENDS the journal: the form is back and editable with the typed values, and the next submit uses a NEW id', async () => {
    mount(<SaasCreate role="admin" journalPollMs={30} />, 'create-failed-safely');
    await fillPlainForm('safe-one');
    await userEvent.click(createButton());
    expect(await screen.findByText(/did not start anything in Azure — it failed before any resource was created/)).toBeInTheDocument();
    expect(localStorage.getItem(JOURNAL)).toBeNull();
    expect(screen.getByLabelText(/box name/i)).toHaveValue('safe-one'); // editable, nothing lost
    await userEvent.click(createButton());
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].requestId).not.toBe(posts()[0].requestId); // a second submit is a NEW attempt
    expect(boxes().some((b) => b.name === 'safe-one')).toBe(false);
  });

  it('a rejection BEFORE any reservation (attempt:"none") ends it at once: the error is shown on the form, no confirmation screen', async () => {
    mount(<SaasCreate role="admin" journalPollMs={30} />);
    await fillPlainForm('spot-devbox-orion'); // a name that already exists → 409 + the marker
    await userEvent.click(createButton());
    expect(await screen.findByText(/already exists in this organization/)).toBeInTheDocument();
    expect(screen.queryByText(/is being confirmed/)).toBeNull();
    expect(localStorage.getItem(JOURNAL)).toBeNull();
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText(/box name/i));
    await user.type(screen.getByLabelText(/box name/i), 'fresh-name');
    await user.click(createButton());
    await screen.findByText(/Create another/);
    expect(posts()).toHaveLength(2);
    expect(posts()[1].requestId).not.toBe(posts()[0].requestId); // the corrected submit is a new id → one box
  });

  it('blocked storage is said BEFORE any attempt (resume would be impossible)', async () => {
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('idlezero.create.journal')) throw new Error('denied'); // only the journal's storage is blocked
      real.call(this, k, v);
    });
    mount(<SaasCreate role="admin" />);
    expect(await screen.findByText('Resuming a lost create is unavailable')).toBeInTheDocument();
  });
});
