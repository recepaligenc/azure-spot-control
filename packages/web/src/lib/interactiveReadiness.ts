/**
 * WHAT A MICROSOFT CONNECTION HAS ACTUALLY PROVEN — for the interactive (delegated) connection, which had no
 * permission surface at all until now (finding `interactive-connection-has-no-permission-readiness`, 2026-09-25).
 *
 * The registered-account screen has a whole capability model; an interactive connection has no account id, so none
 * of it applies. A person connecting this way learned a right was missing when an operation failed at Azure, with
 * an opaque message. This says what is known BEFORE that.
 *
 * THE RULE IT KEEPS: a check proves exactly the call it made. Listing machines proves listing — and an EMPTY list
 * proves it just as well, which is the case a naive implementation gets wrong by reading "no machines" as "no
 * access". Starting and stopping are **never** claimed before a real attempt: we hold the person's own Azure
 * rights, and the only honest pre-flight for a write is the write.
 *
 * DENIED IS NOT FAILED. A 403 is Azure saying no; anything else is our request not arriving at an answer. Telling
 * someone to go and grant a role because a request timed out is the same defect the account screen carried
 * (`cost-unauthorized-prescribes-a-role-that-cannot-help`), one surface over.
 *
 * PURE: no I/O, no clock. The caller supplies the evidence it gathered, so every row is testable.
 */
export type ReadinessState = 'unknown' | 'ok' | 'denied' | 'failed' | 'reconnect';

/** One recorded attempt. `at` is an ISO instant; `detail` carries the server's own words for a failure. */
export interface ReadinessProbe {
  readonly state: Exclude<ReadinessState, 'unknown'>;
  readonly at: string;
  readonly detail?: string;
}

export interface ReadinessRow {
  readonly key: 'list' | 'power';
  readonly title: string;
  readonly state: ReadinessState;
  readonly detail: string;
}

/**
 * A failed request → the state it proves.
 *
 * 403 is a refusal — EXCEPT when it carries `azure-reauth-required`, which the api returns when the Microsoft
 * authorization expired or was revoked. That is the token running out, not the account lacking rights, and reading
 * it as a denial told people to grant themselves a role they already had (round-10 review). Everything else is an
 * unfinished question.
 */
export function stateForStatus(status: number, code?: string): 'denied' | 'failed' | 'reconnect' {
  if (code === 'azure-reauth-required' || code === 'azure-connection-unavailable') return 'reconnect';
  return status === 403 ? 'denied' : 'failed';
}

const when = (at: string): string => {
  const d = new Date(at);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString() : 'a moment ago';
};

export function interactiveReadiness(ev: { list?: ReadinessProbe; power?: ReadinessProbe }): ReadinessRow[] {
  const list: ReadinessRow = ev.list === undefined
    ? { key: 'list', title: 'See your machines', state: 'unknown', detail: 'Not checked yet — press “List / refresh VMs”.' }
    : ev.list.state === 'ok'
      ? { key: 'list', title: 'See your machines', state: 'ok',
          detail: `Checked at ${when(ev.list.at)}. Your Microsoft account can read machines in this scope — an empty list proves this too.` }
      : ev.list.state === 'reconnect'
        ? { key: 'list', title: 'See your machines', state: 'reconnect',
            detail: 'Your Microsoft authorization is no longer available — it expired, was revoked, or the connection was closed. Press “Connect Microsoft” again; this says nothing about your Azure permissions.' }
        : ev.list.state === 'denied'
        ? { key: 'list', title: 'See your machines', state: 'denied',
            detail: 'Azure refused the read. Your account needs at least Reader on this subscription or resource group.' }
        : { key: 'list', title: 'See your machines', state: 'failed',
            detail: `The check did not complete${ev.list.detail ? `: ${ev.list.detail}` : ''}. That is not the same as being refused — try again.` };

  const power: ReadinessRow = ev.power === undefined
    ? { key: 'power', title: 'Start or stop a machine', state: 'unknown',
        detail: 'Not checked — we never claim this before you try it. We act with your own Azure permissions, so the first start or stop is the check.' }
    : ev.power.state === 'ok'
      ? { key: 'power', title: 'Start or stop a machine', state: 'ok',
          detail: `A power request succeeded at ${when(ev.power.at)}. Azure accepted it — completion is still reported separately.` }
      : ev.power.state === 'reconnect'
        ? { key: 'power', title: 'Start or stop a machine', state: 'reconnect',
            detail: 'Your Microsoft authorization is no longer available — it expired, was revoked, or the connection was closed. Reconnect and try again; this says nothing about your Azure permissions.' }
        : ev.power.state === 'denied'
        ? { key: 'power', title: 'Start or stop a machine', state: 'denied',
            detail: 'Azure refused a power request. Your account needs Virtual Machine Contributor (or equivalent) on that machine.' }
        : { key: 'power', title: 'Start or stop a machine', state: 'failed',
            detail: `A power request did not complete${ev.power.detail ? `: ${ev.power.detail}` : ''}. That is not a permission answer.` };

  return [list, power];
}
