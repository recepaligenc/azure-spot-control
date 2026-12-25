import { useId } from 'react';
import { Button, Stack, Text } from '@mantine/core';
import { EXPRESS_PROVIDER_NAMESPACES, providerResultLine, type ExpressAvailabilityV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';
import { expressUnavailableHint } from '../ui-model/expressAvailability';
import { StatusBadge } from './StatusBadge';

/**
 * GRANT-1 W4/W5 — the accounts-screen marks for an EXPRESS account, read from the server's `express` summary.
 *
 * Three cases, each with the one next step that can actually help:
 *  · the account's confirmed permission set is older than the current one → "Permissions need updating", with the existing
 *    re-authorization (an Azure administrator signs in again and approves the current set);
 *  · the account was connected to a WHOLE subscription → the current set is granted inside one resource group only
 *    (owner answer SCOPE=RG), so re-authorizing this account cannot help and is not offered: connect again instead;
 *  · the current set is installed but a resource provider is not confirmed registered → "Azure setup incomplete",
 *    one line per provider from the contract's own sentence, and the same re-authorization labelled for that job.
 * `permissionsNeedUpdate` is a declaration; what each feature can really do stays with the capability status.
 */
export type ExpressMark = 'update' | 'new-connection' | 'setup-incomplete' | null;

export function expressMark(account: Pick<MtAccount, 'express'>): ExpressMark {
  const status = account.express;
  if (!status) return null;
  if (status.permissionsNeedUpdate) return status.updateRequiresNewConnection ? 'new-connection' : 'update';
  return status.providerActionNeeded ? 'setup-incomplete' : null;
}

/**
 * Describes the permissions CONFIRMED for the connection now — never when it was made (5W2-N5): the server also reports
 * the older set when the recorded one belongs to an earlier credential of the same account.
 */
export const EXPRESS_UPDATE_TEXT = 'This connection’s confirmed permissions do not include creating and deleting boxes or registering Azure resource providers. An Azure administrator signs in again and approves the current permissions.';
export const EXPRESS_NEW_CONNECTION_TEXT = 'This connection covers a whole subscription. The current permissions are granted inside one resource group: connect again and choose a resource group.';

export function ExpressAccountMarks({ account, onReauthorize, canManage = true, availability = null }: {
  account: MtAccount;
  /** Opens the existing account-bound re-authorization (the Microsoft connection wizard). */
  onReauthorize?: (account: MtAccount) => void;
  canManage?: boolean;
  /** The server's readiness for automatic setup, read once by the parent list; null = unknown (button stays enabled). */
  availability?: ExpressAvailabilityV1 | null;
}) {
  const hintId = useId();
  const mark = expressMark(account);
  if (!mark || !account.express) return null;
  const action = canManage && onReauthorize && mark !== 'new-connection';
  const label = mark === 'setup-incomplete' ? 'Finish Azure setup' : 'Update permissions';
  const unavailable = expressUnavailableHint(availability, 'screen');
  const recorded = account.express.providers;
  const unrecorded = EXPRESS_PROVIDER_NAMESPACES.filter(ns => !recorded.some(result => result.namespace.toLowerCase() === ns.toLowerCase()));
  return <Stack gap={4} mt={4} align="flex-start" role="group" aria-label={`Azure permission status for ${account.name}`}>
    <StatusBadge color="orange">{mark === 'setup-incomplete' ? 'Azure setup incomplete' : 'Permissions need updating'}</StatusBadge>
    {mark === 'update' && <Text size="xs">{EXPRESS_UPDATE_TEXT}</Text>}
    {mark === 'new-connection' && <Text size="xs">{EXPRESS_NEW_CONNECTION_TEXT}</Text>}
    {mark === 'setup-incomplete' && <>
      {recorded.map(result => <Text key={result.namespace} size="xs">{providerResultLine(result)}</Text>)}
      {unrecorded.map(ns => <Text key={ns} size="xs">{ns}: no status recorded yet.</Text>)}
    </>}
    {action && <Button size="xs" variant="default" aria-label={`${label} for ${account.name}`} disabled={unavailable !== null}
      aria-describedby={unavailable ? hintId : undefined} onClick={() => onReauthorize!(account)}>{label}</Button>}
    {action && unavailable && <Text id={hintId} size="xs" c="dimmed">{unavailable}</Text>}
  </Stack>;
}
