import { Alert, Text } from '@mantine/core';
import type { OwnershipOperationViewV1 } from '@idlezero/contracts';
import { ALERT_A11Y } from './alert-a11y';
import { operationWords } from '../lib/ownershipOperation';

/**
 * The box page's OWNERSHIP OPERATION panel (design/MULTI-TENANT-DESIGN.md §13.13 AC12): shown only while the registry
 * holds an unfinished adopt / release / re-adopt of THIS box. One way to render each of its three states (running ·
 * change-unconfirmed · unfinished — design/UI-CONSISTENCY.md §3), in the words of `lib/ownershipOperation`. It never shows
 * the operation id or anything about another organization; `phase` is diagnostic wording from the server, shown as given.
 */
export function OwnershipOperationPanel({ op }: { op: OwnershipOperationViewV1 }) {
  const w = operationWords(op);
  return (
    <Alert {...ALERT_A11Y} color={w.tone} variant="light" title={w.title} data-ownership-state={op.state}>
      <Text>{w.body}</Text>
    </Alert>
  );
}
